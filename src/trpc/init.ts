import { auth } from '@clerk/nextjs/server';
import { initTRPC, TRPCError } from '@trpc/server';
import { cache } from 'react';
import superjson from 'superjson';

export const createTRPCContext = cache(async () => {
  return { auth: await auth() };
});

export type Context = Awaited<ReturnType<typeof createTRPCContext>>;

// Avoid exporting the entire t-object since it's not very descriptive.
const t = initTRPC.context<Context>().create({
  /**
   * @see https://trpc.io/docs/server/data-transformers
   */
  transformer: superjson,
});

/**
 * Flag attached to errors handled by procedure timing middleware
 * to prevent duplicate logging in downstream HTTP error handlers.
 */
export const TRPC_LOGGED_FLAG = "_loggedByTimingMiddleware";

/**
 * Lightweight procedure execution timing middleware.
 * Records procedure path, type (query/mutation), execution duration in milliseconds,
 * success/failure status, and error code where available.
 *
 * Emits exactly one structured JSON log record per procedure execution.
 * Never logs input parameters or prompts to preserve privacy and safety.
 */
export const timingMiddleware = t.middleware(async ({ path, type, ctx, next }) => {
  const start = performance.now();
  const result = await next();
  const durationMs = Math.round((performance.now() - start) * 100) / 100;
  const userId = ctx.auth?.userId ?? undefined;

  if (result.ok) {
    console.log(
      JSON.stringify({
        level: "info",
        source: "trpc",
        path,
        type,
        durationMs,
        ok: true,
        ...(userId ? { userId } : {}),
        timestamp: new Date().toISOString(),
      })
    );
  } else {
    // Tag the error object to avoid duplicate logging in the HTTP onError handler
    if (result.error && typeof result.error === "object") {
      (result.error as unknown as Record<string, unknown>)[TRPC_LOGGED_FLAG] = true;
    }

    const isClientError = [
      "BAD_REQUEST",
      "UNAUTHORIZED",
      "FORBIDDEN",
      "NOT_FOUND",
      "TOO_MANY_REQUESTS",
    ].includes(result.error.code);

    const logFn = isClientError ? console.warn : console.error;
    logFn(
      JSON.stringify({
        level: isClientError ? "warn" : "error",
        source: "trpc",
        path,
        type,
        durationMs,
        ok: false,
        errorCode: result.error.code,
        message: result.error.message,
        ...(userId ? { userId } : {}),
        timestamp: new Date().toISOString(),
      })
    );
  }

  return result;
});

const isAuthed = t.middleware(({ next, ctx }) => {
  if (!ctx.auth.userId) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Not authenticated',
    });
  } 

  return next({
    ctx: {
      auth: ctx.auth,
    },
  });
});

// Base router and procedure helpers
export const createTRPCRouter = t.router;
export const createCallerFactory = t.createCallerFactory;
export const baseProcedure = t.procedure.use(timingMiddleware);
export const protectedProcedure = baseProcedure.use(isAuthed);
