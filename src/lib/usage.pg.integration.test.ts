/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";

import { PrismaClient } from "../generated/prisma";
import { refundCreditForUserMessage } from "./usage";

/**
 * TASK 08P: PostgreSQL Refund Integration Verification (Live DB)
 *
 * Verifies that PostgreSQL's clock_timestamp() re-evaluates row expiry
 * under EvalPlanQual (EPQ) when an UPDATE statement waits on an exclusive row lock
 * held by another transaction, and the usage window expires during the wait.
 *
 * Verification Architecture:
 * 1. Transaction A acquires an exclusive row lock via $queryRaw ("SELECT ... FOR UPDATE")
 *    and verifies the row was locked and captures its backend PID (pg_backend_pid).
 * 2. Transaction B begins the refund UPDATE while the usage window is still active.
 * 3. Synchronization uses PostgreSQL lock-wait observability:
 *    Queries pg_stat_activity and pg_locks to prove Transaction B is specifically the session
 *    holding an ungranted lock blocked by Transaction A's PID (pg_blocking_pids).
 *    No unrelated session or general query match is permitted to satisfy synchronization.
 * 4. The test waits for the usage window to expire in wall-clock time.
 * 5. Transaction A releases its lock, unblocking Transaction B.
 * 6. Transaction B re-evaluates clock_timestamp(), discovers expiry, updates 0 rows,
 *    rolls back, and returns { refunded: false, reason: "window_expired" }.
 * 7. Points remain untouched, no refund marker is committed, and cleanup runs reliably.
 */
