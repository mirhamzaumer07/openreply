import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockPrisma,
  mockGenerateReportShareSlug,
  mockGenerateTrackedLinkSlug,
  mockQueueAdd,
  MockPrismaClientKnownRequestError,
} = vi.hoisted(() => {
  class MockPrismaClientKnownRequestError extends Error {
    code: string;
    constructor(message: string, code: string) {
      super(message);
      this.code = code;
      this.name = "PrismaClientKnownRequestError";
    }
  }

  return {
    mockPrisma: {
      automation: {
        create: vi.fn(),
        findUnique: vi.fn(),
        findUniqueOrThrow: vi.fn(),
        update: vi.fn(),
        updateMany: vi.fn(),
        delete: vi.fn(),
      },
      trackedLink: {
        findFirst: vi.fn(),
        update: vi.fn(),
        create: vi.fn(),
        delete: vi.fn(),
        deleteMany: vi.fn(),
      },
      instagramAccount: {
        findFirst: vi.fn(),
      },
      dmLog: {
        count: vi.fn().mockResolvedValue(0),
      },
    },
    mockGenerateReportShareSlug: vi.fn(() => "report-slug"),
    mockGenerateTrackedLinkSlug: vi.fn(() => "link-slug"),
    mockQueueAdd: vi.fn(),
    MockPrismaClientKnownRequestError,
  };
});

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/reports/share", () => ({
  generateReportShareSlug: mockGenerateReportShareSlug,
}));
vi.mock("@/lib/tracking/server", () => ({
  generateTrackedLinkSlug: mockGenerateTrackedLinkSlug,
}));
vi.mock("@/lib/queue/integration-client", () => ({
  RESOLVE_AND_ACTIVATE_JOB: "resolve-and-activate",
  getIntegrationQueue: () => ({ add: mockQueueAdd }),
}));
vi.mock("@/app/generated/prisma/client", () => ({
  Prisma: { PrismaClientKnownRequestError: MockPrismaClientKnownRequestError },
}));

import {
  prepareAutomation,
  updateAutomation,
  requestActivation,
  cancelAutomation,
  deleteAutomation,
  AutomationServiceError,
} from "../lib/external-api/automation-service";
import type { ExternalApiContext } from "../lib/external-api/auth";
import type { ExternalAutomationConfig } from "../lib/external-api/validation";

const ctx: ExternalApiContext = {
  workspaceId: "ws_1",
  allowedInstagramAccountIds: ["ig_1"],
};

const baseConfig: ExternalAutomationConfig = {
  name: "Launch post",
  keywords: ["LINK"],
  matchAnyWord: false,
  wholeWordMatch: true,
  dmMessage: "Here's your link!",
  publicReplyEnabled: false,
  publicReplyMessage: null,
  publicReplyMessages: [],
  requireFollow: false,
  followPromptMessage: null,
  followPromptButtonLabel: null,
  linkButtonLabel: null,
  trackedDestinationUrl: undefined,
};

function automationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "auto_1",
    workspaceId: "ws_1",
    instagramAccountId: "ig_1",
    externalRef: "contentportal:post_1",
    integrationSource: "CONTENT_PORTAL",
    integrationStatus: "PREPARED",
    isActive: false,
    postId: null,
    postUrl: null,
    configVersion: 0,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.dmLog.count.mockResolvedValue(0);
  mockPrisma.instagramAccount.findFirst.mockResolvedValue({ id: "ig_1" });
});

