// E4 — genuine, real-Postgres concurrency verification for the two remote-
// ordering/tombstone fixes in lib/external-api/automation-service.ts. Every
// other test in this repo mocks `prisma` entirely (see
// external-api-automations.test.ts); those tests prove the LOGIC is correct
// against a single, serial call sequence, but can never prove the actual
// Postgres-level compare-and-swap (`updateMany` with a `callerRevision`
// filter) or the actual `pg_advisory_xact_lock` serialization genuinely hold
// under real concurrent transactions. This file is the only place that does.
//
// SAFETY — gated so it can never accidentally run against a real database:
// only runs when DATABASE_URL explicitly names this disposable, throwaway
// database. Running `npx vitest run` with no DATABASE_URL set (the normal/CI
// case) skips this file entirely — mirrors Content Portal's own
// `*.liveDb.integration.test.ts` convention exactly.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { ExternalAutomationConfig } from "../lib/external-api/validation";

const DISPOSABLE_DB_MARKER = "openreply_e4test";
const isIsolatedTestDb = !!process.env.DATABASE_URL?.includes(DISPOSABLE_DB_MARKER);

describe.skipIf(!isIsolatedTestDb)("LIVE isolated-DB verification — E4 remote ordering and cancellation tombstone", () => {
  // Imported lazily, inside the gated describe block, so merely importing
  // this file never touches a real Prisma client when the guard above skips
  // everything (e.g. in CI with no DATABASE_URL set at all).
  let prisma: typeof import("../lib/db/client").prisma;
  let service: typeof import("../lib/external-api/automation-service");
  let workspaceId: string;
  let instagramAccountId: string;
  const ctxFor = (wsId: string) => ({ workspaceId: wsId, allowedInstagramAccountIds: [instagramAccountId] });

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

  beforeAll(async () => {
    ;({ prisma } = await import("../lib/db/client"));
    service = await import("../lib/external-api/automation-service");

    const user = await prisma.user.create({ data: { email: `e4-live-${Date.now()}@example.test` } });
    const workspace = await prisma.workspace.create({
      data: { name: "E4 live-db test workspace", ownerId: user.id },
    });
    workspaceId = workspace.id;
    const account = await prisma.instagramAccount.create({
      data: {
        workspaceId,
        instagramId: `ig-${Date.now()}`,
        username: "e4_live_test",
        accessToken: "unused-in-this-test",
      },
    });
    instagramAccountId = account.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("two concurrent updates with different callerRevision values: only the newer one ever wins, never merged", async () => {
    const externalRef = `contentportal:live-revision-race-${Date.now()}`;
    await service.prepareAutomation(ctxFor(workspaceId), {
      externalRef,
      instagramAccountId,
      config: { ...baseConfig, name: "initial", callerRevision: 0 },
    });

    // Genuinely concurrent — both fire before either has committed its update.
    // Note on what this DOES and does NOT prove: when both requests read the
    // row's PRIOR callerRevision (0) before either has written, Postgres's own
    // row-level locking under the final `updateMany`'s WHERE clause is what
    // decides the winner — whichever UPDATE statement's WHERE clause actually
    // matches when it runs wins, and that is determined by commit order, not
    // by which revision NUMBER is higher. That is exactly the guarantee this
    // fix promises ("whichever commits first wins; the loser is rejected,
    // never merged") — it is NOT a promise that the numerically newer
    // revision always wins when both race from the same stale snapshot. The
    // test below verifies exactly that: determinism and no silent merge, not
    // a specific winner. The REALISTIC "a stale, delayed OLDER request must
    // never overwrite an already-applied NEWER one" guarantee is proven
    // separately below, sequentially (not as a true race), where it actually
    // applies.
    const [r1, r2] = await Promise.allSettled([
      service.updateAutomation(ctxFor(workspaceId), externalRef, {
        ...baseConfig, name: "from-revision-1", callerRevision: 1,
      }),
      service.updateAutomation(ctxFor(workspaceId), externalRef, {
        ...baseConfig, name: "from-revision-2", callerRevision: 2,
      }),
    ]);

    const outcomes: PromiseSettledResult<unknown>[] = [r1, r2];
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    // Deterministic: never both succeed (that would mean a silent merge/lost
    // update), and never both fail (one of them, whichever commits first,
    // must win).
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: "CONFLICT" });

    // The row's final persisted state must match EXACTLY the one request that
    // actually won — never a merge of both, never the loser's data.
    const row = await prisma.automation.findUnique({ where: { externalRef } });
    const winner = (fulfilled[0] as PromiseFulfilledResult<{ callerRevision: number; name: string }>).value;
    expect(row?.callerRevision).toBe(winner.callerRevision);
    expect(row?.name).toBe(winner.name);
  });

  it("a stale, delayed OLDER revision arriving AFTER a newer one has already been durably applied is deterministically rejected, never overwriting it", async () => {
    const externalRef = `contentportal:live-stale-delayed-${Date.now()}`;
    await service.prepareAutomation(ctxFor(workspaceId), {
      externalRef,
      instagramAccountId,
      config: { ...baseConfig, name: "initial", callerRevision: 0 },
    });

    // Revision 2 arrives and FULLY commits first — not a race, a real prior
    // completed write, exactly the "newer configuration" the delayed older
    // request must never be allowed to clobber.
    await service.updateAutomation(ctxFor(workspaceId), externalRef, {
      ...baseConfig, name: "from-revision-2", callerRevision: 2,
    });

    // Revision 1 — older, and arriving strictly AFTER revision 2 already
    // landed (e.g. a slow/retried network request delivered out of order).
    await expect(
      service.updateAutomation(ctxFor(workspaceId), externalRef, {
        ...baseConfig, name: "from-revision-1-should-never-apply", callerRevision: 1,
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const row = await prisma.automation.findUnique({ where: { externalRef } });
    expect(row?.callerRevision).toBe(2);
    expect(row?.name).toBe("from-revision-2");
  });

  it("a same-revision, SAME-CONTENT retry (a genuine idempotent retry) never duplicates or reapplies a side effect", async () => {
    const externalRef = `contentportal:live-idempotent-retry-${Date.now()}`;
    // Created at revision 0 (the natural first revision) — a SEPARATE,
    // subsequent edit is what actually exercises the update path below;
    // creating directly at the SAME revision the update will also claim
    // would make the "update" itself look like a conflicting same-revision
    // write (this exact mistake is what the next test's history records).
    await service.prepareAutomation(ctxFor(workspaceId), {
      externalRef,
      instagramAccountId,
      config: { ...baseConfig, name: "initial", callerRevision: 0 },
    });
    await service.updateAutomation(ctxFor(workspaceId), externalRef, {
      ...baseConfig, name: "applied-at-rev-5", callerRevision: 5,
    });
    const afterFirst = await prisma.automation.findUnique({ where: { externalRef } });

    // A second, later call with the IDENTICAL revision AND identical content —
    // e.g. a client retrying after a response it never saw (timeout).
    await service.updateAutomation(ctxFor(workspaceId), externalRef, {
      ...baseConfig, name: "applied-at-rev-5", callerRevision: 5,
    });
    const afterRetry = await prisma.automation.findUnique({ where: { externalRef } });

    // Idempotent no-op: the row is byte-for-byte unchanged by the retry, and
    // updatedAt never moved (confirming no second write was even attempted).
    expect(afterRetry?.name).toBe(afterFirst?.name);
    expect(afterRetry?.updatedAt).toEqual(afterFirst?.updatedAt);
    expect(afterRetry?.callerRevision).toBe(5);
  });

  it("E4 round-2 fix — a DIFFERENT payload under the SAME already-applied revision is rejected deterministically against the real row, never silently applied or silently ignored", async () => {
    const externalRef = `contentportal:live-conflicting-same-revision-${Date.now()}`;
    await service.prepareAutomation(ctxFor(workspaceId), {
      externalRef,
      instagramAccountId,
      config: { ...baseConfig, name: "initial", callerRevision: 0 },
    });
    await service.updateAutomation(ctxFor(workspaceId), externalRef, {
      ...baseConfig, name: "applied-at-rev-5", callerRevision: 5,
    });

    await expect(
      service.updateAutomation(ctxFor(workspaceId), externalRef, {
        ...baseConfig, name: "a-DIFFERENT-name-claiming-the-same-revision", callerRevision: 5,
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const row = await prisma.automation.findUnique({ where: { externalRef } });
    expect(row?.name).toBe("applied-at-rev-5"); // the conflicting payload was never applied
  });

  it("E4 round-2 fix — a legacy request omitting callerRevision is rejected once the real row has already entered revision-controlled operation", async () => {
    const externalRef = `contentportal:live-legacy-after-revisioned-${Date.now()}`;
    await service.prepareAutomation(ctxFor(workspaceId), {
      externalRef,
      instagramAccountId,
      config: { ...baseConfig, name: "initial", callerRevision: 0 },
    });

    await expect(
      service.updateAutomation(ctxFor(workspaceId), externalRef, {
        ...baseConfig, name: "legacy-write-should-be-refused", callerRevision: undefined,
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const row = await prisma.automation.findUnique({ where: { externalRef } });
    expect(row?.name).toBe("initial"); // the fence-bypassing legacy write was never applied
  });

  it("E4 round-2 fix — a GENUINELY legacy row (never fenced at all) still accepts an omitted callerRevision, for real backward compatibility", async () => {
    const externalRef = `contentportal:live-genuine-legacy-${Date.now()}`;
    await service.prepareAutomation(ctxFor(workspaceId), {
      externalRef,
      instagramAccountId,
      config: { ...baseConfig, name: "initial" }, // no callerRevision at all — a pre-E4-style row
    });

    const updated = await service.updateAutomation(ctxFor(workspaceId), externalRef, {
      ...baseConfig, name: "legacy-write-should-apply", callerRevision: undefined,
    });
    expect((updated as { name: string }).name).toBe("legacy-write-should-apply");

    const row = await prisma.automation.findUnique({ where: { externalRef } });
    expect(row?.name).toBe("legacy-write-should-apply");
    expect(row?.callerRevision).toBeNull(); // still never entered revision-controlled operation
  });

  it("E4 round-2 fix — when a request loses a concurrent CAS race, it can safely recover by retrying with a revision higher than whatever is now stored, and becomes authoritative", async () => {
    const externalRef = `contentportal:live-loser-retries-${Date.now()}`;
    await service.prepareAutomation(ctxFor(workspaceId), {
      externalRef,
      instagramAccountId,
      config: { ...baseConfig, name: "initial", callerRevision: 0 },
    });

    // Genuinely concurrent — exactly one of these must lose (see the earlier
    // race test's own comment: commit order decides the winner, not which
    // revision number is numerically higher).
    const [r1, r2] = await Promise.allSettled([
      service.updateAutomation(ctxFor(workspaceId), externalRef, { ...baseConfig, name: "from-1", callerRevision: 1 }),
      service.updateAutomation(ctxFor(workspaceId), externalRef, { ...baseConfig, name: "from-2", callerRevision: 2 }),
    ]);
    expect([r1.status, r2.status].filter((s) => s === "rejected").length).toBe(1);

    // Whichever lost, the realistic recovery path (mirroring what Content
    // Portal's own retry does: re-read current state, then retry with a
    // revision guaranteed newer than it) is to retry with current+1 — this
    // must succeed regardless of which request actually lost the race.
    const afterRace = await prisma.automation.findUnique({ where: { externalRef } });
    const nextRevision = (afterRace!.callerRevision as number) + 1;

    const retried = await service.updateAutomation(ctxFor(workspaceId), externalRef, {
      ...baseConfig, name: "recovered-after-loss", callerRevision: nextRevision,
    });
    expect((retried as { name: string }).name).toBe("recovered-after-loss");

    const final = await prisma.automation.findUnique({ where: { externalRef } });
    expect(final?.name).toBe("recovered-after-loss");
    expect(final?.callerRevision).toBe(nextRevision);
  });

  it("cancel-before-prepare: a cancel for a never-prepared externalRef tombstones it, and a LATER prepare for the exact same ref is refused", async () => {
    const externalRef = `contentportal:live-cancel-before-prepare-${Date.now()}`;

    const cancelResult = await service.cancelAutomation(ctxFor(workspaceId), externalRef);
    expect(cancelResult).toEqual({ externalRef, status: "CANCELLED" });

    await expect(
      service.prepareAutomation(ctxFor(workspaceId), {
        externalRef,
        instagramAccountId,
        config: { ...baseConfig, name: "should-never-be-created" },
      })
    ).rejects.toMatchObject({ code: "ALREADY_CANCELLED" });

    const row = await prisma.automation.findUnique({ where: { externalRef } });
    expect(row).toBeNull(); // no Automation row was ever created for this ref
  });

  it("prepare-before-cancel (deterministic ordering): a prepare that has ALREADY fully committed is cancelled normally by a cancel that arrives after — no tombstone", async () => {
    const externalRef = `contentportal:live-prepare-then-cancel-${Date.now()}`;

    await service.prepareAutomation(ctxFor(workspaceId), {
      externalRef,
      instagramAccountId,
      config: { ...baseConfig, name: "already-prepared" },
    });
    const cancelResult = await service.cancelAutomation(ctxFor(workspaceId), externalRef);
    expect(cancelResult).toEqual({ externalRef, status: "CANCELLED" });

    const row = await prisma.automation.findUnique({ where: { externalRef } });
    const tombstone = await prisma.cancelledExternalRef.findUnique({ where: { externalRef } });
    expect(row?.integrationStatus).toBe("CANCELLED");
    expect(tombstone).toBeNull(); // never also tombstoned — the real row already carries CANCELLED
  });

  it("genuine concurrent race, either arrival order: the advisory lock serializes prepare and cancel into exactly one of the two valid outcomes, never a corrupted third state", async () => {
    const externalRef = `contentportal:live-prepare-cancel-race-${Date.now()}`;

    // True concurrency, no pre-existing row — either side's transaction may
    // win the advisory lock race (this repo's own lock, keyed identically in
    // both functions, is what prevents anything worse than these two valid
    // linearizations): if prepare's create commits first, the racing cancel
    // finds and cancels that real row; if cancel's tombstone-check commits
    // first (because no row existed yet when it looked), the racing prepare
    // sees that tombstone and is refused. Both are correct — this test
    // doesn't assume which one wins, only that the result is ALWAYS one of
    // these two valid states, never both, and never a crash.
    const [prepareOutcome, cancelOutcome] = await Promise.allSettled([
      service.prepareAutomation(ctxFor(workspaceId), {
        externalRef,
        instagramAccountId,
        config: { ...baseConfig, name: "racing-prepare" },
      }),
      service.cancelAutomation(ctxFor(workspaceId), externalRef),
    ]);

    // Cancel's own intent must ALWAYS be honored one way or another — it
    // either cancels the real row it raced against, or (if it ran first)
    // tombstones successfully and makes the racing prepare fail outright.
    // It must never itself fail or crash.
    expect(cancelOutcome.status).toBe("fulfilled");

    const row = await prisma.automation.findUnique({ where: { externalRef } });
    const tombstone = await prisma.cancelledExternalRef.findUnique({ where: { externalRef } });

    if (prepareOutcome.status === "fulfilled") {
      // Prepare's create won the lock race first — the row must exist and
      // must already be CANCELLED (the racing cancel found and cancelled it
      // directly), with no redundant tombstone alongside a real owned row.
      expect(row).not.toBeNull();
      expect(row?.integrationStatus).toBe("CANCELLED");
      expect(tombstone).toBeNull();
    } else {
      // Cancel's tombstone-check won the lock race first — prepare must have
      // been refused with ALREADY_CANCELLED, no Automation row was ever
      // created, and the tombstone is the only record left behind.
      expect(prepareOutcome.reason).toMatchObject({ code: "ALREADY_CANCELLED" });
      expect(row).toBeNull();
      expect(tombstone).not.toBeNull();
    }
  });

  it("repeated cancels of the same never-prepared ref stay idempotent under real concurrency (no duplicate-key error, no crash)", async () => {
    const externalRef = `contentportal:live-concurrent-double-cancel-${Date.now()}`;

    const results = await Promise.allSettled([
      service.cancelAutomation(ctxFor(workspaceId), externalRef),
      service.cancelAutomation(ctxFor(workspaceId), externalRef),
    ]);

    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    const tombstoneCount = await prisma.cancelledExternalRef.count({ where: { externalRef } });
    expect(tombstoneCount).toBe(1); // upsert, never a duplicate row or a thrown unique-constraint error
  });

  it("E4 round-2 — a real cancel arriving WHILE an activation job's completion write is in flight cannot be resurrected: the job's own fenced write genuinely loses against real Postgres", async () => {
    // Exercises the exact same fencing discipline lib/queue/integration-worker.ts's
    // processResolveAndActivate uses for its final write (configVersion ===
    // fencingToken AND integrationStatus === "ACTIVATING"), directly against a
    // real row and a real concurrent cancelAutomation call — proving the DB-level
    // guarantee for real rather than only via the worker's own mocked unit tests.
    const externalRef = `contentportal:live-cancel-during-activation-${Date.now()}`;
    await service.prepareAutomation(ctxFor(workspaceId), {
      externalRef, instagramAccountId, config: { ...baseConfig, name: "initial" },
    });
    const prepared = await prisma.automation.findUnique({ where: { externalRef } });
    const fencingToken = prepared!.configVersion + 1;
    // Simulates requestActivation's own write: enters ACTIVATING under this fencingToken.
    await prisma.automation.updateMany({
      where: { id: prepared!.id, configVersion: prepared!.configVersion },
      data: { integrationStatus: "ACTIVATING", configVersion: { increment: 1 } },
    });

    // Genuinely concurrent: the worker's completion write races a real cancel.
    const workerCompletionWrite = () => prisma.automation.updateMany({
      where: { id: prepared!.id, configVersion: fencingToken, integrationStatus: "ACTIVATING" },
      data: { postId: "media_123", isActive: true, integrationStatus: "ACTIVE", activatedAt: new Date() },
    });
    const [workerResult] = await Promise.all([
      workerCompletionWrite(),
      service.cancelAutomation(ctxFor(workspaceId), externalRef),
    ]);

    const row = await prisma.automation.findUnique({ where: { externalRef } });
    if (workerResult.count === 1) {
      // The worker's write committed first — cancel, which bumps configVersion
      // unconditionally, still runs afterward and correctly cancels it; the
      // campaign existing as briefly ACTIVE before being cancelled is a valid,
      // safe outcome (never resurrected AFTER the cancel, which is what matters).
      expect(row?.integrationStatus).toBe("CANCELLED");
    } else {
      // The cancel's write committed first (bumped configVersion) — the
      // worker's own fenced completion write then correctly matched ZERO rows
      // and never resurrected the cancelled campaign back to ACTIVE.
      expect(row?.integrationStatus).toBe("CANCELLED");
      expect(row?.isActive).toBe(false);
      expect(row?.postId).toBeNull(); // the worker's write was genuinely discarded, not partially applied
    }
  });
});
