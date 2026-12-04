import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockPrisma,
  mockDecryptToken,
  mockResolveNativeMediaId,
  mockRecordWorkerAlert,
} = vi.hoisted(() => ({
  mockPrisma: {
    automation: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    operationalEvent: { create: vi.fn().mockResolvedValue(undefined) },
  },
  mockDecryptToken: vi.fn(),
  mockResolveNativeMediaId: vi.fn(),
  mockRecordWorkerAlert: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: mockDecryptToken }));
vi.mock("@/lib/external-api/resolve-media", () => ({
  resolveNativeMediaId: mockResolveNativeMediaId,
}));
vi.mock("@/lib/ops/worker-health", () => ({
  recordWorkerAlert: mockRecordWorkerAlert,
}));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: vi.fn() }));

let capturedProcessor: (job: unknown) => Promise<void>;
let capturedFailedHandler: (job: unknown, err: Error) => Promise<void> | void;

vi.mock("bullmq", () => {
  function MockWorker(_name: string, processor: unknown) {
    capturedProcessor = processor as typeof capturedProcessor;
    return {
      on: (event: string, handler: (...args: unknown[]) => unknown) => {
        if (event === "failed") {
          capturedFailedHandler = handler as typeof capturedFailedHandler;
        }
      },
      close: vi.fn(),
    };
  }
  return { Worker: MockWorker };
});

import { createIntegrationWorker } from "../lib/queue/integration-worker";

function automation(overrides: Record<string, unknown> = {}) {
  return {
    id: "auto_1",
    configVersion: 1,
    integrationStatus: "ACTIVATING",
    instagramAccount: { accessToken: "encrypted-token" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  createIntegrationWorker();
});

describe("resolve-and-activate processor", () => {
  it("skips a job whose fencing token no longer matches (edited/cancelled since enqueue)", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automation({ configVersion: 2 }));

    await capturedProcessor({
      data: { automationId: "auto_1", fencingToken: 1, publishedUrl: "u" },
    });

    expect(mockDecryptToken).not.toHaveBeenCalled();
    expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
  });

  it("skips a job whose campaign is no longer ACTIVATING", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automation({ integrationStatus: "ACTIVE" })
    );

    await capturedProcessor({
      data: { automationId: "auto_1", fencingToken: 1, publishedUrl: "u" },
    });

    expect(mockResolveNativeMediaId).not.toHaveBeenCalled();
  });

  it("marks a terminal failure when there is no access token, without retrying", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automation({ instagramAccount: { accessToken: "" } })
    );

    await capturedProcessor({
      data: { automationId: "auto_1", fencingToken: 1, publishedUrl: "u" },
    });

    expect(mockPrisma.automation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          integrationStatus: "FAILED",
          activationError: "No Instagram access token available",
        }),
      })
    );
  });

  it("throws (to trigger a BullMQ retry) when the media is not yet found, after recording the attempt", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automation());
    mockDecryptToken.mockReturnValue("plain-token");
    mockResolveNativeMediaId.mockResolvedValue({ outcome: "not_found" });

    await expect(
      capturedProcessor({
        data: { automationId: "auto_1", fencingToken: 1, publishedUrl: "u" },
      })
    ).rejects.toThrow();

    expect(mockPrisma.automation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ activationAttempts: { increment: 1 } }),
      })
    );
  });

  it("marks a terminal failure (no retry) on an ambiguous match", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automation());
    mockDecryptToken.mockReturnValue("plain-token");
    mockResolveNativeMediaId.mockResolvedValue({
      outcome: "ambiguous",
      candidateMediaIds: ["m1", "m2"],
    });

    await capturedProcessor({
      data: { automationId: "auto_1", fencingToken: 1, publishedUrl: "u" },
    });

    expect(mockPrisma.automation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ integrationStatus: "FAILED" }),
      })
    );
  });

  it("atomically activates on an exact match, guarded by the fencing token", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automation());
    mockDecryptToken.mockReturnValue("plain-token");
    mockResolveNativeMediaId.mockResolvedValue({
      outcome: "matched",
      mediaId: "media_42",
      media: {},
    });
    mockPrisma.automation.updateMany.mockResolvedValue({ count: 1 });

    await capturedProcessor({
      data: { automationId: "auto_1", fencingToken: 1, publishedUrl: "u" },
    });

    expect(mockPrisma.automation.updateMany).toHaveBeenCalledWith({
      where: { id: "auto_1", configVersion: 1, integrationStatus: "ACTIVATING" },
      data: {
        postId: "media_42",
        isActive: true,
        integrationStatus: "ACTIVE",
        activationError: null,
        activatedAt: expect.any(Date),
      },
    });
  });

  it("E4 round-2 — resolves media using ONLY this automation's own bound Instagram account's decrypted token, never any other account's", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automation({ instagramAccount: { accessToken: "encrypted-for-account-A" } })
    );
    mockDecryptToken.mockImplementation((encrypted: string) =>
      encrypted === "encrypted-for-account-A" ? "decrypted-for-account-A" : "WRONG-ACCOUNT-TOKEN"
    );
    mockResolveNativeMediaId.mockResolvedValue({ outcome: "not_found" });

    await capturedProcessor({
      data: { automationId: "auto_1", fencingToken: 1, publishedUrl: "u" },
    }).catch(() => {}); // not_found throws to trigger BullMQ retry — irrelevant to this assertion

    expect(mockDecryptToken).toHaveBeenCalledWith("encrypted-for-account-A");
    expect(mockResolveNativeMediaId).toHaveBeenCalledWith("decrypted-for-account-A", "u");
  });

  it("does not throw when activation was superseded between read and write (updateMany count 0)", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automation());
    mockDecryptToken.mockReturnValue("plain-token");
    mockResolveNativeMediaId.mockResolvedValue({
      outcome: "matched",
      mediaId: "media_42",
      media: {},
    });
    mockPrisma.automation.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      capturedProcessor({
        data: { automationId: "auto_1", fencingToken: 1, publishedUrl: "u" },
      })
    ).resolves.toBeUndefined();
  });
});

describe("'failed' handler — only writes a terminal state once retries are exhausted", () => {
  it("does nothing to the database on a non-final attempt", async () => {
    await capturedFailedHandler(
      { id: "job_1", attemptsMade: 2, opts: { attempts: 6 }, data: { automationId: "auto_1", fencingToken: 1 } },
      new Error("transient")
    );
    expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
  });

  it("writes FAILED and raises an alert once attempts are exhausted", async () => {
    await capturedFailedHandler(
      { id: "job_1", attemptsMade: 6, opts: { attempts: 6 }, data: { automationId: "auto_1", fencingToken: 1 } },
      new Error("permanent")
    );
    expect(mockPrisma.automation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ integrationStatus: "FAILED" }),
      })
    );
    expect(mockRecordWorkerAlert).toHaveBeenCalled();
  });
});
