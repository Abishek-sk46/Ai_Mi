/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BuildoRateLimiterPrisma,
  refundCreditForUserMessage,
  type RateLimiterFlexibleDoc,
  type RateLimiterResWithDoc,
} from "./usage";
import { classifyInngestDispatchError } from "./inngest-errors";
import { handleGenerationFailure } from "../inngest/failure";

interface MockUsageRecord {
  key: string;
  points: number;
  expire: Date | null;
}

interface MockMessageRecord {
  id: string;
  projectId: string;
  content: string;
  role: "USER" | "ASSISTANT";
  type: "RESULT" | "ERROR";
  createdAt: Date;
  updatedAt?: Date;
}

function createMockPrismaMessages(initial: MockMessageRecord[] = []) {
  const messages = [...initial];

  const filterMessages = (where: any): MockMessageRecord[] => {
    return messages.filter((m) => {
      if (where.projectId && m.projectId !== where.projectId) return false;
      if (where.id && m.id !== where.id) return false;
      if (where.NOT?.id && m.id === where.NOT.id) return false;
      if (where.role && m.role !== where.role) return false;
      if (where.content && m.content !== where.content) return false;

      if (where.createdAt) {
        if (where.createdAt instanceof Date) {
          if (m.createdAt.getTime() !== where.createdAt.getTime()) return false;
        } else {
          const filter = where.createdAt;
          if (filter.gt && !(m.createdAt.getTime() > filter.gt.getTime())) return false;
          if (filter.gte && !(m.createdAt.getTime() >= filter.gte.getTime())) return false;
          if (filter.lt && !(m.createdAt.getTime() < filter.lt.getTime())) return false;
          if (filter.lte && !(m.createdAt.getTime() <= filter.lte.getTime())) return false;
        }
      }

      return true;
    });
  };

  const sortMessages = (list: MockMessageRecord[], orderBy?: any) => {
    const orderDirection = Array.isArray(orderBy)
      ? orderBy[0]?.createdAt || "asc"
      : orderBy?.createdAt || "asc";

    list.sort((a, b) => {
      if (a.createdAt.getTime() !== b.createdAt.getTime()) {
        return orderDirection === "desc"
          ? b.createdAt.getTime() - a.createdAt.getTime()
          : a.createdAt.getTime() - b.createdAt.getTime();
      }
      return a.id.localeCompare(b.id);
    });
  };

  return {
    messages,
    findFirst: async ({ where, orderBy }: any) => {
      const filtered = filterMessages(where);
      if (filtered.length === 0) return null;
      sortMessages(filtered, orderBy);
      return filtered[0];
    },
    findMany: async ({ where, orderBy, take }: any) => {
      let filtered = filterMessages(where);
      sortMessages(filtered, orderBy);
      if (typeof take === "number") filtered = filtered.slice(0, take);
      return filtered;
    },
    create: async ({ data }: any) => {
      const created: MockMessageRecord = {
        id: "msg_created_" + Math.random().toString(36).substring(7),
        ...data,
        createdAt: data.createdAt ?? new Date(),
      };
      messages.push(created);
      return created;
    },
  };
}

interface MockPrismaUsageClient {
  usage: any;
  $transaction: (fn: (tx: any) => Promise<any>) => Promise<any>;
  $executeRaw?: (strings: TemplateStringsArray, ...values: any[]) => Promise<number>;
  getRecords: () => MockUsageRecord[];
}

