/**
 * BullMQ queue for the Content Portal integration's asynchronous
 * resolve-and-activate step. A separate queue from "dm-processing" (client.ts)
 * so its own concurrency/backoff/retry policy never competes with or is
 * constrained by DM-send throughput.
 */

import { Queue } from "bullmq";
import type Redis from "ioredis";
import { createBoundedQueueProducerConnection } from "./client";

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
let integrationQueueConnection: Redis | null = null;

// E4 round-2 fix — this Queue object is only ever used as a producer
// (automation-service.ts's requestActivation calls .add()); the actual job processing happens in
// a separate Worker (integration-worker.ts) using its own, correctly-unbounded connection, which
// this change does not touch. The connection+Queue pair is recreated TOGETHER whenever the current
// connection has reached ioredis's terminal 'end' state — caching just a new connection while
// reusing the OLD Queue object would leave the Queue permanently bound to the dead connection it
// was constructed with (BullMQ captures the connection reference once, at construction), silently
// defeating the whole fix on the very next call after the first outage.
export function getIntegrationQueue(): Queue<ResolveAndActivateJob> {
  if (!integrationQueue || !integrationQueueConnection || integrationQueueConnection.status === "end") {
    integrationQueueConnection = createBoundedQueueProducerConnection();
    integrationQueue = new Queue<ResolveAndActivateJob>("integration-automation", {
      connection: integrationQueueConnection,
      defaultJobOptions: {
        removeOnComplete: { count: 500 },
        removeOnFail: { age: 86_400, count: 1000 },
      },
    });
  }
  return integrationQueue;
}
