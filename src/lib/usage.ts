import { RateLimiterPrisma } from "rate-limiter-flexible";
import { auth } from "@clerk/nextjs/server";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";

const FREE_POINTS = 10;
const PRO_POINTS = 100;
const DURATION = 30 * 24 * 60 * 60;
const GENERATION_COST = 1;

export interface RateLimiterFlexibleDoc {
  key: string;
  points: number;
  expire: Date | null;
}

export interface RateLimiterResWithDoc {
  remainingPoints: number;
  msBeforeNext: number;
  consumedPoints: number;
  isFirstInDuration: boolean;
  rawDoc?: RateLimiterFlexibleDoc | null;
}

/**
 * Extended RateLimiterPrisma that captures the exact PostgreSQL document
 * returned by the atomic _upsert() transaction without information loss.
 */
export class BuildoRateLimiterPrisma extends RateLimiterPrisma {
  // @ts-expect-error - _getRateLimiterRes is an internal method in rate-limiter-flexible runtime but not declared in types
  override _getRateLimiterRes(
    rlKey: string,
    changedPoints: number,
    result: RateLimiterFlexibleDoc
  ) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (RateLimiterPrisma.prototype as any)._getRateLimiterRes.call(
      this,
      rlKey,
      changedPoints,
      result
    );
    (res as RateLimiterResWithDoc).rawDoc = result;
    return res;
  }
}

export async function getUsageTracker(): Promise<BuildoRateLimiterPrisma> {
  const { has } = await auth();
  const hasProAccess = has({ plan: "pro" });

  const usageTracker = new BuildoRateLimiterPrisma({
    storeClient: prisma,
    tableName: "Usage",
    points: hasProAccess ? PRO_POINTS : FREE_POINTS,
    duration: DURATION,
  });
  return usageTracker;
}

export interface ConsumeCreditsResult {
  remainingPoints: number;
  msBeforeNext: number;
  consumedPoints: number;
  isFirstInDuration: boolean;
  expire: Date | null;
}

export async function consumeCredits(): Promise<ConsumeCreditsResult> {
  const { userId } = await auth();

  if (!userId) {
    throw new Error("User not authenticated");
  }

  const usageTracker = await getUsageTracker();
  const result = (await usageTracker.consume(
    userId,
    GENERATION_COST
  )) as RateLimiterResWithDoc;
  const expire = result.rawDoc?.expire ?? null;

  return {
    remainingPoints: result.remainingPoints,
    msBeforeNext: result.msBeforeNext,
    consumedPoints: result.consumedPoints,
    isFirstInDuration: result.isFirstInDuration,
    expire,
  };
}

export async function getUsageStatus() {
  const { userId } = await auth();

  if (!userId) {
    throw new Error("User not authenticated");
  }

  const usageTracker = await getUsageTracker();
  const result = await usageTracker.get(userId);
  return result;
}

export class NoPointsToRefundError extends Error {
  constructor(message = "No consumed points available to refund in active window") {
    super(message);
    this.name = "NoPointsToRefundError";
  }
}

export class WindowExpiredError extends Error {
  constructor(message = "Original usage window has expired") {
    super(message);
    this.name = "WindowExpiredError";
  }
}

export interface RefundResult {
  refunded: boolean;
  reason?:
    | "already_refunded"
    | "no_points_to_refund"
    | "window_expired"
    | "window_unverifiable";
}

/**
 * Atomically refunds 1 credit for a specific user generation.
 * - Enforces that the usage row's expiry strictly matches the generation's original expiry.
 * - Never decrements points from a newer or rolled-over usage window.
 * - Idempotently writes `refund:<userMessageId>` to prevent duplicate refunds.
 * - Re-throws unexpected database errors so Inngest can retry.
 */