function createMockPrismaWithUsage(
  initialRecords: MockUsageRecord[] = [],
  options: { disableRawSql?: boolean; lockDelayMs?: number } = {}
): MockPrismaUsageClient {
  let records: MockUsageRecord[] = initialRecords.map((r) => ({
    ...r,
    expire: r.expire ? new Date(r.expire.getTime()) : null,
  }));

  const createUsageOps = (state: MockUsageRecord[]) => ({
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        key?: string;
        expire?: Date;
        points?: { gt?: number };
        AND?: Array<{ expire?: { gt?: Date } }>;
      };
      data: {
        points?: { decrement?: number };
      };
    }) => {
      let count = 0;
      for (const rec of state) {
        if (where.key && rec.key !== where.key) continue;
        if (where.expire) {
          const expectedTime =
            where.expire instanceof Date
              ? where.expire.getTime()
              : new Date(where.expire).getTime();
          const recTime =
            rec.expire instanceof Date ? rec.expire.getTime() : null;
          if (expectedTime !== recTime) continue;
        }
        if (
          where.points?.gt !== undefined &&
          !(rec.points > where.points.gt)
        ) {
          continue;
        }

        if (where.AND) {
          let andPassed = true;
          for (const andCond of where.AND) {
            if (andCond.expire?.gt) {
              const gtTime = andCond.expire.gt.getTime();
              const recTime =
                rec.expire instanceof Date ? rec.expire.getTime() : null;
              if (!recTime || recTime <= gtTime) {
                andPassed = false;
                break;
              }
            }
          }
          if (!andPassed) continue;
        }

        if (data.points?.decrement) {
          rec.points -= data.points.decrement;
        }
        count++;
      }
      return { count };
    },
    create: async ({
      data,
    }: {
      data: {
        key: string;
        points: number;
        expire: Date | null;
      };
    }) => {
      const existing = state.find((r) => r.key === data.key);
      if (existing) {
        const err = new Error(
          `Unique constraint failed on the fields: (\`key\`)`
        );
        (err as any).code = "P2002";
        throw err;
      }
      const newRec: MockUsageRecord = {
        key: data.key,
        points: data.points,
        expire: data.expire ? new Date(data.expire) : null,
      };
      state.push(newRec);
      return newRec;
    },
    findUnique: async ({ where }: { where: { key: string } }) => {
      return state.find((r) => r.key === where.key) ?? null;
    },
  });

  const createExecuteRaw = (state: MockUsageRecord[]) => {
    return async (strings: TemplateStringsArray, ...values: any[]) => {
      const [rateLimitKey, expectedExpire] = values;
      const expectedTime =
        expectedExpire instanceof Date
          ? expectedExpire.getTime()
          : new Date(expectedExpire).getTime();

      // If lockDelayMs is configured, simulate waiting for row lock
      if (options.lockDelayMs && options.lockDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.lockDelayMs));
      }

      // clock_timestamp() reflects real wall-clock time after lock wait
      const now = Date.now();

      let count = 0;
      for (const rec of state) {
        if (rec.key !== rateLimitKey) continue;
        const recTime = rec.expire instanceof Date ? rec.expire.getTime() : null;
        if (recTime !== expectedTime) continue;
        if (!recTime || recTime <= now) continue;
        if (!(rec.points > 0)) continue;

        rec.points -= 1;
        count++;
      }
      return count;
    };
  };

  let txLock = Promise.resolve();

  const prismaMock: MockPrismaUsageClient = {
    usage: createUsageOps(records),
    $transaction: async (fn: (tx: any) => Promise<any>) => {
      // Serialize transactions with a queue like PostgreSQL row-level locks
      const previousLock = txLock;
      let releaseLock: () => void;
      txLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });

      await previousLock;

      try {
        // Snapshot state for atomic rollback simulation
        const snapshot = records.map((r) => ({
          ...r,
          expire: r.expire ? new Date(r.expire.getTime()) : null,
        }));
        const txUsageState = records.map((r) => ({
          ...r,
          expire: r.expire ? new Date(r.expire.getTime()) : null,
        }));
        const tx: any = {
          usage: createUsageOps(txUsageState),
        };
        if (!options.disableRawSql) {
          tx.$executeRaw = createExecuteRaw(txUsageState);
        }
        try {
          const result = await fn(tx);
          // Commit
          records = txUsageState;
          prismaMock.usage = createUsageOps(records);
          if (!options.disableRawSql) {
            prismaMock.$executeRaw = createExecuteRaw(records);
          }
          return result;
        } catch (err) {
          // Rollback
          records = snapshot;
          prismaMock.usage = createUsageOps(records);
          if (!options.disableRawSql) {
            prismaMock.$executeRaw = createExecuteRaw(records);
          }
          throw err;
        }
      } finally {
        releaseLock!();
      }
    },
    getRecords: () => records,
  };

  if (!options.disableRawSql) {
    prismaMock.$executeRaw = createExecuteRaw(records);
  }

  return prismaMock;
}

