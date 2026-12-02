import { Worker, type Job } from "bullmq";
import { getRedisConnection } from "./client";
import type { ResolveAndActivateJob } from "./integration-client";
import { prisma } from "@/lib/db/client";
import { decryptToken } from "@/lib/meta/oauth";
import { resolveNativeMediaId } from "@/lib/external-api/resolve-media";
import { recordWorkerAlert } from "@/lib/ops/worker-health";

// 1m, 2m, 5m, 10m, 15m, 30m — matches the 6 `attempts` set when the job is
// enqueued (automation-service.ts). Generous enough to ride out ordinary
// Graph API propagation lag after a fresh publish, bounded so a post that
// genuinely never appears (wrong URL, deleted, wrong account) reaches a
// terminal FAILED state within about an hour, not indefinitely.
const BACKOFF_DELAYS_MS = [
  60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000,
];

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

/** A retryable outcome — thrown so BullMQ's attempts/backoff handles the wait. */
class RetryableResolutionError extends Error {}

async function processResolveAndActivate(
  job: Job<ResolveAndActivateJob>
): Promise<void> {
  const { automationId, fencingToken, publishedUrl } = job.data;

  const automation = await prisma.automation.findUnique({
    where: { id: automationId },
    include: { instagramAccount: true },
  });

  // Deleted since this job was enqueued (only possible for a never-activated
  // row anyway — see automation-service.ts's deleteAutomation guard).
  if (!automation) return;

  // Stale-job guard: a cancellation or config edit moved configVersion on
  // since this job was enqueued, or the campaign is no longer ACTIVATING
  // (already resolved by an earlier attempt, or raced with a cancel).
  if (
    automation.configVersion !== fencingToken ||
    automation.integrationStatus !== "ACTIVATING"
  ) {
    console.log(
      `[Integration Worker] Skipping stale activation job for ${automationId} ` +
        `(job fencingToken ${fencingToken}, current configVersion ${automation.configVersion}, status ${automation.integrationStatus})`
    );
    return;
  }

  if (!automation.instagramAccount.accessToken) {
    await markTerminalFailure(
      automationId,
      fencingToken,
      "No Instagram access token available"
    );
    return;
  }

  let accessToken: string;
  try {
    accessToken = decryptToken(automation.instagramAccount.accessToken);
  } catch {
    await markTerminalFailure(
      automationId,
      fencingToken,
      "Failed to decrypt Instagram access token"
    );
    return;
  }

  const result = await resolveNativeMediaId(accessToken, publishedUrl);

  if (result.outcome === "invalid_url") {
    // Validated at the API boundary already — reaching this means the stored
    // postUrl was corrupted or the validation was bypassed. Never retry a
    // structurally invalid URL; retrying would never produce a different
    // outcome.
    await markTerminalFailure(
      automationId,
      fencingToken,
      "publishedUrl is not a recognised Instagram permalink"
    );
    return;
  }

  if (result.outcome === "ambiguous") {
    // Should be impossible (shortcodes are unique per media) — handled
    // defensively, and never auto-picked. A human needs to look at this.
    await markTerminalFailure(
      automationId,
      fencingToken,
      `Ambiguous match: ${result.candidateMediaIds.length} media items share this shortcode`
    );
    return;
  }

  if (result.outcome === "not_found") {
    // Recent-publish propagation lag is the expected cause — let BullMQ retry
    // with backoff. bumpAttempts records visibility without touching status.
    await bumpAttempts(automationId, fencingToken);
    throw new RetryableResolutionError(
      "Media not yet visible via Graph API — will retry"
    );
  }

  // Matched exactly one media item. Atomically activate, guarded by the same
  // fencing token so a concurrent cancel/edit between our read above and this
  // write can never be silently overwritten.
  const updateResult = await prisma.automation.updateMany({
    where: {
      id: automationId,
      configVersion: fencingToken,
      integrationStatus: "ACTIVATING",
    },
    data: {
      postId: result.mediaId,
      isActive: true,
      integrationStatus: "ACTIVE",
      activationError: null,
      // The comment-reconciler's eligibility floor for this campaign
      // (lib/polling/comment-reconciler.ts) — falls back to this moment when
      // Content Portal didn't supply a publicationTimestamp, so a delayed
      // activation can never be treated as eligible further back than when it
      // actually went live.
      activatedAt: new Date(),
    },
  });

  if (updateResult.count !== 1) {
    console.log(
      `[Integration Worker] Activation for ${automationId} was superseded before it could commit (fencingToken ${fencingToken})`
    );
    return;
  }

  console.log(
    `[Integration Worker] Activated automation ${automationId} -> media ${result.mediaId}. ` +
      `The existing 5-minute polling reconciler will pick it up from its next sweep onward, ` +
      `recovering any comments posted in its fixed 72h lookback window before activation completed.`
  );
}

async function bumpAttempts(automationId: string, fencingToken: number) {
  await prisma.automation
    .updateMany({
      where: { id: automationId, configVersion: fencingToken },
      data: { activationAttempts: { increment: 1 }, lastActivationAttemptAt: new Date() },
    })
    .catch(() => {});
}

async function markTerminalFailure(
  automationId: string,
  fencingToken: number,
  reason: string
) {
  await prisma.automation.updateMany({
    where: { id: automationId, configVersion: fencingToken },
    data: {
      integrationStatus: "FAILED",
      activationError: reason,
      lastActivationAttemptAt: new Date(),
    },
  });
}

export function createIntegrationWorker(): Worker<ResolveAndActivateJob> {
  const worker = new Worker<ResolveAndActivateJob>(
    "integration-automation",
    processResolveAndActivate,
    {
      connection: getRedisConnection(),
      concurrency: 3,
      settings: {
        backoffStrategy: (attemptsMade: number) =>
          BACKOFF_DELAYS_MS[Math.min(attemptsMade - 1, BACKOFF_DELAYS_MS.length - 1)],
      },
    }
  );

  worker.on("completed", (job) => {
    console.log(`[Integration Worker] Job ${job.id} completed`);
  });

  worker.on("failed", async (job, err) => {
    const attemptsMade = job?.attemptsMade ?? 0;
    const maxAttempts = job?.opts.attempts ?? 1;
    const exhausted = attemptsMade >= maxAttempts;

    console.error(
      `[Integration Worker] Job ${job?.id} failed (attempt ${attemptsMade}/${maxAttempts}):`,
      err.message
    );

    if (exhausted && job) {
      const { automationId, fencingToken } = job.data;
      await markTerminalFailure(automationId, fencingToken, formatError(err)).catch(
        () => {}
      );
      await recordWorkerAlert({
        level: "error",
        message: `Activation permanently failed for automation ${automationId}: ${formatError(err)}`,
        jobId: job.id,
      }).catch(() => {});
      await prisma.operationalEvent
        .create({
          data: {
            source: "WORKER",
            level: "ERROR",
            message: `Integration activation job ${job.id} exhausted retries: ${err.message}`,
            payload: { automationId, fencingToken, attemptsMade },
          },
        })
        .catch(() => {});
    }
  });

  worker.on("error", (err) => {
    console.error("[Integration Worker] Worker error:", err.message);
  });

  return worker;
}
