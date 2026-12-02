/**
 * Dokploy-compatible replacement for vercel.json's three maintenance crons
 * (refresh-tokens, attach-next-reel, snapshot-followers). Those routes only
 * ever ran under Vercel's own cron scheduler — on Dokploy (a long-running
 * Docker process, not serverless) nothing has ever triggered them, so e.g.
 * Instagram's 60-day long-lived token has had no confirmed refresh mechanism
 * running in production (see the E1 report, §4).
 *
 * This reuses the existing BullMQ/Redis infrastructure already running in the
 * worker process (worker/dm-worker.ts) rather than introducing a second
 * scheduling system:
 *   - BullMQ "repeatable jobs" are centrally registered in Redis, so calling
 *     maybeStartMaintenanceScheduler() from every worker instance/restart is
 *     safe — BullMQ de-duplicates a repeatable job by its (name, pattern,
 *     jobId) key instead of creating a second schedule.
 *   - Only one worker instance ever picks up a given scheduled occurrence
 *     (BullMQ workers pull from one shared Redis queue), but the explicit
 *     Redis lock below is a second, independent guard against the same
 *     *logical* task overlapping itself if a run is still in flight when the
 *     next scheduled time arrives, or if this module is ever wired into more
 *     than one process.
 *
 * IMPORTANT — avoiding double execution: this scheduler and the Vercel cron
 * entries in vercel.json (or any Dokploy-level cron hitting the same
 * app/api/cron/* routes directly) must never both be active for the same
 * deployment. Before setting ENABLE_MAINTENANCE_SCHEDULER=true in production,
 * confirm no other scheduler (Vercel, a Dokploy cron job, an external
 * monitoring hit) already calls these routes — the lock below prevents two
 * *instances of this scheduler* from overlapping, not a scheduler and an
 * entirely separate cron hitting the HTTP route at the same time.
 */

import { Queue, Worker, type Job } from "bullmq";
import { randomUUID } from "crypto";
import { getRedisConnection } from "@/lib/queue/client";
import { prisma } from "@/lib/db/client";
import type { Prisma } from "@/app/generated/prisma/client";
import {
  runTokenRefreshTask,
  runAttachNextReelTask,
  runSnapshotFollowersTask,
} from "./tasks";

const MAINTENANCE_QUEUE_NAME = "maintenance-tasks";
const LOCK_PREFIX = "lock:maintenance:";
// Generous relative to each task's expected runtime — long enough that a
// legitimately slow run (many accounts) isn't pre-empted by its own next
// scheduled occurrence, short enough that a crashed holder doesn't block
// every future run.
const LOCK_TTL_SECONDS = 20 * 60;

type TaskName = "refresh-tokens" | "attach-next-reel" | "snapshot-followers";

const TASK_RUNNERS: Record<TaskName, () => Promise<unknown>> = {
  "refresh-tokens": runTokenRefreshTask,
  "attach-next-reel": runAttachNextReelTask,
  "snapshot-followers": runSnapshotFollowersTask,
};

// Same cron expressions as vercel.json, so moving to this scheduler changes
// nothing about WHEN these run — "preserve existing task schedules".
const TASK_SCHEDULES: Record<TaskName, string> = {
  "refresh-tokens": "0 5 * * *",
  "attach-next-reel": "0 6 * * *",
  "snapshot-followers": "0 7 * * *",
};

const RELEASE_LOCK_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

// Only extends the TTL while we still hold it — never renews a lock some
// other holder has since acquired (e.g. after our own renewal lapsed).
const RENEW_LOCK_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("EXPIRE", KEYS[1], ARGV[2])
else
  return 0
