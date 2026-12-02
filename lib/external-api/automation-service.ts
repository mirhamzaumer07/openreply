import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { generateReportShareSlug } from "@/lib/reports/share";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";
import type { ExternalApiContext } from "./auth";
import type { ExternalAutomationConfig } from "./validation";
import { getIntegrationQueue, RESOLVE_AND_ACTIVATE_JOB } from "@/lib/queue/integration-client";

export type AutomationServiceErrorCode =
  | "ACCOUNT_NOT_AUTHORIZED"
  | "NOT_FOUND"
  | "EXTERNAL_REF_CONFLICT"
  | "ALREADY_CANCELLED"
  | "NOT_CANCELLABLE"
  | "NOT_DELETABLE"
  | "INVALID_PUBLICATION_URL"
  | "PUBLICATION_URL_MISMATCH"
  | "ENQUEUE_FAILED"
  | "CONFLICT";

export class AutomationServiceError extends Error {
  constructor(
    public code: AutomationServiceErrorCode,
    message: string
  ) {
    super(message);
    this.name = "AutomationServiceError";
  }
}

// Fields derived from ExternalAutomationConfig that map directly onto
// Automation columns — shared by create and update so the two paths can never
// drift out of sync with each other.
function configToAutomationData(config: ExternalAutomationConfig) {
  const publicReplyList = (
    config.publicReplyMessages.length > 0
      ? config.publicReplyMessages
      : config.publicReplyMessage
        ? [config.publicReplyMessage]
        : []
  )
    .map((m) => m.trim())
    .filter(Boolean);

  return {
    name: config.name,
    keywords: config.matchAnyWord ? [] : config.keywords,
    matchAnyWord: config.matchAnyWord,
    wholeWordMatch: config.wholeWordMatch,
    dmMessage: config.dmMessage,
    publicReplyEnabled: config.publicReplyEnabled,
    publicReplyMessages: config.publicReplyEnabled ? publicReplyList : [],
    publicReplyMessage: config.publicReplyEnabled
      ? (publicReplyList[0] ?? null)
      : null,
    requireFollow: config.requireFollow,
    followPromptMessage: config.requireFollow
      ? config.followPromptMessage || null
      : null,
    followPromptButtonLabel: config.requireFollow
      ? config.followPromptButtonLabel || null
      : null,
    linkButtonLabel: config.linkButtonLabel || null,
  };
}

async function syncTrackedLink(
  workspaceId: string,
  automationId: string,
  destinationUrl: string | null | undefined
) {
  if (destinationUrl === undefined) return; // not supplied — leave alone
  const existing = await prisma.trackedLink.findFirst({
    where: { automationId },
    orderBy: { createdAt: "asc" },
  });

  if (!destinationUrl) {
    if (existing) await prisma.trackedLink.delete({ where: { id: existing.id } });
    return;
  }
  if (existing) {
    await prisma.trackedLink.update({
      where: { id: existing.id },
      data: { destinationUrl },
    });
  } else {
    await prisma.trackedLink.create({
      data: {
        workspaceId,
        automationId,
        slug: generateTrackedLinkSlug(),
        label: "Primary campaign link",
        destinationUrl,
      },
    });
  }
}

async function resolveAuthorizedAccount(
  ctx: ExternalApiContext,
  instagramAccountId: string
) {
  if (!ctx.allowedInstagramAccountIds.includes(instagramAccountId)) {
    throw new AutomationServiceError(
      "ACCOUNT_NOT_AUTHORIZED",
      "This Instagram account is not authorised for this integration identity"
    );
  }

  const account = await prisma.instagramAccount.findFirst({
    where: { id: instagramAccountId, workspaceId: ctx.workspaceId },
    select: { id: true },
  });
  if (!account) {
    throw new AutomationServiceError(
      "ACCOUNT_NOT_AUTHORIZED",
      "This Instagram account is not authorised for this integration identity"
    );
  }
  return account;
}

async function findOwnedAutomation(ctx: ExternalApiContext, externalRef: string) {
  const automation = await prisma.automation.findUnique({
    where: { externalRef },
  });
  if (
    !automation ||
    automation.integrationSource !== "CONTENT_PORTAL" ||
    automation.workspaceId !== ctx.workspaceId
  ) {
    throw new AutomationServiceError(
      "NOT_FOUND",
      "No integration-managed campaign with this external reference in this workspace"
    );
  }
  return automation;
}

