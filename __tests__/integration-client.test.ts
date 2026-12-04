import { describe, it, expect, vi, beforeEach } from "vitest";

// E4 round-2 fix — real cross-app HTTP testing found that the Queue object must be recreated
// TOGETHER with its connection once that connection has died (ioredis status "end"); caching a
// fresh connection while reusing the old Queue object would leave BullMQ permanently bound to the
// dead connection it was constructed with (BullMQ captures the connection reference once, at
// construction). This test exercises getIntegrationQueue's own recreation logic directly —
// mocking createBoundedQueueProducerConnection (./client) and bullmq's Queue constructor, not the
// whole integration-client module (unlike __tests__/external-api-automations.test.ts, which mocks
// this module away entirely).

const mockConnections: Array<{ status: string }> = [];
const mockCreateConnection = vi.fn(() => {
  const conn = { status: "ready" };
  mockConnections.push(conn);
  return conn;
});

vi.mock("@/lib/queue/client", () => ({
  createBoundedQueueProducerConnection: () => mockCreateConnection(),
}));

const mockQueueInstances: Array<{ connection: unknown }> = [];
vi.mock("bullmq", () => ({
  // A plain `function`, not an arrow function — arrow functions have no [[Construct]] internal
  // method and throw "is not a constructor" under `new`, which is exactly how the real code calls
  // this (`new Queue(...)`).
  Queue: vi.fn().mockImplementation(function (_name: string, opts: { connection: unknown }) {
    const instance = { connection: opts.connection };
    mockQueueInstances.push(instance);
    return instance;
  }),
}));

beforeEach(() => {
  vi.resetModules();
  mockConnections.length = 0;
  mockQueueInstances.length = 0;
  mockCreateConnection.mockClear();
});

describe("getIntegrationQueue — connection+Queue recreated together on death (Section E4 round 2)", () => {
  it("reuses the same Queue/connection pair across calls while the connection is healthy", async () => {
    const { getIntegrationQueue } = await import("@/lib/queue/integration-client");
    const first = getIntegrationQueue();
    const second = getIntegrationQueue();
    expect(first).toBe(second);
    expect(mockCreateConnection).toHaveBeenCalledTimes(1);
    expect(mockQueueInstances.length).toBe(1);
  });

  it("recreates BOTH the connection and the Queue once the connection reaches ioredis's terminal 'end' state", async () => {
    const { getIntegrationQueue } = await import("@/lib/queue/integration-client");
    const first = getIntegrationQueue();
    expect(mockConnections.length).toBe(1);

    // Simulate the connection dying (what a real, genuinely unreachable Redis does).
    mockConnections[0].status = "end";

    const second = getIntegrationQueue();
    expect(second).not.toBe(first); // a FRESH Queue, not the one still bound to the dead connection
    expect(mockCreateConnection).toHaveBeenCalledTimes(2); // a fresh connection was created too
    expect((second as unknown as { connection: unknown }).connection).toBe(mockConnections[1]);
  });

  it("does NOT recreate the pair while the connection is merely 'reconnecting', only once it is genuinely 'end'", async () => {
    const { getIntegrationQueue } = await import("@/lib/queue/integration-client");
    const first = getIntegrationQueue();
    mockConnections[0].status = "reconnecting";

    const second = getIntegrationQueue();
    expect(second).toBe(first);
    expect(mockCreateConnection).toHaveBeenCalledTimes(1);
  });
});
