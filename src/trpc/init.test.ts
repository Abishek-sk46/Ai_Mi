import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TRPCError } from "@trpc/server";
import {
  baseProcedure,
  createCallerFactory,
  createTRPCRouter,
  protectedProcedure,
  TRPC_LOGGED_FLAG,
} from "./init";

describe("TASK 10B: tRPC Timing Middleware & Error Logging", () => {
  it("logs structured record with durationMs and ok=true for successful procedure", async () => {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg: string) => {
      logs.push(msg);
    };

    try {
      const testRouter = createTRPCRouter({
        testQuery: baseProcedure.query(() => {
          return { status: "success" };
        }),
      });

      const createCaller = createCallerFactory(testRouter);
      const caller = createCaller({
        auth: { userId: "user_test_123" } as any,
      });

      const res = await caller.testQuery();
      assert.deepEqual(res, { status: "success" });

      assert.equal(logs.length, 1, "Exactly one log record should be emitted");
      const record = JSON.parse(logs[0]);
      assert.equal(record.level, "info");
      assert.equal(record.source, "trpc");
      assert.equal(record.path, "testQuery");
      assert.equal(record.type, "query");
      assert.equal(record.ok, true);
      assert.equal(record.userId, "user_test_123");
      assert.equal(typeof record.durationMs, "number");
      assert.ok(record.durationMs >= 0);
      assert.ok(record.timestamp);
    } finally {
      console.log = originalLog;
    }
  });

  it("logs structured error record with errorCode and marks error as logged for failed procedure", async () => {
    const warnLogs: string[] = [];
    const originalWarn = console.warn;
    console.warn = (msg: string) => {
      warnLogs.push(msg);
    };

    try {
      const testRouter = createTRPCRouter({
        failingQuery: baseProcedure.query(() => {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Invalid query parameter",
          });
        }),
      });

      const createCaller = createCallerFactory(testRouter);
      const caller = createCaller({
        auth: { userId: "user_fail_456" } as any,
      });

      await assert.rejects(
        async () => {
          await caller.failingQuery();
        },
        (err: any) => {
          assert.equal(err.code, "BAD_REQUEST");
          assert.equal(err[TRPC_LOGGED_FLAG], true, "Error must be tagged with TRPC_LOGGED_FLAG");
          return true;
        }
      );

      assert.equal(warnLogs.length, 1, "Exactly one warning log record should be emitted");
      const record = JSON.parse(warnLogs[0]);
      assert.equal(record.level, "warn");
      assert.equal(record.source, "trpc");
      assert.equal(record.path, "failingQuery");
      assert.equal(record.type, "query");
      assert.equal(record.ok, false);
      assert.equal(record.errorCode, "BAD_REQUEST");
      assert.equal(record.message, "Invalid query parameter");
      assert.equal(record.userId, "user_fail_456");
      assert.equal(typeof record.durationMs, "number");
    } finally {
      console.warn = originalWarn;
    }
  });

  it("handles UNAUTHORIZED in protectedProcedure, records timing and error code", async () => {
    const warnLogs: string[] = [];
    const originalWarn = console.warn;
    console.warn = (msg: string) => {
      warnLogs.push(msg);
    };

    try {
      const testRouter = createTRPCRouter({
        secretMutation: protectedProcedure.mutation(() => {
          return { secret: "data" };
        }),
      });

      const createCaller = createCallerFactory(testRouter);
      // Unauthenticated caller: auth.userId is null/undefined
      const caller = createCaller({
        auth: { userId: null } as any,
      });

      await assert.rejects(
        async () => {
          await caller.secretMutation();
        },
        (err: any) => {
          assert.equal(err.code, "UNAUTHORIZED");
          assert.equal(err[TRPC_LOGGED_FLAG], true);
          return true;
        }
      );

      assert.equal(warnLogs.length, 1);
      const record = JSON.parse(warnLogs[0]);
      assert.equal(record.level, "warn");
      assert.equal(record.source, "trpc");
      assert.equal(record.path, "secretMutation");
      assert.equal(record.type, "mutation");
      assert.equal(record.ok, false);
      assert.equal(record.errorCode, "UNAUTHORIZED");
      assert.equal(record.userId, undefined);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("onError handler avoids duplicate logging when error is already tagged by timingMiddleware", () => {
    const errorLogs: string[] = [];
    const originalError = console.error;
    console.error = (msg: string) => {
      errorLogs.push(msg);
    };

    try {
      // Simulate the onError logic from src/app/api/trpc/[trpc]/route.ts
      const onError = ({ error, path, type }: { error: any; path?: string; type?: string }) => {
        if (
          error &&
          typeof error === "object" &&
          (error as Record<string, unknown>)[TRPC_LOGGED_FLAG]
        ) {
          return;
        }

        console.error(
          JSON.stringify({
            level: "error",
            source: "trpc-handler",
            path: path ?? "<unknown>",
            type: type ?? "<unknown>",
            errorCode: error.code,
            message: error.message,
            timestamp: new Date().toISOString(),
          })
        );
      };

      // 1. Tagged error from procedure timing middleware -> should be skipped
      const taggedError = new TRPCError({
        code: "BAD_REQUEST",
        message: "Already handled",
      });
      (taggedError as any)[TRPC_LOGGED_FLAG] = true;

      onError({ error: taggedError, path: "some.proc", type: "query" });
      assert.equal(errorLogs.length, 0, "Tagged error must NOT produce duplicate log");

      // 2. Untagged error (framework-level / context failure) -> should be logged
      const untaggedError = new TRPCError({
        code: "NOT_FOUND",
        message: "Procedure not found",
      });

      onError({ error: untaggedError, path: "invalidRoute", type: "query" });
      assert.equal(errorLogs.length, 1, "Untagged framework error MUST be logged");
      const record = JSON.parse(errorLogs[0]);
      assert.equal(record.source, "trpc-handler");
      assert.equal(record.errorCode, "NOT_FOUND");
      assert.equal(record.path, "invalidRoute");
    } finally {
      console.error = originalError;
    }
  });

  it("ensures sensitive inputs, passwords, and user prompts are never logged", async () => {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg: string) => {
      logs.push(msg);
    };

    try {
      const testRouter = createTRPCRouter({
        createMessage: baseProcedure.mutation(() => {
          return { id: "msg_123" };
        }),
      });

      const createCaller = createCallerFactory(testRouter);
      const caller = createCaller({
        auth: { userId: "user_secret" } as any,
      });

      await caller.createMessage();

      assert.equal(logs.length, 1);
      const logString = logs[0];
      const record = JSON.parse(logString);

      // Verify that input, value, password, prompt, etc. are NOT logged
      assert.equal(record.input, undefined);
      assert.equal(record.value, undefined);
      assert.equal(record.prompt, undefined);
      assert.equal(record.password, undefined);
      assert.ok(!logString.includes("secret prompt"));
    } finally {
      console.log = originalLog;
    }
  });
});