describe("TASK 08K: Credit Protection & Window Integrity Tests", () => {
  describe("BuildoRateLimiterPrisma Subclass", () => {
    it("attaches rawDoc to RateLimiterRes without mutating standard properties", () => {
      const mockPrisma = {
        usage: {
          upsert: async () => {},
        },
      };

      const limiter = new BuildoRateLimiterPrisma({
        storeClient: mockPrisma as any,
        tableName: "Usage",
        points: 10,
        duration: 2592000,
      });

      const futureDate = new Date(Date.now() + 1000 * 3600);
      const rawDoc: RateLimiterFlexibleDoc = {
        key: "rlflx:user_123",
        points: 3,
        expire: futureDate,
      };

      // Call internal _getRateLimiterRes
      const res = (limiter as any)._getRateLimiterRes(
        "rlflx:user_123",
        1,
        rawDoc
      ) as RateLimiterResWithDoc;

      assert.equal(res.consumedPoints, 3);
      assert.equal(res.remainingPoints, 7);
      assert.equal(res.isFirstInDuration, false);
      assert.ok(res.msBeforeNext > 0);
      assert.equal(res.rawDoc, rawDoc);
      assert.equal(res.rawDoc?.expire, futureDate);
    });

    it("executes consume() through actual RateLimiterPrisma._upsert path and captures atomic rawDoc.expire", async () => {
      const mockRecords: Record<
        string,
        { key: string; points: number; expire: Date | null }
      > = {};

      const mockStore = {
        Usage: {
          findFirst: async ({ where }: any) => {
            return mockRecords[where.key] ?? null;
          },
          create: async ({ data }: any) => {
            const rec = {
              key: data.key,
              points: data.points,
              expire: data.expire ? new Date(data.expire) : null,
            };
            mockRecords[data.key] = rec;
            return rec;
          },
          update: async ({ where, data }: any) => {
            const existing = mockRecords[where.key];
            if (!existing) throw new Error("Record not found");
            if (data.points !== undefined) existing.points = data.points;
            if (data.expire !== undefined)
              existing.expire = data.expire ? new Date(data.expire) : null;
            return existing;
          },
        },
        $transaction: async (fn: any) => fn(mockStore),
      };

      const limiter = new BuildoRateLimiterPrisma({
        storeClient: mockStore as any,
        tableName: "Usage",
        points: 10,
        duration: 2592000,
      });

      // 1. Initial consume
      const res1 = (await limiter.consume("user_consume_test", 1)) as RateLimiterResWithDoc;

      assert.ok(res1.rawDoc);
      assert.ok(res1.rawDoc.expire instanceof Date);
      assert.equal(res1.consumedPoints, 1);
      assert.equal(res1.remainingPoints, 9);
      assert.equal(res1.isFirstInDuration, true);

      const capturedExpire1 = res1.rawDoc.expire;

      // 2. Second consume within active window preserves same window expiry
      const res2 = (await limiter.consume("user_consume_test", 1)) as RateLimiterResWithDoc;

      assert.ok(res2.rawDoc);
      assert.equal(res2.rawDoc.expire?.getTime(), capturedExpire1.getTime());
      assert.equal(res2.consumedPoints, 2);
      assert.equal(res2.remainingPoints, 8);
      assert.equal(res2.isFirstInDuration, false);
    });

    it("verifies subsequent window rollover cannot change previously captured originalWindowExpire", async () => {
      const mockRecords: Record<
        string,
        { key: string; points: number; expire: Date | null }
      > = {};

      const mockStore = {
        Usage: {
          findFirst: async ({ where }: any) => {
            return mockRecords[where.key] ?? null;
          },
          create: async ({ data }: any) => {
            const rec = {
              key: data.key,
              points: data.points,
              expire: data.expire ? new Date(data.expire) : null,
            };
            mockRecords[data.key] = rec;
            return rec;
          },
          update: async ({ where, data }: any) => {
            const existing = mockRecords[where.key];
            if (!existing) throw new Error("Record not found");
            if (data.points !== undefined) existing.points = data.points;
            if (data.expire !== undefined)
              existing.expire = data.expire ? new Date(data.expire) : null;
            return existing;
          },
        },
        $transaction: async (fn: any) => fn(mockStore),
      };

      const limiter = new BuildoRateLimiterPrisma({
        storeClient: mockStore as any,
        tableName: "Usage",
        points: 10,
        duration: 2592000,
      });

      // Generation A consumes in Window A
      const resA = (await limiter.consume("user_rollover", 1)) as RateLimiterResWithDoc;
      const windowAExpire = resA.rawDoc?.expire;
      assert.ok(windowAExpire instanceof Date);
      const originalWindowExpireA = windowAExpire.toISOString();

      // Ensure distinct timestamps between Window A and Window B
      await new Promise((r) => setTimeout(r, 15));

      // Simulate 30-day window expiration by setting database expire to past
      const pastExpire = new Date(Date.now() - 1000);
      mockRecords["rlflx:user_rollover"].expire = pastExpire;

      // Generation B consumes, triggering automatic window rollover in _upsert()
      const resB = (await limiter.consume("user_rollover", 1)) as RateLimiterResWithDoc;
      const windowBExpire = resB.rawDoc?.expire;
      assert.ok(windowBExpire instanceof Date);
      assert.notEqual(windowBExpire.getTime(), windowAExpire.getTime());
      assert.ok(windowBExpire.getTime() > Date.now());

      // Crucial verification: Generation A's captured originalWindowExpire did not mutate!
      assert.equal(originalWindowExpireA, windowAExpire.toISOString());
      assert.notEqual(originalWindowExpireA, windowBExpire.toISOString());

      // Attempting to refund Generation A against the rolled-over DB cannot touch Window B
      const prismaUsageMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_rollover",
          points: 1,
          expire: windowBExpire,
        },
      ]);

      const refundResult = await refundCreditForUserMessage({
        userId: "user_rollover",
        userMessageId: "msg_gen_A_rollover",
        originalWindowExpire: originalWindowExpireA,
        prismaClient: prismaUsageMock,
      });

      // Rejected because active DB row is on Window B, not Window A
      assert.equal(refundResult.refunded, false);
      assert.equal(
        prismaUsageMock.getRecords().find((r) => r.key === "rlflx:user_rollover")?.points,
        1
      );
    });
  });

  describe("refundCreditForUserMessage - Input Validation & Expired Windows", () => {
    it("skips refund if originalWindowExpire is missing or undefined", async () => {
      const prismaMock = createMockPrismaWithUsage();
      const result = await refundCreditForUserMessage({
        userId: "user_test",
        userMessageId: "msg_123",
        originalWindowExpire: undefined,
        prismaClient: prismaMock,
      });

      assert.deepEqual(result, {
        refunded: false,
        reason: "window_unverifiable",
      });
      assert.equal(prismaMock.getRecords().length, 0);
    });

    it("skips refund if originalWindowExpire is null", async () => {
      const prismaMock = createMockPrismaWithUsage();
      const result = await refundCreditForUserMessage({
        userId: "user_test",
        userMessageId: "msg_123",
        originalWindowExpire: null,
        prismaClient: prismaMock,
      });

      assert.deepEqual(result, {
        refunded: false,
        reason: "window_unverifiable",
      });
      assert.equal(prismaMock.getRecords().length, 0);
    });

    it("skips refund if originalWindowExpire is an invalid date string", async () => {
      const prismaMock = createMockPrismaWithUsage();
      const result = await refundCreditForUserMessage({
        userId: "user_test",
        userMessageId: "msg_123",
        originalWindowExpire: "not-a-valid-date",
        prismaClient: prismaMock,
      });

      assert.deepEqual(result, {
        refunded: false,
        reason: "window_unverifiable",
      });
      assert.equal(prismaMock.getRecords().length, 0);
    });

    it("skips refund if originalWindowExpire is already in the past (expired window)", async () => {
      const pastDate = new Date(Date.now() - 1000 * 60); // 1 minute ago
      const prismaMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_test",
          points: 5,
          expire: pastDate,
        },
      ]);

      const result = await refundCreditForUserMessage({
        userId: "user_test",
        userMessageId: "msg_123",
        originalWindowExpire: pastDate.toISOString(),
        prismaClient: prismaMock,
      });

      assert.deepEqual(result, {
        refunded: false,
        reason: "window_expired",
      });
      // Records must remain unchanged
      assert.equal(prismaMock.getRecords().length, 1);
      assert.equal(prismaMock.getRecords()[0].points, 5);
    });

    it("detects in-transaction expiry boundary race and prevents refund", async () => {
      // Simulate boundary race where originalWindowExpire is 20ms in the future
      const nearFutureDate = new Date(Date.now() + 20);
      const prismaMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_test",
          points: 5,
          expire: nearFutureDate,
        },
      ]);

      // Delay execution slightly so it expires before/during the transaction
      await new Promise((resolve) => setTimeout(resolve, 35));

      const result = await refundCreditForUserMessage({
        userId: "user_test",
        userMessageId: "msg_boundary_race",
        originalWindowExpire: nearFutureDate.toISOString(),
        prismaClient: prismaMock,
      });

      assert.deepEqual(result, {
        refunded: false,
        reason: "window_expired",
      });
      // Records must remain unchanged: points not decremented, no refund marker created
      assert.equal(prismaMock.getRecords().length, 1);
      assert.equal(prismaMock.getRecords()[0].points, 5);
      assert.equal(
        prismaMock.getRecords().find((r: any) => r.key === "refund:msg_boundary_race"),
        undefined
      );
    });
  });

  describe("refundCreditForUserMessage - Atomic Decrement & Window Integrity", () => {
    it("successfully decrements 1 point and creates refund marker with expire: null in active window", async () => {
      const futureDate = new Date(Date.now() + 1000 * 3600); // 1 hour in future
      const prismaMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_test",
          points: 3,
          expire: futureDate,
        },
      ]);

      const result = await refundCreditForUserMessage({
        userId: "user_test",
        userMessageId: "msg_123",
        originalWindowExpire: futureDate.toISOString(),
        prismaClient: prismaMock,
      });

      assert.deepEqual(result, { refunded: true });

      const records = prismaMock.getRecords();
      assert.equal(records.length, 2);

      const usageRecord = records.find((r) => r.key === "rlflx:user_test");
      assert.ok(usageRecord);
      assert.equal(usageRecord.points, 2); // Decremented from 3 to 2

      const markerRecord = records.find((r) => r.key === "refund:msg_123");
      assert.ok(markerRecord);
      assert.equal(markerRecord.points, 1);
      assert.equal(markerRecord.expire, null); // Guarantees retention
    });

    it("accepts originalWindowExpire as Date object", async () => {
      const futureDate = new Date(Date.now() + 1000 * 3600);
      const prismaMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_test",
          points: 1,
          expire: futureDate,
        },
      ]);

      const result = await refundCreditForUserMessage({
        userId: "user_test",
        userMessageId: "msg_date_obj",
        originalWindowExpire: futureDate,
        prismaClient: prismaMock,
      });

      assert.deepEqual(result, { refunded: true });
      assert.equal(prismaMock.getRecords().find((r) => r.key === "rlflx:user_test")?.points, 0);
    });

    it("never decrements into a newer usage window (cross-window protection)", async () => {
      const windowADate = new Date(Date.now() + 1000 * 3600); // Window A
      const windowBDate = new Date(Date.now() + 1000 * 7200); // Window B (rolled over)

      // Active database row is now on Window B
      const prismaMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_test",
          points: 1,
          expire: windowBDate,
        },
      ]);

      // Late Generation A fails and tries to refund with Window A expiry
      const result = await refundCreditForUserMessage({
        userId: "user_test",
        userMessageId: "msg_gen_A",
        originalWindowExpire: windowADate.toISOString(),
        prismaClient: prismaMock,
      });

      // Must fail safe with no_points_to_refund
      assert.deepEqual(result, {
        refunded: false,
        reason: "no_points_to_refund",
      });

      // Window B points MUST NOT be decremented!
      const records = prismaMock.getRecords();
      assert.equal(records.length, 1);
      assert.equal(records[0].points, 1);
      assert.equal(records[0].expire?.getTime(), windowBDate.getTime());
      // No refund marker created because transaction rolled back
      assert.equal(records.find((r) => r.key === "refund:msg_gen_A"), undefined);
    });

    it("rolls back cleanly when active window has 0 points consumed", async () => {
      const futureDate = new Date(Date.now() + 1000 * 3600);
      const prismaMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_test",
          points: 0, // No points consumed
          expire: futureDate,
        },
      ]);

      const result = await refundCreditForUserMessage({
        userId: "user_test",
        userMessageId: "msg_zero_points",
        originalWindowExpire: futureDate.toISOString(),
        prismaClient: prismaMock,
      });

      assert.deepEqual(result, {
        refunded: false,
        reason: "no_points_to_refund",
      });
      // Zero points remains 0, no marker created
      const records = prismaMock.getRecords();
      assert.equal(records.length, 1);
      assert.equal(records[0].points, 0);
    });
  });

  describe("refundCreditForUserMessage - Idempotency & Duplicate Protection", () => {
    it("catches duplicate refund via P2002 error and rolls back decrement", async () => {
      const futureDate = new Date(Date.now() + 1000 * 3600);
      const prismaMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_test",
          points: 5,
          expire: futureDate,
        },
      ]);

      // First refund call
      const firstResult = await refundCreditForUserMessage({
        userId: "user_test",
        userMessageId: "msg_duplicate_test",
        originalWindowExpire: futureDate.toISOString(),
        prismaClient: prismaMock,
      });

      assert.deepEqual(firstResult, { refunded: true });
      assert.equal(
        prismaMock.getRecords().find((r) => r.key === "rlflx:user_test")?.points,
        4
      );

      // Second duplicate refund call
      const secondResult = await refundCreditForUserMessage({
        userId: "user_test",
        userMessageId: "msg_duplicate_test",
        originalWindowExpire: futureDate.toISOString(),
        prismaClient: prismaMock,
      });

      assert.deepEqual(secondResult, {
        refunded: false,
        reason: "already_refunded",
      });

      // Points MUST remain 4, NOT decremented to 3!
      assert.equal(
        prismaMock.getRecords().find((r) => r.key === "rlflx:user_test")?.points,
        4
      );
    });

    it("handles concurrent refund attempts safely without double refunding", async () => {
      const futureDate = new Date(Date.now() + 1000 * 3600);
      const prismaMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_test",
          points: 5,
          expire: futureDate,
        },
      ]);

      // Fire two concurrent refund operations
      const [res1, res2] = await Promise.all([
        refundCreditForUserMessage({
          userId: "user_test",
          userMessageId: "msg_concurrent",
          originalWindowExpire: futureDate.toISOString(),
          prismaClient: prismaMock,
        }),
        refundCreditForUserMessage({
          userId: "user_test",
          userMessageId: "msg_concurrent",
          originalWindowExpire: futureDate.toISOString(),
          prismaClient: prismaMock,
        }),
      ]);

      const outcomes = [res1, res2];
      const successCount = outcomes.filter((o) => o.refunded).length;
      const alreadyRefundedCount = outcomes.filter(
        (o) => !o.refunded && o.reason === "already_refunded"
      ).length;

      assert.equal(successCount, 1);
      assert.equal(alreadyRefundedCount, 1);

      // Exactly 1 decrement must persist
      assert.equal(
        prismaMock.getRecords().find((r) => r.key === "rlflx:user_test")?.points,
        4
      );
    });
  });

  describe("refundCreditForUserMessage - Retry Safety & Database Error Propagation", () => {
    it("re-throws unexpected database errors so Inngest can retry", async () => {
      const futureDate = new Date(Date.now() + 1000 * 3600);
      const buggyPrisma = {
        $transaction: async () => {
          throw new Error("PostgreSQL connection lost: ECONNRESET");
        },
      };

      await assert.rejects(
        async () => {
          await refundCreditForUserMessage({
            userId: "user_test",
            userMessageId: "msg_error_test",
            originalWindowExpire: futureDate.toISOString(),
            prismaClient: buggyPrisma as any,
          });
        },
        {
          name: "Error",
          message: "PostgreSQL connection lost: ECONNRESET",
        }
      );
    });
  });

  describe("TASK 08M: Database Clock Validation (clock_timestamp & Fail-Safe)", () => {
    it("executes $executeRaw with expire > clock_timestamp() and refunds active window", async () => {
      const futureDate = new Date(Date.now() + 1000 * 3600);
      const prismaMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_raw",
          points: 3,
          expire: futureDate,
        },
      ]);

      const result = await refundCreditForUserMessage({
        userId: "user_raw",
        userMessageId: "msg_raw_success",
        originalWindowExpire: futureDate.toISOString(),
        prismaClient: prismaMock,
      });

      assert.deepEqual(result, { refunded: true });

      const records = prismaMock.getRecords();
      assert.equal(
        records.find((r) => r.key === "rlflx:user_raw")?.points,
        2
      );
      assert.ok(
        records.find((r) => r.key === "refund:msg_raw_success")
      );
    });

    it("executes $executeRaw with expire > clock_timestamp() and rejects expired window", async () => {
      const pastDate = new Date(Date.now() - 1000);
      const prismaMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_raw",
          points: 3,
          expire: pastDate,
        },
      ]);

      const result = await refundCreditForUserMessage({
        userId: "user_raw",
        userMessageId: "msg_raw_expired",
        originalWindowExpire: pastDate.toISOString(),
        prismaClient: prismaMock,
      });

      assert.deepEqual(result, {
        refunded: false,
        reason: "window_expired",
      });

      // No points decremented, no marker
      assert.equal(
        prismaMock.getRecords().find((r) => r.key === "rlflx:user_raw")?.points,
        3
      );
      assert.equal(
        prismaMock.getRecords().find((r) => r.key === "refund:msg_raw_expired"),
        undefined
      );
    });

    it("evaluates expire > clock_timestamp() correctly when UPDATE waits for a row lock", async () => {
      // The generation has 15ms left before expiry
      const nearFutureDate = new Date(Date.now() + 15);
      // Simulate that acquiring the row lock blocked for 35ms (longer than the remaining window)
      const prismaMock = createMockPrismaWithUsage(
        [
          {
            key: "rlflx:user_lock_wait",
            points: 4,
            expire: nearFutureDate,
          },
        ],
        { lockDelayMs: 35 }
      );

      const result = await refundCreditForUserMessage({
        userId: "user_lock_wait",
        userMessageId: "msg_lock_wait",
        originalWindowExpire: nearFutureDate.toISOString(),
        prismaClient: prismaMock,
      });

      // Because clock_timestamp() re-evaluates upon lock acquisition (not at transaction start),
      // the predicate expire > clock_timestamp() evaluates to false and the refund is rejected.
      assert.deepEqual(result, {
        refunded: false,
        reason: "window_expired",
      });

      // Zero points decremented, zero refund markers created
      assert.equal(
        prismaMock.getRecords().find((r) => r.key === "rlflx:user_lock_wait")?.points,
        4
      );
      assert.equal(
        prismaMock.getRecords().find((r) => r.key === "refund:msg_lock_wait"),
        undefined
      );
    });

    it("executes $executeRaw and protects against cross-window refund", async () => {
      const windowADate = new Date(Date.now() + 1000 * 3600);
      const windowBDate = new Date(Date.now() + 1000 * 7200);

      // Active DB row is Window B
      const prismaMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_raw",
          points: 2,
          expire: windowBDate,
        },
      ]);

      // Late refund for Window A
      const result = await refundCreditForUserMessage({
        userId: "user_raw",
        userMessageId: "msg_raw_windowA",
        originalWindowExpire: windowADate.toISOString(),
        prismaClient: prismaMock,
      });

      assert.deepEqual(result, {
        refunded: false,
        reason: "no_points_to_refund",
      });

      // Window B points untouched
      assert.equal(
        prismaMock.getRecords().find((r) => r.key === "rlflx:user_raw")?.points,
        2
      );
      assert.equal(
        prismaMock.getRecords().find((r) => r.key === "refund:msg_raw_windowA"),
        undefined
      );
    });

    it("fails safely when $executeRaw is unavailable (missing database capability)", async () => {
      const futureDate = new Date(Date.now() + 1000 * 3600);
      // Simulate client without $executeRaw
      const prismaMock = createMockPrismaWithUsage(
        [
          {
            key: "rlflx:user_no_raw",
            points: 5,
            expire: futureDate,
          },
        ],
        { disableRawSql: true }
      );

      await assert.rejects(
        async () => {
          await refundCreditForUserMessage({
            userId: "user_no_raw",
            userMessageId: "msg_no_raw",
            originalWindowExpire: futureDate.toISOString(),
            prismaClient: prismaMock,
          });
        },
        {
          name: "Error",
          message:
            "[usage] Database client does not support $executeRaw required for clock_timestamp() validation",
        }
      );

      // Verify fail-safe: points are untouched, no phantom refund marker created
      assert.equal(
        prismaMock.getRecords().find((r) => r.key === "rlflx:user_no_raw")?.points,
        5
      );
      assert.equal(
        prismaMock.getRecords().find((r) => r.key === "refund:msg_no_raw"),
        undefined
      );
    });
  });

  describe("classifyInngestDispatchError - Error Classification", () => {
    it("classifies non-errors and generic objects as AMBIGUOUS", () => {
      assert.equal(classifyInngestDispatchError(null), "AMBIGUOUS");
      assert.equal(classifyInngestDispatchError("some string error"), "AMBIGUOUS");
      assert.equal(classifyInngestDispatchError({ foo: "bar" }), "AMBIGUOUS");
    });

    it("classifies client-side pre-send validation errors as DEFINITE_REJECTION", () => {
      assert.equal(
        classifyInngestDispatchError(new Error("We couldn't find an event key")),
        "DEFINITE_REJECTION"
      );
      assert.equal(
        classifyInngestDispatchError(new Error("Failed to send event: empty array")),
        "DEFINITE_REJECTION"
      );
      assert.equal(
        classifyInngestDispatchError(
          new Error("`inngest.send()` called with no events")
        ),
        "DEFINITE_REJECTION"
      );
    });

    it("classifies non-retriable Inngest HTTP status codes as DEFINITE_REJECTION", () => {
      assert.equal(
        classifyInngestDispatchError(new Error("Inngest API Error: 400 Bad Request")),
        "DEFINITE_REJECTION"
      );
      assert.equal(
        classifyInngestDispatchError(new Error("Inngest API Error: 401 Unauthorized")),
        "DEFINITE_REJECTION"
      );
      assert.equal(
        classifyInngestDispatchError(new Error("Inngest API Error: 403 Forbidden")),
        "DEFINITE_REJECTION"
      );
      assert.equal(
        classifyInngestDispatchError(new Error("Inngest API Error: 404 Not Found")),
        "DEFINITE_REJECTION"
      );
      assert.equal(
        classifyInngestDispatchError(new Error("Inngest API Error: 413 Payload Too Large")),
        "DEFINITE_REJECTION"
      );
    });

    it("classifies ambiguous Inngest HTTP status codes as AMBIGUOUS", () => {
      assert.equal(
        classifyInngestDispatchError(new Error("Inngest API Error: 408 Request Timeout")),
        "AMBIGUOUS"
      );
      assert.equal(
        classifyInngestDispatchError(new Error("Inngest API Error: 429 Too Many Requests")),
        "AMBIGUOUS"
      );
      assert.equal(
        classifyInngestDispatchError(new Error("Inngest API Error: 500 Internal Server Error")),
        "AMBIGUOUS"
      );
      assert.equal(
        classifyInngestDispatchError(new Error("Inngest API Error: 502 Bad Gateway")),
        "AMBIGUOUS"
      );
      assert.equal(
        classifyInngestDispatchError(new Error("Inngest API Error: 503 Service Unavailable")),
        "AMBIGUOUS"
      );
      assert.equal(
        classifyInngestDispatchError(new Error("Inngest API Error: 504 Gateway Timeout")),
        "AMBIGUOUS"
      );
    });

    it("classifies fetch network timeouts and generic network failures as AMBIGUOUS", () => {
      assert.equal(
        classifyInngestDispatchError(new TypeError("fetch failed")),
        "AMBIGUOUS"
      );
      assert.equal(
        classifyInngestDispatchError(new Error("ETIMEDOUT: Connection timed out")),
        "AMBIGUOUS"
      );
    });
  });

  describe("handleGenerationFailure - End-to-End Failure & Refund Integration", () => {
    it("persists ASSISTANT ERROR and issues refund for un-refunded terminal failure", async () => {
      const futureDate = new Date(Date.now() + 1000 * 3600);
      const userMessageId = "msg_user_failure";
      const projectId = "project_1";

      const usageMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_1",
          points: 3,
          expire: futureDate,
        },
      ]);

      const prismaMessages = createMockPrismaMessages([
        {
          id: userMessageId,
          projectId,
          role: "USER",
          type: "RESULT",
          content: "Build a landing page",
          createdAt: new Date("2026-11-20T10:00:00.000Z"),
        },
      ]);

      const mockPrisma = {
        message: prismaMessages,
        project: {
          findUnique: async () => ({ userId: "user_1" }),
        },
        usage: usageMock.usage,
        $transaction: usageMock.$transaction,
      };

      const failureEvent = {
        data: {
          event: {
            data: {
              projectId,
              userMessageId,
              userId: "user_1",
              originalWindowExpire: futureDate.toISOString(),
            },
          },
          error: {
            message: "Model execution error",
          },
        },
      };

      const result = await handleGenerationFailure({
        event: failureEvent as any,
        prisma: mockPrisma as any,
        error: new Error("Model execution error"),
      });

      assert.equal(result.persisted, true);
      assert.equal(result.refunded, true);
      assert.equal(result.projectId, projectId);

      // Verify points decremented from 3 to 2
      assert.equal(
        usageMock.getRecords().find((r) => r.key === "rlflx:user_1")?.points,
        2
      );
      // Verify refund marker created
      assert.ok(
        usageMock.getRecords().find((r) => r.key === `refund:${userMessageId}`)
      );
    });

    it("SUCCESS PROTECTION: Never refunds when generation completed with ASSISTANT RESULT", async () => {
      const futureDate = new Date(Date.now() + 1000 * 3600);
      const userMessageId = "msg_user_success";
      const projectId = "project_success";

      const usageMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_1",
          points: 3,
          expire: futureDate,
        },
      ]);

      const prismaMessages = createMockPrismaMessages([
        {
          id: userMessageId,
          projectId,
          role: "USER",
          type: "RESULT",
          content: "Prompt",
          createdAt: new Date("2026-11-20T10:00:00.000Z"),
        },
        {
          id: "msg_assistant_result",
          projectId,
          role: "ASSISTANT",
          type: "RESULT", // Completed successfully!
          content: "Done!",
          createdAt: new Date("2026-11-20T10:00:05.000Z"),
        },
      ]);

      const mockPrisma = {
        message: prismaMessages,
        usage: usageMock.usage,
        $transaction: usageMock.$transaction,
      };

      const failureEvent = {
        data: {
          event: {
            data: {
              projectId,
              userMessageId,
              userId: "user_1",
              originalWindowExpire: futureDate.toISOString(),
            },
          },
        },
      };

      const result = await handleGenerationFailure({
        event: failureEvent as any,
        prisma: mockPrisma as any,
        error: new Error("Late failure notification"),
      });

      assert.equal(result.persisted, false);
      assert.equal(result.refunded, false);
      assert.equal(result.reason, "already_handled");

      // Points must NOT be decremented!
      assert.equal(
        usageMock.getRecords().find((r) => r.key === "rlflx:user_1")?.points,
        3
      );
    });

    it("CRASH RECOVERY: Restores un-refunded credit if ASSISTANT ERROR was already persisted", async () => {
      const futureDate = new Date(Date.now() + 1000 * 3600);
      const userMessageId = "msg_user_crash";
      const projectId = "project_crash";

      const usageMock = createMockPrismaWithUsage([
        {
          key: "rlflx:user_1",
          points: 3,
          expire: futureDate,
        },
      ]);

      const prismaMessages = createMockPrismaMessages([
        {
          id: userMessageId,
          projectId,
          role: "USER",
          type: "RESULT",
          content: "Prompt",
          createdAt: new Date("2026-11-20T10:00:00.000Z"),
        },
        {
          id: "msg_existing_error",
          projectId,
          role: "ASSISTANT",
          type: "ERROR", // Already persisted before crash
          content: "Failed before refund committed",
          createdAt: new Date("2026-11-20T10:00:05.000Z"),
        },
      ]);

      const mockPrisma = {
        message: prismaMessages,
        project: {
          findUnique: async () => ({ userId: "user_1" }),
        },
        usage: usageMock.usage,
        $transaction: usageMock.$transaction,
      };

      const failureEvent = {
        data: {
          event: {
            data: {
              projectId,
              userMessageId,
              userId: "user_1",
              originalWindowExpire: futureDate.toISOString(),
            },
          },
        },
      };

      // Handler retried by Inngest after previous crash
      const result = await handleGenerationFailure({
        event: failureEvent as any,
        prisma: mockPrisma as any,
        error: new Error("Retried failure event"),
      });

      assert.equal(result.persisted, false);
      assert.equal(result.refunded, true); // Recovery refund succeeded!
      assert.equal(result.reason, "already_handled");

      // Verify points decremented from 3 to 2
      assert.equal(
        usageMock.getRecords().find((r) => r.key === "rlflx:user_1")?.points,
        2
      );
      // Verify refund marker created
      assert.ok(
        usageMock.getRecords().find((r) => r.key === `refund:${userMessageId}`)
      );
    });
  });
});