/**
 * Create-or-update an inactive campaign, keyed by `externalRef`. Safe under
 * concurrent identical requests (a unique-constraint race on create is caught
 * and folded into the update path, so two simultaneous "first" calls can never
 * both succeed in creating a row) and never reassignable to a different
 * workspace or Instagram account. Never touches isActive/postId/
 * integrationStatus on an already-prepared-or-further row — only the create
 * path can set the campaign's initial inactive state.
 */
export async function prepareAutomation(
  ctx: ExternalApiContext,
  params: {
    externalRef: string;
    instagramAccountId: string;
    config: ExternalAutomationConfig;
  }
) {
  const account = await resolveAuthorizedAccount(ctx, params.instagramAccountId);
  const data = configToAutomationData(params.config);

  let created = true;
  let automation;
  try {
    automation = await prisma.automation.create({
      data: {
        ...data,
        workspaceId: ctx.workspaceId,
        instagramAccountId: account.id,
        externalRef: params.externalRef,
        integrationSource: "CONTENT_PORTAL",
        integrationStatus: "PREPARED",
        // Always inactive and always post-specific-only at creation — an
        // integration-managed campaign is never account-wide and never
        // auto-binds to "the next reel" (those are manual-dashboard-only
        // trigger modes; see E1 §6 "never silently create an unrestricted
        // account-wide keyword trigger").
        isActive: false,
        matchAnyPost: false,
        pendingNextReel: false,
        postId: null,
        postUrl: null,
        configVersion: 0,
        reportShareSlug: generateReportShareSlug(),
      },
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      // Lost a create race to a concurrent identical request (or this
      // externalRef already exists from an earlier call) — fall through to
      // the update path below instead of creating a duplicate.
      created = false;
      automation = await findOwnedAutomation(ctx, params.externalRef);
    } else {
      throw error;
    }
  }

  if (created) {
    await syncTrackedLink(
      ctx.workspaceId,
      automation.id,
      params.config.trackedDestinationUrl
    );
    return automation;
  }

  // Not a fresh create — either the P2002 fallback above, or a genuine repeat
  // "prepare" call for an already-existing campaign. Treat it as an update:
  // validate ownership/account binding, then apply config only (never
  // isActive/postId/integrationStatus — see updateAutomationConfig).
  return updateAutomationConfig(ctx, automation, {
    instagramAccountId: account.id,
    config: params.config,
  });
}

async function updateAutomationConfig(
  ctx: ExternalApiContext,
  existing: Prisma.AutomationGetPayload<object>,
  params: { instagramAccountId: string; config: ExternalAutomationConfig }
) {
  if (existing.workspaceId !== ctx.workspaceId) {
    throw new AutomationServiceError(
      "EXTERNAL_REF_CONFLICT",
      "This external reference belongs to a different workspace"
    );
  }
  if (existing.instagramAccountId !== params.instagramAccountId) {
    throw new AutomationServiceError(
      "EXTERNAL_REF_CONFLICT",
      "This external reference is already bound to a different Instagram account"
    );
  }
  if (existing.integrationStatus === "CANCELLED") {
    throw new AutomationServiceError(
      "ALREADY_CANCELLED",
      "This campaign has been cancelled; use a new external reference to automate this content again"
    );
  }

  const data = configToAutomationData(params.config);
  const updated = await prisma.automation.update({
    where: { id: existing.id },
    data: {
      ...data,
      // Bumping this invalidates any resolve-and-activate job currently in
      // flight for the PRE-edit configuration (see integration-worker.ts's
      // fencing check) — an edit mid-activation requires a fresh /activate
      // call, rather than risking the in-flight job completing against
      // config that no longer matches what was requested.
      configVersion: { increment: 1 },
      // An edit arriving while a resolution is in flight invalidates that job
      // (via the configVersion bump above), but the job's own staleness check
      // only ever SKIPS silently — nothing else would ever move this row out
      // of ACTIVATING again. Revert to PREPARED here, synchronously, so the
      // campaign can never be left stuck in ACTIVATING with no job actually
      // working on it; Content Portal must call /activate again explicitly to
      // pick up the edited config.
      ...(existing.integrationStatus === "ACTIVATING"
        ? { integrationStatus: "PREPARED" as const, activationError: null }
        : {}),
    },
  });

  await syncTrackedLink(
    ctx.workspaceId,
    updated.id,
    params.config.trackedDestinationUrl
  );

  return updated;
}

export async function updateAutomation(
  ctx: ExternalApiContext,
  externalRef: string,
  config: ExternalAutomationConfig
) {
  const existing = await findOwnedAutomation(ctx, externalRef);
  return updateAutomationConfig(ctx, existing, {
    instagramAccountId: existing.instagramAccountId,
    config,
  });
}

export async function getAutomationStatus(
  ctx: ExternalApiContext,
  externalRef: string
) {
  const automation = await findOwnedAutomation(ctx, externalRef);
  const [sent, failed] = await Promise.all([
    prisma.dmLog.count({ where: { automationId: automation.id, status: "SENT" } }),
    prisma.dmLog.count({ where: { automationId: automation.id, status: "FAILED" } }),
  ]);

  return {
    externalRef: automation.externalRef,
    instagramAccountId: automation.instagramAccountId,
    status: automation.integrationStatus,
    isActive: automation.isActive,
    postId: automation.postId,
    postUrl: automation.postUrl,
    activationError: automation.activationError,
    activationAttempts: automation.activationAttempts,
    lastActivationAttemptAt: automation.lastActivationAttemptAt,
    publicationTimestamp: automation.publicationTimestamp,
    activatedAt: automation.activatedAt,
    executionCounts: { sent, failed },
    createdAt: automation.createdAt,
    updatedAt: automation.updatedAt,
  };
}

/**
 * Request activation. Idempotent: an already-ACTIVE or already-ACTIVATING
 * campaign returns its current state without enqueuing another job. A
 * CANCELLED campaign is rejected outright — "prevent stale requests from
 * reactivating cancelled campaigns" (E1 §6).
 */
export async function requestActivation(
  ctx: ExternalApiContext,
  externalRef: string,
  params: { publishedUrl: string; publishedAt?: string },
  extractShortcode: (url: string) => string | null
) {
  const automation = await findOwnedAutomation(ctx, externalRef);

  if (automation.integrationStatus === "CANCELLED") {
    throw new AutomationServiceError(
      "ALREADY_CANCELLED",
      "This campaign has been cancelled and cannot be reactivated"
    );
  }
  if (
    automation.integrationStatus === "ACTIVE" ||
    automation.integrationStatus === "ACTIVATING"
  ) {
    // An already-active (or already-resolving) campaign must never silently
    // move to a different post — only a genuinely idempotent retry (the same
    // publishedUrl) short-circuits here. A different URL means the caller is
    // trying to correct or redirect something already in flight/bound, which
    // needs an explicit cancel first, not a silent swap.
    if (automation.postUrl && automation.postUrl !== params.publishedUrl) {
      throw new AutomationServiceError(
        "PUBLICATION_URL_MISMATCH",
        "This campaign is already active or activating against a different publication URL; cancel it before retargeting"
      );
    }
    return { automation, enqueued: false };
  }

  if (!extractShortcode(params.publishedUrl)) {
    throw new AutomationServiceError(
      "INVALID_PUBLICATION_URL",
      "publishedUrl is not a recognised instagram.com permalink"
    );
  }

  const fencingToken = automation.configVersion + 1;
  const result = await prisma.automation.updateMany({
    where: { id: automation.id, configVersion: automation.configVersion },
    data: {
      integrationStatus: "ACTIVATING",
      configVersion: { increment: 1 },
      postUrl: params.publishedUrl,
      publicationTimestamp: params.publishedAt ? new Date(params.publishedAt) : null,
      activationError: null,
      lastActivationAttemptAt: new Date(),
    },
  });

  if (result.count !== 1) {
    // Someone else (another concurrent request, or a cancel/edit) changed
    // this row between our read and write — never proceed on stale data.
    throw new AutomationServiceError(
      "CONFLICT",
      "This campaign's configuration changed concurrently; re-check its status before retrying"
    );
  }

  try {
    await getIntegrationQueue().add(
      RESOLVE_AND_ACTIVATE_JOB,
      {
        automationId: automation.id,
        fencingToken,
        publishedUrl: params.publishedUrl,
        publishedAt: params.publishedAt ?? null,
      },
      {
        // Deterministic on (automationId, fencingToken): a literal retry of
        // the same HTTP call (no intervening edit/cancel, so the same
        // fencing token) can never enqueue a second job; a genuinely new
        // attempt after an edit bumps the token and gets a fresh job id.
        jobId: `activate_${automation.id}_${fencingToken}`,
        attempts: 6,
        backoff: { type: "integration-activation" },
      }
    );
  } catch (enqueueError) {
    // The DB write above already succeeded (ACTIVATING, fencingToken) but the
    // job that was supposed to act on it never made it into the queue (e.g.
    // Redis unreachable) — left as-is, this row would be stuck in ACTIVATING
    // forever with nothing ever going to process it. Revert it, guarded by
    // the SAME fencing token so a concurrent cancel/edit that raced in during
    // the enqueue attempt is never clobbered by this recovery write. A
    // bounded, explicit failure (the caller must call /activate again) — not
    // an automatic retry loop.
    await prisma.automation.updateMany({
      where: {
        id: automation.id,
        configVersion: fencingToken,
        integrationStatus: "ACTIVATING",
      },
      data: {
        integrationStatus: "FAILED",
        activationError: `Failed to enqueue activation job: ${
          enqueueError instanceof Error ? enqueueError.message : "Unknown error"
        }`,
      },
    });
    throw new AutomationServiceError(
      "ENQUEUE_FAILED",
      "Activation could not be queued; retry the activation request"
    );
  }

  const refreshed = await prisma.automation.findUniqueOrThrow({
    where: { id: automation.id },
  });
  return { automation: refreshed, enqueued: true };
}

export async function cancelAutomation(
  ctx: ExternalApiContext,
  externalRef: string
) {
  const automation = await findOwnedAutomation(ctx, externalRef);
  if (automation.integrationStatus === "CANCELLED") {
    return automation; // idempotent no-op
  }

  return prisma.automation.update({
    where: { id: automation.id },
    data: {
      integrationStatus: "CANCELLED",
      isActive: false,
      // Fences out any resolve-and-activate job still in flight.
      configVersion: { increment: 1 },
    },
  });
}

/**
 * "Safely remove" a campaign that was prepared but never activated.
 *
 * Deliberately NOT a SQL DELETE: a hard delete would free the externalRef in
 * the unique index, and a delayed/out-of-order retry of an earlier "prepare"
 * request (e.g. one that timed out client-side but actually lands on the
 * server after this call) could then silently recreate — and potentially
 * reactivate — a campaign the caller believed was gone. Instead this
 * transitions the row to the same terminal CANCELLED state as an explicit
 * cancel, which permanently "spends" the externalRef: any later request
 * against it (prepare, activate, or another delete) hits the existing
 * ALREADY_CANCELLED / idempotent-delete handling below, never a fresh create.
 * The campaign's own tracked link is removed since it was never live; there
 * is no DmLog/execution history to preserve for a campaign that never
 * activated.
 */
export async function deleteAutomation(
  ctx: ExternalApiContext,
  externalRef: string
) {
  const automation = await findOwnedAutomation(ctx, externalRef);

  if (automation.integrationStatus === "CANCELLED") {
    return; // idempotent — already gone from the caller's perspective
  }

  const neverActivated =
    automation.postId === null &&
    (automation.integrationStatus === "PREPARED" ||
      automation.integrationStatus === "FAILED");

  if (!neverActivated) {
    throw new AutomationServiceError(
      "NOT_DELETABLE",
      "Only a never-activated campaign can be removed; cancel it instead"
    );
  }

  await prisma.trackedLink.deleteMany({ where: { automationId: automation.id } });
  await prisma.automation.update({
    where: { id: automation.id },
    data: {
      integrationStatus: "CANCELLED",
      isActive: false,
      configVersion: { increment: 1 },
    },
  });
}