export async function refundCreditForUserMessage({
  userId,
  userMessageId,
  originalWindowExpire,
  prismaClient = prisma,
}: {
  userId: string;
  userMessageId: string;
  originalWindowExpire?: string | Date | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prismaClient?: any;
}): Promise<RefundResult> {
  // Policy C: If original window cannot be verified, refuse to decrement an arbitrary window
  if (!originalWindowExpire) {
    logger.warn("usage", "Skipping refund: missing or unverifiable originalWindowExpire", {
      userId,
      userMessageId,
      reason: "window_unverifiable",
    });
    return { refunded: false, reason: "window_unverifiable" };
  }

  const expectedExpire =
    originalWindowExpire instanceof Date
      ? originalWindowExpire
      : new Date(originalWindowExpire);

  if (isNaN(expectedExpire.getTime())) {
    logger.warn("usage", "Skipping refund: invalid originalWindowExpire", {
      userId,
      userMessageId,
      reason: "window_unverifiable",
    });
    return { refunded: false, reason: "window_unverifiable" };
  }

  // If the original usage window has already expired in real time, do not decrement
  if (expectedExpire.getTime() <= Date.now()) {
    logger.warn("usage", "Skipping refund: original usage window has expired", {
      userId,
      userMessageId,
      expectedExpire: expectedExpire.toISOString(),
      reason: "window_expired",
    });
    return { refunded: false, reason: "window_expired" };
  }

  const rateLimitKey = `rlflx:${userId}`;
  const markerKey = `refund:${userMessageId}`;

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return await prismaClient.$transaction(async (tx: any) => {
      // In-transaction time validation: ensure window has not expired between pre-check and transaction start
      if (expectedExpire.getTime() <= Date.now()) {
        throw new WindowExpiredError();
      }

      // Fail safely if database client lacks raw SQL execution capability required for clock_timestamp() validation
      if (typeof tx.$executeRaw !== "function") {
        throw new Error(
          "[usage] Database client does not support $executeRaw required for clock_timestamp() validation"
        );
      }

      // Step 1: Conditionally decrement points ONLY if key, points > 0, AND expire strictly matches.
      // Uses clock_timestamp() instead of NOW() so that if the UPDATE waits for a row lock,
      // the expiry predicate is evaluated against actual wall-clock time upon lock acquisition,
      // rather than the frozen transaction start time.
      const updateCount = await tx.$executeRaw`
        UPDATE "Usage"
        SET "points" = "points" - 1
        WHERE "key" = ${rateLimitKey}
          AND "expire" = ${expectedExpire}
          AND "expire" > clock_timestamp()
          AND "points" > 0
      `;

      // If count === 0, either:
      // - The window has expired (expire <= clock_timestamp() or expectedExpire <= Date.now())
      // - The window has rolled over into a new window (expire !== expectedExpire)
      // - No points were consumed in this window (points === 0)
      // Throwing forces a rollback, preventing the creation of a phantom refund marker.
      if (updateCount === 0) {
        if (expectedExpire.getTime() <= Date.now()) {
          throw new WindowExpiredError();
        }

        const existingRecord = await tx.usage.findUnique({
          where: { key: rateLimitKey },
        });

        if (
          existingRecord &&
          existingRecord.expire &&
          existingRecord.expire.getTime() === expectedExpire.getTime() &&
          existingRecord.points > 0
        ) {
          // Key, expire, and points matched, so failure was strictly due to clock_timestamp() expiry
          throw new WindowExpiredError();
        }

        throw new NoPointsToRefundError();
      }

      // Step 2: Insert durable idempotency marker
      await tx.usage.create({
        data: {
          key: markerKey,
          points: 1,
          expire: null, // Null expire guarantees retention against rate-limiter cleanup
        },
      });

      return { refunded: true };
    });
  } catch (err: unknown) {
    // Condition A: Duplicate refund caught by PostgreSQL primary key constraint (Usage_pkey)
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code: string }).code === "P2002"
    ) {
      return { refunded: false, reason: "already_refunded" };
    }

    // Condition B1: Window expired during or before transaction
    if (err instanceof WindowExpiredError) {
      return { refunded: false, reason: "window_expired" };
    }

    // Condition B2: Window rolled over or no points available
    if (err instanceof NoPointsToRefundError) {
      return { refunded: false, reason: "no_points_to_refund" };
    }

    // Condition C: Unexpected database failure - MUST THROW so Inngest step.run() retries!
    logger.error("usage", "Unexpected error during refund transaction", {
      userId,
      userMessageId,
      error: err,
    });
    throw err;
  }
}
