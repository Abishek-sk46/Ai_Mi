import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatLogRecord,
  logger,
  safeStringify,
  sanitizeErrorMessage,
  sanitizeValue,
} from "./logger";

describe("TASK 10C.1: Hardened Structured Logger", () => {
  it("emits single-line JSON with standard fields to console.log for info", () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (msg: string) => logs.push(msg);

    try {
      logger.info("test-source", "Operation succeeded", {
        projectId: "proj_123",
        durationMs: 45.6,
      });

      assert.equal(logs.length, 1);
      const record = JSON.parse(logs[0]);
      assert.equal(record.level, "info");
      assert.equal(record.source, "test-source");
      assert.equal(record.message, "Operation succeeded");
      assert.equal(record.projectId, "proj_123");
      assert.equal(record.durationMs, 45.6);
      assert.ok(record.timestamp);
    } finally {
      console.log = orig;
    }
  });

  it("emits to console.warn for warnings and console.error for errors", () => {
    const warns: string[] = [];
    const errors: string[] = [];
    const origWarn = console.warn;
    const origError = console.error;
    console.warn = (msg: string) => warns.push(msg);
    console.error = (msg: string) => errors.push(msg);

    try {
      logger.warn("test-source", "Rate limit approaching", { remaining: 2 });
      assert.equal(warns.length, 1);
      const warnRec = JSON.parse(warns[0]);
      assert.equal(warnRec.level, "warn");
      assert.equal(warnRec.message, "Rate limit approaching");

      logger.error("test-source", "Database unreachable", { code: "ECONNREFUSED" });
      assert.equal(errors.length, 1);
      const errRec = JSON.parse(errors[0]);
      assert.equal(errRec.level, "error");
      assert.equal(errRec.message, "Database unreachable");
    } finally {
      console.warn = origWarn;
      console.error = origError;
    }
  });

  it("protects required log fields from colliding metadata keys", () => {
    const record = formatLogRecord("error", "auth-service", "Auth failed", {
      timestamp: "1999-01-01T00:00:00.000Z",
      level: "info",
      source: "spoofed-source",
      message: "spoofed-message",
      requestId: "req_42",
    });

    assert.notEqual(record.timestamp, "1999-01-01T00:00:00.000Z");
    assert.equal(record.level, "error");
    assert.equal(record.source, "auth-service");
    assert.equal(record.message, "Auth failed");
    assert.equal(record.requestId, "req_42");
  });

  it("serializes BigInt values safely without breaking JSON output", () => {
    const record = formatLogRecord("info", "db", "Row count", {
      affectedRows: BigInt("9007199254740993"),
      nested: { id: BigInt(42) },
    });

    const jsonStr = safeStringify(record);
    const parsed = JSON.parse(jsonStr) as {
      affectedRows: string;
      nested: { id: string };
    };
    assert.equal(parsed.affectedRows, "9007199254740993");
    assert.equal(parsed.nested.id, "42");
  });

  it("safely serializes Error objects and scrubs secrets from Error.message", () => {
    const dbErr = new Error(
      "connect failed for postgresql://admin:superSecretPass@db.neon.tech:5432/app"
    );
    (dbErr as Error & { code: string; statusCode: number }).code = "ECONNREFUSED";
    (dbErr as Error & { statusCode: number }).statusCode = 503;

    const sanitized = sanitizeValue(dbErr) as {
      name: string;
      message: string;
      code: string;
      statusCode: number;
    };
    assert.equal(sanitized.name, "Error");
    assert.equal(sanitized.code, "ECONNREFUSED");
    assert.equal(sanitized.statusCode, 503);
    assert.ok(!sanitized.message.includes("superSecretPass"));
    assert.ok(sanitized.message.includes("postgresql://[REDACTED]@db.neon.tech:5432/app"));

    const apiErrMsg = sanitizeErrorMessage(
      "Request failed with Bearer eyJhbGciOiJIUzI1NiJ9.abc and sk-proj1234567890abcdef and password=secret123"
    );
    assert.ok(!apiErrMsg.includes("eyJhbGciOiJIUzI1NiJ9"));
    assert.ok(!apiErrMsg.includes("proj1234567890abcdef"));
    assert.ok(!apiErrMsg.includes("secret123"));
    assert.ok(apiErrMsg.includes("Bearer [REDACTED]"));
    assert.ok(apiErrMsg.includes("sk-[REDACTED]"));
    assert.ok(apiErrMsg.includes("password=[REDACTED]"));
  });

  it("handles circular object references gracefully as [Circular]", () => {
    const parent: Record<string, unknown> = { name: "parent" };
    const child: Record<string, unknown> = { parent };
    parent.child = child;

    const record = formatLogRecord("info", "test", "circular test", { parent });
    const jsonStr = safeStringify(record);
    assert.doesNotThrow(() => JSON.parse(jsonStr));

    const parsed = JSON.parse(jsonStr) as {
      parent: { name: string; child: { parent: string } };
    };
    assert.equal(parsed.parent.name, "parent");
    assert.equal(parsed.parent.child.parent, "[Circular]");
  });

  it("automatically redacts sensitive keys (passwords, tokens, secrets, prompts, values)", () => {
    const meta = {
      userToken: "secret_token_123",
      apiKey: "sk-proj-xyz",
      password: "my-password",
      value: "user prompt text that should not be logged",
      safeField: "safe-value",
      nested: {
        authorizationHeader: "Bearer 12345",
        prompt: "sensitive prompt",
      },
    };

    const sanitized = sanitizeValue(meta) as {
      userToken: string;
      apiKey: string;
      password: string;
      value: string;
      safeField: string;
      nested: {
        authorizationHeader: string;
        prompt: string;
      };
    };

    assert.equal(sanitized.userToken, "[REDACTED]");
    assert.equal(sanitized.apiKey, "[REDACTED]");
    assert.equal(sanitized.password, "[REDACTED]");
    assert.equal(sanitized.value, "[REDACTED]");
    assert.equal(sanitized.safeField, "safe-value");
    assert.equal(sanitized.nested.authorizationHeader, "[REDACTED]");
    assert.equal(sanitized.nested.prompt, "[REDACTED]");
  });
});