describe("prepareAutomation", () => {
  it("rejects an Instagram account outside the integration identity's allowlist", async () => {
    await expect(
      prepareAutomation(ctx, {
        externalRef: "contentportal:post_1",
        instagramAccountId: "ig_other",
        config: baseConfig,
      })
    ).rejects.toMatchObject({ code: "ACCOUNT_NOT_AUTHORIZED" });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("creates an always-inactive, post-specific-only campaign on first prepare", async () => {
    mockPrisma.automation.create.mockResolvedValue(automationRow());

    await prepareAutomation(ctx, {
      externalRef: "contentportal:post_1",
      instagramAccountId: "ig_1",
      config: baseConfig,
    });

    expect(mockPrisma.automation.create).toHaveBeenCalledTimes(1);
    const createData = mockPrisma.automation.create.mock.calls[0][0].data;
    expect(createData).toMatchObject({
      isActive: false,
      matchAnyPost: false,
      pendingNextReel: false,
      postId: null,
      integrationSource: "CONTENT_PORTAL",
      integrationStatus: "PREPARED",
      configVersion: 0,
    });
  });

  it("folds a concurrent duplicate create into the update path instead of creating twice", async () => {
    mockPrisma.automation.create.mockRejectedValue(
      new MockPrismaClientKnownRequestError("Unique constraint failed", "P2002")
    );
    mockPrisma.automation.findUnique.mockResolvedValue(automationRow());
    mockPrisma.automation.update.mockResolvedValue(automationRow({ configVersion: 1 }));

    const result = await prepareAutomation(ctx, {
      externalRef: "contentportal:post_1",
      instagramAccountId: "ig_1",
      config: baseConfig,
    });

    expect(mockPrisma.automation.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.automation.update).toHaveBeenCalledTimes(1);
    expect(result.configVersion).toBe(1);
  });

  it("rejects reassigning an existing external reference to a different Instagram account", async () => {
    mockPrisma.automation.create.mockRejectedValue(
      new MockPrismaClientKnownRequestError("Unique constraint failed", "P2002")
    );
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ instagramAccountId: "ig_different" })
    );
    mockPrisma.instagramAccount.findFirst.mockResolvedValue({ id: "ig_1" });

    await expect(
      prepareAutomation(ctx, {
        externalRef: "contentportal:post_1",
        instagramAccountId: "ig_1",
        config: baseConfig,
      })
    ).rejects.toMatchObject({ code: "EXTERNAL_REF_CONFLICT" });
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("rejects re-preparing an externalRef that has already been cancelled", async () => {
    mockPrisma.automation.create.mockRejectedValue(
      new MockPrismaClientKnownRequestError("Unique constraint failed", "P2002")
    );
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "CANCELLED" })
    );

    await expect(
      prepareAutomation(ctx, {
        externalRef: "contentportal:post_1",
        instagramAccountId: "ig_1",
        config: baseConfig,
      })
    ).rejects.toMatchObject({ code: "ALREADY_CANCELLED" });
  });
});

describe("updateAutomation", () => {
  it("un-sticks a campaign that was ACTIVATING when the edit lands, reverting it to PREPARED", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "ACTIVATING", configVersion: 3 })
    );
    mockPrisma.automation.update.mockResolvedValue(
      automationRow({ integrationStatus: "PREPARED", configVersion: 4 })
    );

    await updateAutomation(ctx, "contentportal:post_1", baseConfig);

    expect(mockPrisma.automation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          integrationStatus: "PREPARED",
          activationError: null,
          configVersion: { increment: 1 },
        }),
      })
    );
  });

  it("does not touch integrationStatus when editing a campaign that isn't mid-activation", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "ACTIVE", isActive: true, postId: "media_1" })
    );
    mockPrisma.automation.update.mockResolvedValue(automationRow());

    await updateAutomation(ctx, "contentportal:post_1", baseConfig);

    const data = mockPrisma.automation.update.mock.calls[0][0].data;
    expect(data).not.toHaveProperty("integrationStatus");
  });
});

describe("requestActivation", () => {
  const validUrl = "https://www.instagram.com/p/TargetShortcode/";
  const extractShortcode = (url: string) => (url.includes("instagram.com") ? "x" : null);

  it("enqueues a resolution job and bumps the fencing token on a fresh activation", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automationRow());
    mockPrisma.automation.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.automation.findUniqueOrThrow.mockResolvedValue(
      automationRow({ integrationStatus: "ACTIVATING", configVersion: 1 })
    );

    const { enqueued } = await requestActivation(
      ctx,
      "contentportal:post_1",
      { publishedUrl: validUrl },
      extractShortcode
    );

    expect(enqueued).toBe(true);
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    const [, jobData, jobOpts] = mockQueueAdd.mock.calls[0];
    expect(jobData).toMatchObject({ automationId: "auto_1", fencingToken: 1 });
    expect(jobOpts.jobId).toBe("activate_auto_1_1");
  });

  it("is idempotent when the campaign is already ACTIVE — no duplicate job", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "ACTIVE", isActive: true, postId: "media_1" })
    );

    const { enqueued } = await requestActivation(
      ctx,
      "contentportal:post_1",
      { publishedUrl: validUrl },
      extractShortcode
    );

    expect(enqueued).toBe(false);
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("is idempotent when a resolution is already ACTIVATING — no duplicate job", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "ACTIVATING" })
    );

    const { enqueued } = await requestActivation(
      ctx,
      "contentportal:post_1",
      { publishedUrl: validUrl },
      extractShortcode
    );

    expect(enqueued).toBe(false);
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("refuses to reactivate a cancelled campaign", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "CANCELLED" })
    );

    await expect(
      requestActivation(ctx, "contentportal:post_1", { publishedUrl: validUrl }, extractShortcode)
    ).rejects.toMatchObject({ code: "ALREADY_CANCELLED" });
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("rejects retargeting an already-ACTIVE campaign to a different publication URL", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({
        integrationStatus: "ACTIVE",
        isActive: true,
        postId: "media_1",
        postUrl: "https://www.instagram.com/p/OriginalPost/",
      })
    );

    await expect(
      requestActivation(ctx, "contentportal:post_1", { publishedUrl: validUrl }, extractShortcode)
    ).rejects.toMatchObject({ code: "PUBLICATION_URL_MISMATCH" });
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("treats a repeat activation with the SAME url on an ACTIVE campaign as idempotent, not a mismatch", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({
        integrationStatus: "ACTIVE",
        isActive: true,
        postId: "media_1",
        postUrl: validUrl,
      })
    );

    const { enqueued } = await requestActivation(
      ctx,
      "contentportal:post_1",
      { publishedUrl: validUrl },
      extractShortcode
    );
    expect(enqueued).toBe(false);
  });

  it("reverts ACTIVATING to FAILED (not stuck forever) when the enqueue itself fails, e.g. Redis unavailable", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automationRow());
    mockPrisma.automation.updateMany.mockResolvedValue({ count: 1 });
    mockQueueAdd.mockRejectedValue(new Error("Redis connection refused"));

    await expect(
      requestActivation(ctx, "contentportal:post_1", { publishedUrl: validUrl }, extractShortcode)
    ).rejects.toMatchObject({ code: "ENQUEUE_FAILED" });

    // The recovery write is guarded by the SAME fencing token the failed
    // enqueue was for, and only flips status away from ACTIVATING — it must
    // never blindly overwrite a concurrent cancel/edit.
    expect(mockPrisma.automation.updateMany).toHaveBeenLastCalledWith({
      where: { id: "auto_1", configVersion: 1, integrationStatus: "ACTIVATING" },
      data: {
        integrationStatus: "FAILED",
        activationError: expect.stringContaining("Redis connection refused"),
      },
    });
  });

  it("rejects a publishedUrl with no extractable shortcode before touching the database write", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automationRow());

    await expect(
      requestActivation(
        ctx,
        "contentportal:post_1",
        { publishedUrl: "https://not-instagram.example/x" },
        () => null
      )
    ).rejects.toMatchObject({ code: "INVALID_PUBLICATION_URL" });
    expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
  });

  it("treats a concurrent configVersion race as a conflict rather than overwriting", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automationRow());
    mockPrisma.automation.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      requestActivation(ctx, "contentportal:post_1", { publishedUrl: validUrl }, extractShortcode)
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });
});

