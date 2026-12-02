import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockRedis, mockPrisma, mockRunTokenRefreshTask } = vi.hoisted(() => ({
  mockRedis: { set: vi.fn(), eval: vi.fn() },
  mockPrisma: { operationalEvent: { create: vi.fn() } },
  mockRunTokenRefreshTask: vi.fn(),
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => mockRedis,
}));
vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("../lib/maintenance/tasks", () => ({
  runTokenRefreshTask: mockRunTokenRefreshTask,
  runAttachNextReelTask: vi.fn(),
  runSnapshotFollowersTask: vi.fn(),
}));

import {
  acquireLock,
  releaseLock,
  runTaskWithLock,
} from "../lib/maintenance/scheduler";

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.operationalEvent.create.mockResolvedValue({});
});

describe("acquireLock / releaseLock", () => {
  it("acquires the lock when Redis SET NX succeeds", async () => {
    mockRedis.set.mockResolvedValue("OK");
    const token = await acquireLock("refresh-tokens");
    expect(token).not.toBeNull();
    expect(mockRedis.set).toHaveBeenCalledWith(
      "lock:maintenance:refresh-tokens",
      expect.any(String),
      "EX",
      expect.any(Number),
      "NX"
    );
  });

  it("returns null when the lock is already held (overlap prevention)", async () => {
    mockRedis.set.mockResolvedValue(null);
    const token = await acquireLock("refresh-tokens");
    expect(token).toBeNull();
  });

  it("releases the lock via a compare-and-delete script, not a bare DEL", async () => {
    await releaseLock("refresh-tokens", "token-123");
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      1,
      "lock:maintenance:refresh-tokens",
      "token-123"
    );
  });
});

describe("runTaskWithLock", () => {
  it("skips the task entirely when another run already holds the lock", async () => {
    mockRedis.set.mockResolvedValue(null);
    await runTaskWithLock("refresh-tokens");
    expect(mockRunTokenRefreshTask).not.toHaveBeenCalled();
  });

  it("runs the task and records a success event when the lock is acquired", async () => {
    mockRedis.set.mockResolvedValue("OK");
    mockRunTokenRefreshTask.mockResolvedValue({ totalProcessed: 2 });

    await runTaskWithLock("refresh-tokens");

    expect(mockRunTokenRefreshTask).toHaveBeenCalledTimes(1);
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ source: "SCHEDULER", level: "INFO" }),
      })
    );
    // Lock released afterward regardless of outcome.
    expect(mockRedis.eval).toHaveBeenCalledTimes(1);
  });

  it("records a failure event and still releases the lock when the task throws", async () => {
    mockRedis.set.mockResolvedValue("OK");
    mockRunTokenRefreshTask.mockRejectedValue(new Error("Meta API down"));

    await runTaskWithLock("refresh-tokens");

    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ source: "SCHEDULER", level: "ERROR" }),
      })
    );
    expect(mockRedis.eval).toHaveBeenCalledTimes(1);
  });
});
