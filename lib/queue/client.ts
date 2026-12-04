/**
 * BullMQ Queue Client
 *
 * Provides the DM processing queue and Redis connection for BullMQ.
 */

import { Queue } from "bullmq";
import Redis from "ioredis";

let connection: Redis | null = null;

export function getRedisConnection(): Redis {
  if (!connection) {
    connection = new Redis(process.env.REDIS_URL!, {
      maxRetriesPerRequest: null, // Required by BullMQ
    });
  }
  return connection;
}

// E4 round-2 fix — a SEPARATE, bounded, fail-fast connection for a Queue PRODUCER (a `.add()`
// call), as distinct from the connection above, which BullMQ's own Workers (and this app's
// existing DM-processing Queue) correctly require `maxRetriesPerRequest: null` for (Workers issue
// blocking commands that a per-request retry limit would break). A producer's `.add()` has no
// such requirement, and inheriting the Worker's "retry forever" setting means an outage leaves the
// caller's HTTP request hanging indefinitely instead of failing fast — exactly what a real,
// Redis-unavailable test of the activation endpoint exposed. Deliberately its OWN singleton
// connection, not a config change to getRedisConnection() above: the existing DM-processing Queue/
// Worker and the integration Worker are untouched by this fix (same connection object, same
// behavior as before) — only the integration activation Queue's producer side moves to this one.
// Real testing (not assumed) surfaced a genuine tradeoff here: `retryStrategy: () => null` gives
// the fastest, most deterministic per-command failure (~3s, confirmed against a real unreachable
// Redis) but PERMANENTLY stops ioredis from ever reconnecting once given up — a transient Redis
// outage would then break activation forever until the whole Web process restarted, even after
// Redis recovered, which is worse than the bug being fixed. Letting ioredis's own retryStrategy
// keep retrying forever instead (never returning null) avoided that, but measured slower and less
// predictable per-command latency (~7s against the same real test) — too close to Content Portal's
// 8s client timeout for comfort. Resolved by keeping the fast, deterministic `() => null` behavior
// per connection object, with the CALLER (lib/queue/integration-client.ts's getIntegrationQueue)
// responsible for discarding and recreating both the connection and the Queue bound to it once the
// connection has genuinely reached ioredis's terminal 'end' state — see that function's own
// comment for why the Queue object itself, not just the connection, must be recreated together.
// This factory deliberately does NOT cache a singleton itself — that decision belongs entirely to
// the one caller that needs it, so there is only one place a stale pairing could ever occur.
export function createBoundedQueueProducerConnection(): Redis {
  const conn = new Redis(process.env.REDIS_URL!, {
    maxRetriesPerRequest: 1, // fail a command fast rather than retry forever
    connectTimeout: 2000, // fail an unreachable initial connection fast
    retryStrategy: () => null, // stop THIS connection object's own reconnection attempts once it fails
    enableOfflineQueue: false, // never silently buffer a command while disconnected/connecting — reject it immediately instead
  });
  // A connection-level 'error' event that nothing else listens for would otherwise crash the
  // Node process (ioredis emits 'error' on every failed (re)connect attempt) — the `.add()`
  // call's own rejection is what the caller actually needs; this just keeps the process alive.
  conn.on("error", () => {});
  return conn;
}

// ─── DM Queue ───────────────────────────────────────────────────────────────────

export type CommentSource = "WEBHOOK" | "POLLING";

export interface ProcessCommentJob {
  instagramAccountId: string;
  commentId: string;
  commentText: string;
  commenterId: string;
  commenterName?: string;
  mediaId: string;
  requeueAttempt?: number;
  // Which path enqueued this comment. Recorded in the shared ProcessedComment
  // dedup store so the reconciler can tell webhook- from polling-caught comments.
  source?: CommentSource;
}

// Delivered when a user taps an opening DM's button — carries the reveal target.
export interface ProcessPostbackJob {
  instagramAccountId: string;
  userId: string;
  payload: string;
  mid?: string;
  fallback?: boolean;
}

// Scheduled after the link is delivered, to send the appreciation follow-up.
// Enqueued with a delay (followUpDelayMinutes) so it can fire later, not just
// immediately.
export interface ProcessFollowUpJob {
  instagramAccountId: string;
  userId: string;
  automationId: string;
  commenterName?: string | null;
}

// An inbound DM from a user. Campaigns with `dmTriggerEnabled` whose keywords
// match the text reply to the sender.
export interface ProcessMessageJob {
  instagramAccountId: string;
  messageId: string;
  messageText: string;
  senderId: string;
}

export type DmQueueJob =
  | ProcessCommentJob
  | ProcessPostbackJob
  | ProcessFollowUpJob
  | ProcessMessageJob;

export const POSTBACK_JOB_NAME = "process-postback";
export const FOLLOWUP_JOB_NAME = "process-followup";
export const MESSAGE_JOB_NAME = "process-message";

let dmQueue: Queue<DmQueueJob> | null = null;

export function getDMQueue(): Queue<DmQueueJob> {
  if (!dmQueue) {
    dmQueue = new Queue<DmQueueJob>("dm-processing", {
      connection: getRedisConnection(),
      defaultJobOptions: {
        removeOnComplete: { count: 1000 }, // Keep last 1000 completed jobs
        // Clear failed jobs shortly after they exhaust retries. Job ids are
        // deterministic (comment_<acct>_<id>), so a retained failed job would
        // block the polling reconciler from ever retrying that comment. Clearing
        // them lets a later sweep re-enqueue and try again once a transient
        // failure (e.g. an Instagram rate-limit window) has passed. Failure
        // detail is still preserved in DmLog.
        removeOnFail: { age: 300, count: 2000 },
        attempts: 3,
        backoff: {
          type: "custom",
        },
      },
    });
  }
  return dmQueue;
}
