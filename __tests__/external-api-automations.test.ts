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

  const mockPrisma = {
    automation: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
    },
    cancelledExternalRef: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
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
      // Section E5 (monitoring follow-up) — backs getAutomationStatus's new
      // accountConnectionState field (automation-service.ts), via
      // computeConnectionState (lib/external-api/account-health.ts).
      findUnique: vi.fn(),
    },
    dmLog: {
      count: vi.fn().mockResolvedValue(0),
      // Section E5 (monitoring follow-up) — backs getAutomationDeliveryHealth's
      // lastSuccessfulDeliveryAt (lib/external-api/account-health.ts).
      findFirst: vi.fn().mockResolvedValue(null),
    },
    // $executeRaw is called as a tagged template (`` tx.$executeRaw`...` ``)
    // purely for its pg_advisory_xact_lock side effect — nothing reads its
    // return value, so a plain resolved mock is sufficient.
    $executeRaw: vi.fn().mockResolvedValue(0),
    // prepareAutomation/cancelAutomation run inside prisma.$transaction(fn) —
    // assigned just below as a direct passthrough of mockPrisma itself as
    // `tx` (declared separately from the object literal above to avoid a
    // circular reference while still typing cleanly, no `any` required), so
    // every test above and below can keep mocking mockPrisma.automation.* /
    // mockPrisma.cancelledExternalRef.* directly without a separate tx double.
    $transaction: vi.fn<(fn: (tx: unknown) => unknown) => unknown>(),
  };
  mockPrisma.$transaction.mockImplementation((fn) => fn(mockPrisma));

  return {
    mockPrisma,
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
  getAutomationStatus,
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
    // A real Prisma row always has this nullable column present (null, never
    // absent/undefined) — explicit here so `stored !== null` in
    // updateAutomationConfig behaves exactly as it does against a genuine DB
    // row, not as "undefined !== null" (which would be true and wrongly treat
    // every un-overridden fixture as already revision-controlled).
    callerRevision: null,
    // Mirrors configToAutomationData(baseConfig) exactly — the "currently
    // stored config" a realistic row would carry if it had actually been
    // created/updated from baseConfig, which most tests implicitly assume.
    name: "Launch post",
    keywords: ["LINK"],
    matchAnyWord: false,
    wholeWordMatch: true,
    dmMessage: "Here's your link!",
    publicReplyEnabled: false,
    publicReplyMessages: [],
    publicReplyMessage: null,
    requireFollow: false,
    followPromptMessage: null,
    followPromptButtonLabel: null,
    linkButtonLabel: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.dmLog.count.mockResolvedValue(0);
  mockPrisma.dmLog.findFirst.mockResolvedValue(null);
  mockPrisma.instagramAccount.findFirst.mockResolvedValue({ id: "ig_1" });
  mockPrisma.instagramAccount.findUnique.mockResolvedValue({ webhookSubscribed: true, tokenExpiresAt: null });
  // Default: externalRef has never been cancelled-before-prepare. Individual
  // tombstone tests override this.
  mockPrisma.cancelledExternalRef.findUnique.mockResolvedValue(null);
  mockPrisma.cancelledExternalRef.upsert.mockResolvedValue({ externalRef: "x", createdAt: new Date() });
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

  it("E4: refuses to create a campaign for an externalRef that was tombstoned by a cancel arriving before any prepare", async () => {
    mockPrisma.cancelledExternalRef.findUnique.mockResolvedValue({
      externalRef: "contentportal:post_1",
      createdAt: new Date(),
    });

    await expect(
      prepareAutomation(ctx, {
        externalRef: "contentportal:post_1",
        instagramAccountId: "ig_1",
        config: baseConfig,
      })
    ).rejects.toMatchObject({ code: "ALREADY_CANCELLED" });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("E4: persists the caller-supplied revision on a fresh create", async () => {
    mockPrisma.automation.create.mockResolvedValue(automationRow({ callerRevision: 5 }));

    await prepareAutomation(ctx, {
      externalRef: "contentportal:post_1",
      instagramAccountId: "ig_1",
      config: { ...baseConfig, callerRevision: 5 },
    });

    const createData = mockPrisma.automation.create.mock.calls[0][0].data;
    expect(createData.callerRevision).toBe(5);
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

  describe("E4: callerRevision fencing", () => {
    it("applies a newer revision via a fenced updateMany and records it", async () => {
      mockPrisma.automation.findUnique.mockResolvedValue(automationRow({ callerRevision: 2 }));
      mockPrisma.automation.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.automation.findUniqueOrThrow.mockResolvedValue(
        automationRow({ callerRevision: 3 })
      );

      await updateAutomation(ctx, "contentportal:post_1", { ...baseConfig, callerRevision: 3 });

      expect(mockPrisma.automation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "auto_1", callerRevision: 2 },
          data: expect.objectContaining({ callerRevision: 3 }),
        })
      );
      expect(mockPrisma.automation.update).not.toHaveBeenCalled();
    });

    it("treats null stored revision as 'older than anything' — first revision ever applies", async () => {
      mockPrisma.automation.findUnique.mockResolvedValue(automationRow({ callerRevision: null }));
      mockPrisma.automation.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.automation.findUniqueOrThrow.mockResolvedValue(
        automationRow({ callerRevision: 0 })
      );

      await updateAutomation(ctx, "contentportal:post_1", { ...baseConfig, callerRevision: 0 });

      expect(mockPrisma.automation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "auto_1", callerRevision: null } })
      );
    });

    it("is idempotent on an exact retry of the already-applied revision — no write at all", async () => {
      mockPrisma.automation.findUnique.mockResolvedValue(automationRow({ callerRevision: 4 }));

      await updateAutomation(ctx, "contentportal:post_1", { ...baseConfig, callerRevision: 4 });

      expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.automation.update).not.toHaveBeenCalled();
    });

    it("deterministically rejects a stale/delayed older revision with CONFLICT, never applying it", async () => {
      mockPrisma.automation.findUnique.mockResolvedValue(automationRow({ callerRevision: 7 }));

      await expect(
        updateAutomation(ctx, "contentportal:post_1", { ...baseConfig, callerRevision: 3 })
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.automation.update).not.toHaveBeenCalled();
    });

    it("returns CONFLICT (never silently merges) when a concurrent writer already moved callerRevision", async () => {
      mockPrisma.automation.findUnique.mockResolvedValue(automationRow({ callerRevision: 2 }));
      mockPrisma.automation.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        updateAutomation(ctx, "contentportal:post_1", { ...baseConfig, callerRevision: 3 })
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("omitting callerRevision entirely preserves the original unconditional-overwrite behavior — ONLY for a row that has NEVER been fenced (stored callerRevision is null)", async () => {
      mockPrisma.automation.findUnique.mockResolvedValue(automationRow({ callerRevision: null }));
      mockPrisma.automation.update.mockResolvedValue(automationRow());

      await updateAutomation(ctx, "contentportal:post_1", baseConfig);

      expect(mockPrisma.automation.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
    });

    it("E4 round-2 fix — a legacy request omitting callerRevision is REJECTED once the row has already entered revision-controlled operation, never silently bypassing the fence", async () => {
      mockPrisma.automation.findUnique.mockResolvedValue(automationRow({ callerRevision: 9 }));

      await expect(
        updateAutomation(ctx, "contentportal:post_1", baseConfig) // baseConfig has no callerRevision
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(mockPrisma.automation.update).not.toHaveBeenCalled();
      expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
    });

    it("E4 round-2 fix — an identical-content retry under the same already-applied revision is idempotent (no write)", async () => {
      mockPrisma.automation.findUnique.mockResolvedValue(automationRow({ callerRevision: 4 }));

      await updateAutomation(ctx, "contentportal:post_1", { ...baseConfig, callerRevision: 4 });

      expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.automation.update).not.toHaveBeenCalled();
    });

    it("E4 round-2 fix — a DIFFERENT payload under the same already-applied revision is rejected deterministically, never silently applied or silently ignored", async () => {
      mockPrisma.automation.findUnique.mockResolvedValue(automationRow({ callerRevision: 4 }));

      await expect(
        updateAutomation(ctx, "contentportal:post_1", {
          ...baseConfig, callerRevision: 4, dmMessage: "A completely different message",
        })
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(mockPrisma.automation.update).not.toHaveBeenCalled();
      expect(mockPrisma.automation.updateMany).not.toHaveBeenCalled();
    });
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
    expect(mockPrisma.cancelledExternalRef.upsert).not.toHaveBeenCalled();
  });

  it("E4: tombstones an externalRef that has no Automation row at all, so a delayed prepare can't resurrect it", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(null);

    const result = await cancelAutomation(ctx, "contentportal:never-prepared");

    expect(result).toEqual({ externalRef: "contentportal:never-prepared", status: "CANCELLED" });
    expect(mockPrisma.cancelledExternalRef.upsert).toHaveBeenCalledWith({
      where: { externalRef: "contentportal:never-prepared" },
      create: { externalRef: "contentportal:never-prepared" },
      update: {},
    });
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("E4: repeated cancels of an already-tombstoned ref stay idempotent", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(null);

    await cancelAutomation(ctx, "contentportal:never-prepared");
    await cancelAutomation(ctx, "contentportal:never-prepared");

    expect(mockPrisma.cancelledExternalRef.upsert).toHaveBeenCalledTimes(2);
  });

  it("E4: never tombstones a row that exists but belongs to a different workspace — preserves NOT_FOUND", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(
      automationRow({ workspaceId: "ws_other" })
    );

    await expect(cancelAutomation(ctx, "contentportal:post_1")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(mockPrisma.cancelledExternalRef.upsert).not.toHaveBeenCalled();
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

describe("getAutomationStatus — Section E5 (monitoring follow-up) delivery/connection health", () => {
  it("reports HEALTHY connection and NO_EVIDENCE delivery for a fully healthy, quiet automation", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automationRow());
    const status = await getAutomationStatus(ctx, "contentportal:post_1");
    expect(status.accountConnectionState).toBe("HEALTHY");
    expect(status.deliveryHealth).toEqual({
      status: "NO_EVIDENCE",
      recentSuccessCount: 0,
      recentFailureCount: 0,
      lastSuccessfulDeliveryAt: null,
    });
  });

  it("reports DISCONNECTED when the account's token has expired, regardless of delivery history", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automationRow());
    mockPrisma.instagramAccount.findUnique.mockResolvedValue({
      webhookSubscribed: true,
      tokenExpiresAt: new Date(Date.now() - 1000),
    });
    const status = await getAutomationStatus(ctx, "contentportal:post_1");
    expect(status.accountConnectionState).toBe("DISCONNECTED");
  });

  it("reports DEGRADED delivery health when this automation has recent failures and no recent successes", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automationRow());
    mockPrisma.dmLog.count
      .mockResolvedValueOnce(0) // sent (all-time, executionCounts)
      .mockResolvedValueOnce(5) // failed (all-time, executionCounts)
      .mockResolvedValueOnce(0) // recentSuccessCount (deliveryHealth)
      .mockResolvedValueOnce(5); // recentFailureCount (deliveryHealth)
    const status = await getAutomationStatus(ctx, "contentportal:post_1");
    expect(status.deliveryHealth.status).toBe("DEGRADED");
    expect(status.executionCounts).toEqual({ sent: 0, failed: 5 });
  });

  it("scopes delivery health to this automation's own id, not its account's other automations", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(automationRow());
    await getAutomationStatus(ctx, "contentportal:post_1");
    const deliveryHealthCalls = mockPrisma.dmLog.count.mock.calls.slice(2); // after the 2 executionCounts calls
    for (const call of deliveryHealthCalls) {
      expect(call[0].where.automationId).toBe("auto_1");
      expect(call[0].where.instagramAccountId).toBeUndefined();
    }
  });
});
