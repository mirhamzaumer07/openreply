import { Prisma, IntegrationStatus } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { generateReportShareSlug } from "@/lib/reports/share";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";
import type { ExternalApiContext } from "./auth";
import type { ExternalAutomationConfig } from "./validation";
import { getIntegrationQueue, RESOLVE_AND_ACTIVATE_JOB } from "@/lib/queue/integration-client";
import { computeConnectionState, getAutomationDeliveryHealth } from "./account-health";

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

// E4 round-2 fix — "different payloads claiming the SAME already-applied
// revision must be rejected deterministically, not silently treated as a
// no-op regardless of content." Shallow field-by-field comparison against
// configToAutomationData's own output, so this can never drift from what
// actually gets persisted. Only compares DB-resident fields (not
// trackedDestinationUrl, which lives in a separate TrackedLink row) — the
// identity-sensitive config an idempotent retry must match exactly.
function automationDataEquals(
  a: ReturnType<typeof configToAutomationData>,
  b: ReturnType<typeof configToAutomationData>
): boolean {
  return (
    a.name === b.name &&
    a.matchAnyWord === b.matchAnyWord &&
    a.wholeWordMatch === b.wholeWordMatch &&
    a.dmMessage === b.dmMessage &&
    a.publicReplyEnabled === b.publicReplyEnabled &&
    a.publicReplyMessage === b.publicReplyMessage &&
    a.requireFollow === b.requireFollow &&
    a.followPromptMessage === b.followPromptMessage &&
    a.followPromptButtonLabel === b.followPromptButtonLabel &&
    a.linkButtonLabel === b.linkButtonLabel &&
    a.keywords.length === b.keywords.length &&
    a.keywords.every((k, i) => k === b.keywords[i]) &&
    a.publicReplyMessages.length === b.publicReplyMessages.length &&
    a.publicReplyMessages.every((m, i) => m === b.publicReplyMessages[i])
  );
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
    automation = await prisma.$transaction(async (tx) => {
      // E4 tombstone check — serialized via a transaction-scoped advisory lock
      // keyed by the externalRef, so this can never race a concurrent
      // cancelAutomation call for the SAME ref (see that function's own
      // comment): either this create commits first and a racing cancel then
      // finds and cancels the real row, or the cancel's tombstone commits
      // first and this sees it below and refuses to create anything.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${params.externalRef}))`;

      const tombstoned = await tx.cancelledExternalRef.findUnique({
        where: { externalRef: params.externalRef },
      });
      if (tombstoned) {
        throw new AutomationServiceError(
          "ALREADY_CANCELLED",
          "This external reference has already been cancelled; use a new external reference to automate this content again"
        );
      }

      return tx.automation.create({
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
          callerRevision: params.config.callerRevision ?? null,
          reportShareSlug: generateReportShareSlug(),
        },
      });
    });
  } catch (error) {
    if (error instanceof AutomationServiceError) {
      throw error; // ALREADY_CANCELLED from the tombstone check above
    }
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
  const activatingRevert =
    existing.integrationStatus === "ACTIVATING"
      ? { integrationStatus: "PREPARED" as const, activationError: null }
      : {};
  const callerRevision = params.config.callerRevision;
  const stored = existing.callerRevision;

  // E4 round-2 fix — "a legacy request without callerRevision cannot
  // overwrite an automation that has already entered revision-controlled
  // operation." The ORIGINAL E4 fix only checked whether THIS request omitted
  // callerRevision, not whether the ROW had ever been fenced before — so any
  // caller could bypass fencing entirely just by not sending the field, even
  // against a row Content Portal (or another revision-aware caller) already
  // owns. Unconditional overwrite now survives ONLY for a row that has NEVER
  // been fenced at all (stored === null) — the genuine backward-compat case
  // (pre-E4 rows, or a caller that has never sent callerRevision for this
  // ref). Once a row carries any stored revision, every future write MUST
  // supply one.
  if (callerRevision === undefined) {
    if (stored !== null) {
      throw new AutomationServiceError(
        "CONFLICT",
        "This campaign is under revision-controlled configuration management; include callerRevision to modify it further"
      );
    }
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
        ...activatingRevert,
      },
    });
    await syncTrackedLink(
      ctx.workspaceId,
      updated.id,
      params.config.trackedDestinationUrl
    );
    return updated;
  }

  // A revision was supplied — fence every write against it so delayed/
  // out-of-order requests can never overwrite a newer configuration and a
  // retried request is idempotent, per E4's remote-ordering requirement:
  //   - stored < incoming (including stored === null): this is newer — apply,
  //     recording the new revision atomically alongside the config change.
  //   - stored === incoming: an exact retry of the already-applied revision —
  //     idempotent no-op IF the payload is byte-for-byte the same content;
  //     a DIFFERENT payload under the same already-applied revision number is
  //     a caller bug (two different edits both claiming to be "revision N")
  //     and is rejected outright, never silently applied or silently ignored
  //     (E4 round-2 fix — see automationDataEquals).
  //   - stored > incoming: a stale/delayed OLDER request arriving after a
  //     newer one already landed — reject deterministically, never apply.
  if (stored !== null && stored === callerRevision) {
    // `existing` is an Automation row, not an ExternalAutomationConfig — build
    // the comparable shape directly from its own stored columns.
    const existingData = {
      name: existing.name,
      keywords: existing.keywords,
      matchAnyWord: existing.matchAnyWord,
      wholeWordMatch: existing.wholeWordMatch,
      dmMessage: existing.dmMessage,
      publicReplyEnabled: existing.publicReplyEnabled,
      publicReplyMessages: existing.publicReplyMessages,
      publicReplyMessage: existing.publicReplyMessage,
      requireFollow: existing.requireFollow,
      followPromptMessage: existing.followPromptMessage,
      followPromptButtonLabel: existing.followPromptButtonLabel,
      linkButtonLabel: existing.linkButtonLabel,
    };
    if (!automationDataEquals(data, existingData)) {
      throw new AutomationServiceError(
        "CONFLICT",
        "A different configuration was already applied under this exact revision number; this looks like a caller bug — use a new, higher revision for a genuine edit"
      );
    }
    return existing;
  }
  if (stored !== null && stored > callerRevision) {
    throw new AutomationServiceError(
      "CONFLICT",
      "A newer configuration revision has already been applied; this request is stale"
    );
  }

  const result = await prisma.automation.updateMany({
    // `callerRevision: stored` also correctly matches `callerRevision: null`
    // when stored is null — Prisma translates an explicit null filter value to
    // `IS NULL`, not "any value", so this is still a genuine compare-and-swap
    // against the exact prior state, not an unconditional write.
    where: { id: existing.id, callerRevision: stored },
    data: {
      ...data,
      callerRevision,
      configVersion: { increment: 1 },
      ...activatingRevert,
    },
  });

  if (result.count !== 1) {
    // Another writer's update (or a concurrent cancel bumping configVersion —
    // irrelevant here since we fence on callerRevision, not configVersion —
    // or, more precisely, another concurrent revision-bearing update) already
    // moved callerRevision between our read and this write. Deterministic:
    // whichever request's compare-and-swap actually commits first wins: the
    // loser is rejected outright, never silently merged or reapplied.
    throw new AutomationServiceError(
      "CONFLICT",
      "This campaign's configuration changed concurrently; re-check its status before retrying"
    );
  }

  const updated = await prisma.automation.findUniqueOrThrow({
    where: { id: existing.id },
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
  const [sent, failed, account, deliveryHealth] = await Promise.all([
    prisma.dmLog.count({ where: { automationId: automation.id, status: "SENT" } }),
    prisma.dmLog.count({ where: { automationId: automation.id, status: "FAILED" } }),
    prisma.instagramAccount.findUnique({
      where: { id: automation.instagramAccountId },
      select: { webhookSubscribed: true, tokenExpiresAt: true },
    }),
    // Section E5 (monitoring follow-up) — this one automation's own recent delivery evidence,
    // not the account-wide aggregate (that's in listAuthorizedAccountsHealth, for the background
    // Slack sweep). Per-automation granularity here because this endpoint backs one specific
    // post's own status display — an ACTIVE automation must not show as healthy purely from
    // config/connection state without this.
    getAutomationDeliveryHealth(automation.id),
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
    accountConnectionState: account
      ? computeConnectionState(account.tokenExpiresAt, account.webhookSubscribed)
      : "DISCONNECTED",
    deliveryHealth,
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
    // E4 round-2 fix — getIntegrationQueue() now uses a dedicated, bounded, fail-fast producer
    // connection (lib/queue/client.ts's createBoundedQueueProducerConnection (via getIntegrationQueue)) instead of the shared
    // worker-oriented one, which is the actual fix for "this hangs forever when Redis is down" (a
    // real, Redis-unreachable test of this exact endpoint proved it hung indefinitely before this
    // change). The explicit race below is a deliberate SECOND, independent backstop, not the
    // primary mechanism — it bounds how long THIS request waits even if the connection-level
    // settings somehow don't behave as expected in some edge case; it does not and cannot cancel
    // the underlying Redis command itself, which is exactly why the bounded connection above is
    // the real fix and this is only a backstop. 5s leaves clear margin under Content Portal's own
    // 8s client timeout.
    await Promise.race([
      getIntegrationQueue().add(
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
      ),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting to enqueue the activation job")), 5000)
      ),
    ]);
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

/**
 * E4 tombstone fix — cancelling an externalRef that has NO Automation row yet
 * (a /cancel arriving before any /prepare ever ran for it — e.g. Content
 * Portal cancels something it never successfully synced) used to just throw
 * NOT_FOUND and persist nothing, leaving a later, delayed /prepare free to
 * create a fresh, live automation under that exact externalRef. This records
 * a permanent tombstone instead, which prepareAutomation's own create path
 * checks before creating anything — see that function's comment for the
 * other half of this race.
 *
 * The advisory lock below (keyed identically to prepareAutomation's own lock
 * on the same externalRef) is what makes both arrival orderings deterministic:
 *   - cancel-before-prepare: this commits the tombstone first; prepare's own
 *     lock acquisition then blocks until this transaction commits, then sees
 *     the tombstone and refuses to create.
 *   - prepare-before-cancel: prepare's create commits first (or is in
 *     progress and this blocks until it finishes); this then finds the real
 *     row via the ordinary lookup below and cancels it normally — no
 *     tombstone is ever written for a ref that already has a (or had a)
 *     genuine Automation row, owned or not.
 */
export async function cancelAutomation(
  ctx: ExternalApiContext,
  externalRef: string
): Promise<{ externalRef: string; status: IntegrationStatus }> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${externalRef}))`;

    const automation = await tx.automation.findUnique({ where: { externalRef } });

    if (!automation) {
      // Never existed for anyone, in any workspace — tombstone it. Upsert
      // keeps a repeated cancel of an already-tombstoned ref idempotent.
      await tx.cancelledExternalRef.upsert({
        where: { externalRef },
        create: { externalRef },
        update: {},
      });
      return { externalRef, status: "CANCELLED" };
    }

    if (
      automation.integrationSource !== "CONTENT_PORTAL" ||
      automation.workspaceId !== ctx.workspaceId
    ) {
      // A row exists, but it isn't this caller's to cancel (wrong workspace,
      // or a manually-created campaign that happens to share this string by
      // coincidence) — preserve the exact original NOT_FOUND behavior.
      // Deliberately never tombstoned: this externalRef may be a perfectly
      // live campaign belonging to someone else.
      throw new AutomationServiceError(
        "NOT_FOUND",
        "No integration-managed campaign with this external reference in this workspace"
      );
    }

    if (automation.integrationStatus === "CANCELLED") {
      return { externalRef: automation.externalRef!, status: automation.integrationStatus };
    }

    const updated = await tx.automation.update({
      where: { id: automation.id },
      data: {
        integrationStatus: "CANCELLED",
        isActive: false,
        // Fences out any resolve-and-activate job still in flight.
        configVersion: { increment: 1 },
      },
    });
    return { externalRef: updated.externalRef!, status: updated.integrationStatus! };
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
