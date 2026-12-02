/**
 * BullMQ queue for the Content Portal integration's asynchronous
 * resolve-and-activate step. A separate queue from "dm-processing" (client.ts)
 * so its own concurrency/backoff/retry policy never competes with or is
 * constrained by DM-send throughput.
 */

import { Queue } from "bullmq";
import { getRedisConnection } from "./client";

export const RESOLVE_AND_ACTIVATE_JOB = "resolve-and-activate";

export interface ResolveAndActivateJob {
  automationId: string;
  // Captured at enqueue time — the job aborts if the row's configVersion has
  // since moved on (edited/cancelled), rather than acting on stale intent.
  fencingToken: number;
  publishedUrl: string;
  publishedAt: string | null;
}

let integrationQueue: Queue<ResolveAndActivateJob> | null = null;

export function getIntegrationQueue(): Queue<ResolveAndActivateJob> {
  if (!integrationQueue) {
    integrationQueue = new Queue<ResolveAndActivateJob>("integration-automation", {
      connection: getRedisConnection(),
      defaultJobOptions: {
        removeOnComplete: { count: 500 },
        removeOnFail: { age: 86_400, count: 1000 },
      },
    });
  }
  return integrationQueue;
}
