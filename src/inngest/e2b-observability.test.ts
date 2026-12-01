import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AuthenticationError,
  CommandExitError,
  NotEnoughSpaceError,
  NotFoundError,
  TimeoutError,
} from "@e2b/code-interpreter";
import {
  classifyE2bError,
  logE2bExecution,
} from "./e2b-observability";
import { executeTerminalTool } from "./terminal";
import { executeCreateOrUpdateFilesTool } from "./files";
import { executeReadFilesTool } from "./read-files";
import { executeRestoreProjectFiles } from "./restore";

describe("TASK 10E.2: E2B Sandbox Observability", () => {
  it("classifies actual E2B SDK error types accurately", () => {
    const exitErr = new CommandExitError({
      exitCode: 2,
      stdout: "out",
      stderr: "err",
      error: "Command failed",
    });
    assert.equal(classifyE2bError(exitErr), "command_exit");
    assert.equal(classifyE2bError(new TimeoutError("Timed out")), "timeout");
    assert.equal(classifyE2bError(new AuthenticationError("Bad key")), "auth");
    assert.equal(classifyE2bError(new NotFoundError("Missing")), "not_found");
    assert.equal(classifyE2bError(new NotEnoughSpaceError("Disk full")), "disk_space");

    // SDK errors during connect phase still retain their specific SDK classification
    assert.equal(classifyE2bError(new TimeoutError("Connect timeout"), "connect"), "timeout");
    assert.equal(classifyE2bError(new AuthenticationError("Invalid key"), "connect"), "auth");
  });

  it("classifies connection errors, unknown values, and malformed errors defensively", () => {
    const connErr = new Error("connect ECONNREFUSED");
    (connErr as Error & { code: string }).code = "ECONNREFUSED";
    assert.equal(classifyE2bError(connErr), "connection");
    assert.equal(classifyE2bError(new Error("generic connect fail"), "connect"), "connection");

    assert.equal(classifyE2bError(new Error("boom"), "execute"), "unexpected");
    assert.equal(classifyE2bError(null), "unexpected");
    assert.equal(classifyE2bError(undefined), "unexpected");
    assert.equal(classifyE2bError("raw string error"), "unexpected");
    assert.equal(classifyE2bError({ weird: 123 }), "unexpected");
  });

  it("logs safe metrics without exposing commands, stdout, stderr, or file contents", () => {
    const infoLogs: string[] = [];
    const warnLogs: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (msg: string) => infoLogs.push(msg);
    console.warn = (msg: string) => warnLogs.push(msg);

    try {
      logE2bExecution({
        projectId: "proj_1",
        userId: "user_1",
        userMessageId: "msg_1",
        sandboxId: "sbx_1",
        operation: "terminal",
        ok: true,
        exitCode: 0,
        stdoutLength: 128,
        stderrLength: 0,
        truncated: false,
        connectDurationMs: 12.5,
        executionDurationMs: 85.2,
        totalDurationMs: 97.7,
      });

      assert.equal(infoLogs.length, 1);
      const okRec = JSON.parse(infoLogs[0]) as Record<string, unknown>;
      assert.equal(okRec.level, "info");
      assert.equal(okRec.source, "e2b");
      assert.equal(okRec.operation, "terminal");
      assert.equal(okRec.ok, true);
      assert.equal(okRec.exitCode, 0);
      assert.equal(okRec.stdoutLength, 128);
      assert.equal(okRec.failureCategory, undefined);

      logE2bExecution({
        projectId: "proj_1",
        userId: "user_1",
        userMessageId: "msg_1",
        sandboxId: "sbx_1",
        operation: "terminal",
        ok: false,
        exitCode: 1,
        stdoutLength: 10,
        stderrLength: 42,
        connectDurationMs: 5,
        executionDurationMs: 20,
        totalDurationMs: 25,
        failureCategory: "command_exit",
      });

      assert.equal(warnLogs.length, 1);
      const warnRec = JSON.parse(warnLogs[0]) as Record<string, unknown>;
      assert.equal(warnRec.level, "warn");
      assert.equal(warnRec.failureCategory, "command_exit");
      assert.equal(warnRec.exitCode, 1);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }
  });

  it("never logs sensitive command, stdout, stderr, or file content from tool executors", async () => {
    const infoLogs: string[] = [];
    const origLog = console.log;
    console.log = (msg: string) => infoLogs.push(msg);

    const secretCommand = "echo SUPER_SECRET_CMD_TOKEN_999";
    const secretStdout = "SECRET_ENV_VAR=top_secret_value_abc";
    const secretFileContent = "export const API_SECRET = 'do-not-log-this-code';";

    try {
      await executeTerminalTool({
        command: secretCommand,
        sandboxId: "sbx_test",
        telemetry: { projectId: "p1", userId: "u1", userMessageId: "m1" },
        getSandbox: async () => ({
          commands: {
            run: async () => ({
              exitCode: 0,
              stdout: secretStdout,
              stderr: "",
            }),
          },
        }),
      });

      await executeCreateOrUpdateFilesTool({
        files: [{ path: "src/secret.ts", content: secretFileContent }],
        sandboxId: "sbx_test",
        telemetry: { projectId: "p1", userId: "u1", userMessageId: "m1" },
        getSandbox: async () => ({
          files: {
            write: async () => ({ name: "secret.ts", type: "file", path: "src/secret.ts" } as never),
          },
        }),
      });

      await executeReadFilesTool({
        files: ["src/secret.ts"],
        sandboxId: "sbx_test",
        telemetry: { projectId: "p1", userId: "u1", userMessageId: "m1" },
        getSandbox: async () => ({
          files: {
            read: async () => secretFileContent,
          },
        }),
      });

      await executeRestoreProjectFiles({
        files: { "src/secret.ts": secretFileContent },
        sandboxId: "sbx_test",
        telemetry: { projectId: "p1", userId: "u1", userMessageId: "m1" },
        getSandbox: async () => ({
          files: {
            write: async () => [],
          },
        }),
      });

      assert.equal(infoLogs.length, 4);
      const joined = infoLogs.join("\n");
      assert.ok(!joined.includes("SUPER_SECRET_CMD_TOKEN_999"));
      assert.ok(!joined.includes("top_secret_value_abc"));
      assert.ok(!joined.includes("do-not-log-this-code"));
      assert.ok(!joined.includes("src/secret.ts"));

      const terminalRec = JSON.parse(infoLogs[0]) as Record<string, unknown>;
      assert.equal(terminalRec.operation, "terminal");
      assert.equal(terminalRec.stdoutLength, secretStdout.length);
      assert.equal(typeof terminalRec.connectDurationMs, "number");
      assert.equal(typeof terminalRec.executionDurationMs, "number");
      assert.equal(typeof terminalRec.totalDurationMs, "number");

      const writeRec = JSON.parse(infoLogs[1]) as Record<string, unknown>;
      assert.equal(writeRec.operation, "CreateOrUpdateFiles");
      assert.equal(writeRec.requestedCount, 1);
      assert.equal(writeRec.succeededCount, 1);
      assert.equal(writeRec.failedCount, 0);

      const readRec = JSON.parse(infoLogs[2]) as Record<string, unknown>;
      assert.equal(readRec.operation, "readFiles");
      assert.equal(readRec.requestedCount, 1);
      assert.equal(readRec.succeededCount, 1);

      const restoreRec = JSON.parse(infoLogs[3]) as Record<string, unknown>;
      assert.equal(restoreRec.operation, "restore-previous-files");
      assert.equal(restoreRec.restoredCount, 1);
      assert.equal(restoreRec.batchesExecuted, 1);
    } finally {
      console.log = origLog;
    }
  });
});