describe("cancelAutomation", () => {
  it("deactivates and bumps configVersion to fence out any in-flight activation", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "ACTIVATING" })
    );
    mockPrisma.automation.update.mockResolvedValue(
      automationRow({ integrationStatus: "CANCELLED", isActive: false })
    );

    await cancelAutomation(ctx, "contentportal:post_1");

    expect(mockPrisma.automation.update).toHaveBeenCalledWith({
      where: { id: "auto_1" },
      data: {
        integrationStatus: "CANCELLED",
        isActive: false,
        configVersion: { increment: 1 },
      },
    });
  });

  it("is a no-op when already cancelled", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "CANCELLED" })
    );

    await cancelAutomation(ctx, "contentportal:post_1");
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });
});

describe("deleteAutomation", () => {
  it("cleans up the tracked link for a never-activated campaign it tombstones", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "PREPARED", postId: null })
    );
    mockPrisma.automation.update.mockResolvedValue(
      automationRow({ integrationStatus: "CANCELLED" })
    );

    await deleteAutomation(ctx, "contentportal:post_1");
    expect(mockPrisma.trackedLink.deleteMany).toHaveBeenCalledWith({
      where: { automationId: "auto_1" },
    });
  });

  it("refuses to delete a campaign that has ever gone active", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "ACTIVE", postId: "media_1" })
    );

    await expect(deleteAutomation(ctx, "contentportal:post_1")).rejects.toMatchObject({
      code: "NOT_DELETABLE",
    });
    expect(mockPrisma.automation.delete).not.toHaveBeenCalled();
  });

  it("is idempotent on an already-cancelled campaign — never re-deletes or errors", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "CANCELLED", postId: null })
    );

    await expect(deleteAutomation(ctx, "contentportal:post_1")).resolves.toBeUndefined();
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
    expect(mockPrisma.trackedLink.deleteMany).not.toHaveBeenCalled();
  });

  it("never truly removes the row — tombstones it as CANCELLED so a delayed duplicate prepare can't resurrect it", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ integrationStatus: "PREPARED", postId: null })
    );
    mockPrisma.automation.update.mockResolvedValue(
      automationRow({ integrationStatus: "CANCELLED" })
    );

    await deleteAutomation(ctx, "contentportal:post_1");

    expect(mockPrisma.automation.delete).not.toHaveBeenCalled();
    expect(mockPrisma.automation.update).toHaveBeenCalledWith({
      where: { id: "auto_1" },
      data: {
        integrationStatus: "CANCELLED",
        isActive: false,
        configVersion: { increment: 1 },
      },
    });
  });
});

describe("AutomationServiceError", () => {
  it("carries a machine-readable code distinct from its human message", () => {
    const err = new AutomationServiceError("NOT_FOUND", "no such campaign");
    expect(err.code).toBe("NOT_FOUND");
    expect(err.message).toBe("no such campaign");
  });
});