end
`;

// Exported for direct unit testing of the lock mechanism — not part of the
// module's intended external surface otherwise.
export async function acquireLock(taskName: TaskName): Promise<string | null> {
  const token = randomUUID();
  const result = await getRedisConnection().set(
    `${LOCK_PREFIX}${taskName}`,
    token,
    "EX",
    LOCK_TTL_SECONDS,
    "NX"
  );
  return result === "OK" ? token : null;
}

export async function releaseLock(taskName: TaskName, token: string): Promise<void> {
  await getRedisConnection().eval(
    RELEASE_LOCK_SCRIPT,
    1,
    `${LOCK_PREFIX}${taskName}`,
    token
  );
}

async function renewLock(taskName: TaskName, token: string): Promise<void> {
  await getRedisConnection().eval(
    RENEW_LOCK_SCRIPT,
    1,
    `${LOCK_PREFIX}${taskName}`,
    token,
    LOCK_TTL_SECONDS
  );
}

async function recordOutcome(
  taskName: TaskName,
  outcome: { ok: true; data: unknown } | { ok: false; error: string }
) {
  await prisma.operationalEvent
    .create({
      data: {
        source: "SCHEDULER",
        level: outcome.ok ? "INFO" : "ERROR",
        message: outcome.ok
          ? `Maintenance task "${taskName}" completed`
          : `Maintenance task "${taskName}" failed: ${outcome.error}`,
        payload: (outcome.ok
          ? { result: outcome.data }
          : { error: outcome.error }) as Prisma.InputJsonValue,
      },
    })
    .catch((err) => {
      console.error(
        `[Maintenance Scheduler] Failed to record outcome for ${taskName}:`,
        err instanceof Error ? err.message : err
      );
    });
}

export type TaskRunOutcome =
  | { ran: true; ok: true; data: unknown }
  | { ran: true; ok: false; error: string }
  | { ran: false; reason: "locked" };

/**
 * The single execution path for every maintenance task, regardless of what
 * triggered it — the BullMQ-scheduled worker below AND the HTTP cron routes
 * (app/api/cron/*) both call this, so the same Redis lock actually prevents
 * two overlapping runs of the SAME task no matter which trigger fired it, not
 * just overlap between two scheduler-driven runs. That is what makes the two
 * trigger paths safe to coexist operationally (still not INTENDED to both be
 * scheduled — see the module doc comment — but no longer unsafe if they ever
 * briefly are).
 *
 * Holds the lock for the task's actual duration via periodic renewal, not
 * just its nominal TTL — a task that legitimately runs longer than
 * LOCK_TTL_SECONDS is never pre-empted by a concurrent run; the lock is
 * extended every third of the TTL for as long as the task is still in
 * progress, and stops the moment it finishes (success or failure).
 */
export async function runTaskWithLock(taskName: TaskName): Promise<TaskRunOutcome> {
  const token = await acquireLock(taskName);
  if (!token) {
    console.log(
      `[Maintenance Scheduler] Skipping "${taskName}" — another run is already in progress`
    );
    return { ran: false, reason: "locked" };
  }

  const renewalTimer = setInterval(
    () => void renewLock(taskName, token).catch(() => {}),
    Math.floor((LOCK_TTL_SECONDS * 1000) / 3)
  );

  try {
    const data = await TASK_RUNNERS[taskName]();
    await recordOutcome(taskName, { ok: true, data });
    return { ran: true, ok: true, data };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(`[Maintenance Scheduler] Task "${taskName}" failed:`, message);
    await recordOutcome(taskName, { ok: false, error: message });
    return { ran: true, ok: false, error: message };
  } finally {
    clearInterval(renewalTimer);
    await releaseLock(taskName, token).catch(() => {});
  }
}

let maintenanceQueue: Queue<{ task: TaskName }> | null = null;
let maintenanceWorker: Worker<{ task: TaskName }> | null = null;

/**
 * Registers the three repeatable jobs and starts their worker, if
 * ENABLE_MAINTENANCE_SCHEDULER=true. A no-op otherwise — nothing here ever
 * runs unless explicitly opted into. Safe to call on every process boot:
 * BullMQ's repeatable-job registration is idempotent for an identical
 * (name, pattern, jobId).
 */
export async function maybeStartMaintenanceScheduler(): Promise<void> {
  if (process.env.ENABLE_MAINTENANCE_SCHEDULER !== "true") {
    return;
  }

  maintenanceQueue = new Queue<{ task: TaskName }>(MAINTENANCE_QUEUE_NAME, {
    connection: getRedisConnection(),
  });

  for (const taskName of Object.keys(TASK_SCHEDULES) as TaskName[]) {
    await maintenanceQueue.add(
      taskName,
      { task: taskName },
      {
        repeat: { pattern: TASK_SCHEDULES[taskName] },
        jobId: `maintenance_${taskName}`,
        removeOnComplete: { count: 50 },
        removeOnFail: { count: 100 },
      }
    );
  }

  maintenanceWorker = new Worker<{ task: TaskName }>(
    MAINTENANCE_QUEUE_NAME,
    async (job: Job<{ task: TaskName }>) => {
      await runTaskWithLock(job.data.task);
    },
    { connection: getRedisConnection(), concurrency: 1 }
  );

  maintenanceWorker.on("error", (err) => {
    console.error("[Maintenance Scheduler] Worker error:", err.message);
  });

  console.log(
    "[Maintenance Scheduler] Started — refresh-tokens (05:00), attach-next-reel (06:00), snapshot-followers (07:00)"
  );
}

export async function stopMaintenanceScheduler(): Promise<void> {
  await maintenanceWorker?.close();
  await maintenanceQueue?.close();
}

/**
 * Manual, explicit cleanup — NOT called automatically anywhere, including by
 * ENABLE_MAINTENANCE_SCHEDULER being turned back to false. BullMQ repeatable
 * job registrations live in Redis independently of this process: once
 * registered, they keep producing scheduled job instances for ANY worker that
 * listens on "maintenance-tasks", even across a later restart where this
 * module never calls maybeStartMaintenanceScheduler() again. Turning the flag
 * off stops THIS process from listening (so nothing executes the instances it
 * produces), but does not itself deregister the schedule. If the scheduler is
 * ever permanently retired, call this once, deliberately (e.g. from a one-off
 * ops script), to actually remove the registered schedule from Redis.
 */
export async function removeMaintenanceSchedules(): Promise<void> {
  const queue = new Queue<{ task: TaskName }>(MAINTENANCE_QUEUE_NAME, {
    connection: getRedisConnection(),
  });
  try {
    const repeatables = await queue.getRepeatableJobs();
    for (const job of repeatables) {
      await queue.removeRepeatableByKey(job.key);
    }
  } finally {
    await queue.close();
  }
}