describe("TASK 08P: PostgreSQL Refund Integration Verification (Live DB)", () => {
  let isPgAvailable = false;
  let probeClient: PrismaClient | null = null;
  let clientA: PrismaClient | null = null;
  let clientB: PrismaClient | null = null;

  before(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) {
      console.log(
        "[pg-integration] DATABASE_URL is not defined in environment. Skipping live PostgreSQL test."
      );
      return;
    }

    try {
      probeClient = new PrismaClient({
        datasources: { db: { url: dbUrl } },
      });

      // Quick connectivity probe with a 3-second timeout
      const probePromise = probeClient.$queryRaw`SELECT 1 as connected`;
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Connection timeout")), 3000)
      );

      await Promise.race([probePromise, timeoutPromise]);
      isPgAvailable = true;

      // Instantiate two independent PrismaClient instances representing distinct database sessions
      clientA = new PrismaClient({ datasources: { db: { url: dbUrl } } });
      clientB = new PrismaClient({ datasources: { db: { url: dbUrl } } });
      console.log("[pg-integration] Connected to live PostgreSQL server.");
    } catch (err: any) {
      console.log(
        `[pg-integration] Live PostgreSQL unreachable (${err.message}). Skipping live integration test.`
      );
      isPgAvailable = false;
    }
  });

  after(async () => {
    if (clientA) await clientA.$disconnect().catch(() => {});
    if (clientB) await clientB.$disconnect().catch(() => {});
    if (probeClient) await probeClient.$disconnect().catch(() => {});
  });

  it("re-evaluates clock_timestamp() when UPDATE unblocks after row lock wait, rejecting expired refund", async (t) => {
    if (!isPgAvailable || !clientA || !clientB || !probeClient) {
      t.skip(
        "Live PostgreSQL database is not reachable. Skipping live row-lock integration test."
      );
      return;
    }

    const testUserId = `pg_lock_user_${Date.now()}`;
    const testUserMessageId = `msg_pg_lock_${Date.now()}`;
    const rateLimitKey = `rlflx:${testUserId}`;
    const markerKey = `refund:${testUserMessageId}`;

    // Window expires 800ms in the future
    const windowDurationMs = 800;
    const originalWindowExpire = new Date(Date.now() + windowDurationMs);

    // Initial state: User has 5 points consumed in this active window
    await probeClient.usage.create({
      data: {
        key: rateLimitKey,
        points: 5,
        expire: originalWindowExpire,
      },
    });

    let releaseLockA: () => void = () => {};
    let txAPromise: Promise<void> | null = null;
    let refundBPromise: Promise<any> | null = null;

    try {
      let notifyLockAcquired: (pid: number) => void = () => {};
      const lockAcquiredPromise = new Promise<number>((resolve) => {
        notifyLockAcquired = resolve;
      });

      const releaseLockAPromise = new Promise<void>((resolve) => {
        releaseLockA = resolve;
      });

      // 1. Transaction A acquires and holds an exclusive row-level lock on the Usage record.
      // Uses $queryRaw (the correct Prisma API for SELECT ... FOR UPDATE).
      txAPromise = clientA.$transaction(async (txA) => {
        // Retrieve backend PID for Transaction A
        const pidRows = await txA.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid() AS pid
        `;
        const txAPid = Number(pidRows[0]?.pid);

        // Acquire exclusive row lock using $queryRaw
        const lockedRows = await txA.$queryRaw<Array<{ key: string }>>`
          SELECT * FROM "Usage"
          WHERE "key" = ${rateLimitKey}
          FOR UPDATE
        `;

        // Confirm Transaction A actually holds the row lock on exactly 1 record
        assert.equal(
          lockedRows.length,
          1,
          "Transaction A must select and lock exactly 1 row"
        );

        // Signal that Transaction A is actively holding the row lock
        notifyLockAcquired(txAPid);

        // Hold the lock until explicitly released
        await releaseLockAPromise;
      });

      // Wait until Transaction A confirms it holds the lock and provides its PID
      const txAPid = await lockAcquiredPromise;
      assert.ok(txAPid > 0, "Transaction A must have a valid PostgreSQL PID");

      // Verify that original window has NOT yet expired before Transaction B initiates
      const remainingBeforeStart = originalWindowExpire.getTime() - Date.now();
      assert.ok(
        remainingBeforeStart > 200,
        `Transaction B must initiate well before window expiry (remaining: ${remainingBeforeStart}ms)`
      );

      // 2. Transaction B attempts the refund decrement.
      // Because Transaction A holds an exclusive lock on the row, Transaction B's UPDATE blocks in PostgreSQL.
      refundBPromise = refundCreditForUserMessage({
        userId: testUserId,
        userMessageId: testUserMessageId,
        originalWindowExpire: originalWindowExpire.toISOString(),
        prismaClient: clientB,
      });

      // SYNCHRONIZATION VIA POSTGRESQL LOCK-WAIT OBSERVABILITY:
      // Prove that Transaction B has reached PostgreSQL and is waiting on Transaction A's lock
      // before allowing the usage window to expire.
      // 1. Session must be specifically Transaction B's refund UPDATE query.
      // 2. Transaction B must have an ungranted lock in pg_locks.
      // 3. Transaction A's PID must be returned by pg_blocking_pids(TransactionB_PID).
      // 4. Unrelated PostgreSQL sessions cannot satisfy this condition.
      let txBPid: number | null = null;
      const startObserving = Date.now();
      const maxWaitObservabilityMs = 4000;

      while (Date.now() - startObserving < maxWaitObservabilityMs) {
        const blockedSessions = await probeClient.$queryRaw<
          Array<{ pid: number; query: string; wait_event_type: string | null }>
        >`
          SELECT a.pid, a.query, a.wait_event_type
          FROM pg_stat_activity a
          JOIN pg_locks l ON a.pid = l.pid
          WHERE NOT l.granted
            AND ${txAPid}::integer = ANY(pg_blocking_pids(a.pid))
            AND a.query LIKE '%UPDATE "Usage"%'
            AND a.query LIKE '%clock_timestamp()%'
            AND a.pid != pg_backend_pid()
            AND a.pid != ${txAPid}::integer
        `;

        if (blockedSessions.length > 0) {
          txBPid = Number(blockedSessions[0].pid);
          break;
        }

        await new Promise((r) => setTimeout(r, 20));
      }

      assert.ok(
        txBPid !== null && txBPid > 0,
        `Transaction B refund query must be confirmed waiting on Transaction A's row lock in PostgreSQL (txAPid=${txAPid})`
      );

      // Explicitly confirm both required conditions on Transaction B's PID:
      // a) Transaction B has an ungranted lock
      const ungrantedLocks = await probeClient.$queryRaw<Array<{ count: number }>>`
        SELECT count(*)::int AS count
        FROM pg_locks
        WHERE pid = ${txBPid}::integer
          AND granted = false
      `;
      assert.ok(
        Number(ungrantedLocks[0]?.count) > 0,
        `Transaction B (PID ${txBPid}) must have an ungranted lock in pg_locks`
      );

      // b) Transaction A's PID is returned by pg_blocking_pids(TransactionB_PID)
      const blockingPids = await probeClient.$queryRaw<Array<{ pids: number[] }>>`
        SELECT pg_blocking_pids(${txBPid}::integer) AS pids
      `;
      const pidsArray = (blockingPids[0]?.pids || []).map(Number);
      assert.ok(
        pidsArray.includes(txAPid),
        `pg_blocking_pids(${txBPid}) must contain Transaction A's PID (${txAPid}), received: ${JSON.stringify(pidsArray)}`
      );

      // 3. Now that lock contention is proven in PostgreSQL, wait for the window to expire
      const timeRemaining = originalWindowExpire.getTime() - Date.now();
      if (timeRemaining > 0) {
        await new Promise((resolve) => setTimeout(resolve, timeRemaining + 50));
      }

      assert.ok(
        Date.now() > originalWindowExpire.getTime(),
        "Window must expire while Transaction B is waiting on row lock"
      );

      // 4. Release Transaction A's lock
      releaseLockA();
      await txAPromise; // Transaction A commits cleanly and releases lock

      // 5. Await Transaction B completion
      const refundResult = await refundBPromise;

      // 6. Assertions:
      // a) Verify that B's UPDATE re-evaluated clock_timestamp() upon acquiring the lock,
      // discovered that "expire" > clock_timestamp() is FALSE, and returned window_expired
      assert.deepEqual(refundResult, {
        refunded: false,
        reason: "window_expired",
      });

      // b) Verify points in PostgreSQL remain exactly 5
      const postUsage = await probeClient.usage.findUnique({
        where: { key: rateLimitKey },
      });
      assert.equal(
        postUsage?.points,
        5,
        "Usage points in PostgreSQL must NOT be decremented"
      );

      // c) Verify no refund marker was committed in PostgreSQL
      const marker = await probeClient.usage.findUnique({
        where: { key: markerKey },
      });
      assert.equal(
        marker,
        null,
        "No refund marker must be committed when refund is rejected"
      );
    } finally {
      // 7. Cleanup safety:
      // Always release Transaction A's lock so it never hangs if an assertion failed
      releaseLockA();

      // Ensure both transactions resolve/reject cleanly before proceeding to row cleanup
      if (txAPromise) {
        await txAPromise.catch(() => {});
      }
      if (refundBPromise) {
        await refundBPromise.catch(() => {});
      }

      // Clean up test records using probeClient even if assertions fail
      if (probeClient && isPgAvailable) {
        await probeClient.usage
          .deleteMany({
            where: {
              key: {
                in: [rateLimitKey, markerKey],
              },
            },
          })
          .catch(() => {});
      }
    }
  });
});
