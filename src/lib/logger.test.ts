import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatLogRecord, logger, safeStringify, sanitizeValue } from "./logger";

describe("TASK 10C: Zero-Dependency Structured Logger", () => {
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

  it("safely serializes Error objects into structured { name, message, code }", () => {
    const customErr = new Error("Connection timed out");
    (customErr as unknown as { code: string }).code = "ETIMEDOUT";

    const sanitized = sanitizeValue(customErr) as Record<string, unknown>;
    assert.equal(sanitized.name, "Error");
    assert.equal(sanitized.message, "Connection timed out");
    assert.equal(sanitized.code, "ETIMEDOUT");
  });

  it("handles circular object references gracefully as [Circular]", () => {
    const parent: Record<string, unknown> = { name: "parent" };
    const child: Record<string, unknown> = { parent };
    parent.child = child;

    const record = formatLogRecord("info", "test", "circular test", { parent });
    const jsonStr = safeStringify(record);
    assert.doesNotThrow(() => JSON.parse(jsonStr));

    const parsed = JSON.parse(jsonStr);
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

    const sanitized = sanitizeValue(meta) as Record<string, any>;
    assert.equal(sanitized.userToken, "[REDACTED]");
    assert.equal(sanitized.apiKey, "[REDACTED]");
    assert.equal(sanitized.password, "[REDACTED]");
    assert.equal(sanitized.value, "[REDACTED]");
    assert.equal(sanitized.safeField, "safe-value");
    assert.equal(sanitized.nested.authorizationHeader, "[REDACTED]");
    assert.equal(sanitized.nested.prompt, "[REDACTED]");
  });
});
