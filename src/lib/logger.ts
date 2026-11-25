/**
 * Lightweight, zero-dependency structured JSON logger for Buildo.
 * Emits single-line JSON records formatted for cloud log aggregation (e.g. Vercel, Datadog, CloudWatch).
 *
 * Guarantees:
 * - One JSON object per log line
 * - Consistent fields: timestamp, level, source, message
 * - Safe handling of Error instances and circular object references
 * - Automatic redaction of sensitive credentials, prompts, and tokens
 * - Dependency-free implementation using native platform primitives
 */

export type LogLevel = "info" | "warn" | "error";

export interface LogMeta {
  [key: string]: unknown;
}

const SENSITIVE_KEYS = new Set([
  "password",
  "token",
  "secret",
  "authorization",
  "cookie",
  "apikey",
  "api_key",
  "prompt",
  "value",
]);

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    SENSITIVE_KEYS.has(lower) ||
    lower.includes("secret") ||
    lower.includes("token") ||
    lower.includes("password") ||
    lower.includes("authorization") ||
    lower.includes("cookie") ||
    lower.includes("apikey") ||
    lower.includes("api_key")
  );
}

export function sanitizeValue(value: unknown, seen = new WeakSet()): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (value instanceof Error) {
    const errorObj: Record<string, unknown> = {
      name: value.name,
      message: value.message,
    };
    if ("code" in value && (value as { code?: unknown }).code) {
      errorObj.code = (value as { code?: unknown }).code;
    }
    return errorObj;
  }

  if (typeof value === "object") {
    if (seen.has(value as object)) {
      return "[Circular]";
    }
    seen.add(value as object);

    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, seen));
    }

    const sanitizedObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveKey(k)) {
        sanitizedObj[k] = "[REDACTED]";
      } else {
        sanitizedObj[k] = sanitizeValue(v, seen);
      }
    }
    return sanitizedObj;
  }

  return value;
}

export function formatLogRecord(
  level: LogLevel,
  source: string,
  message: string,
  meta?: LogMeta
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    source,
    message,
  };

  if (meta && typeof meta === "object") {
    const sanitized = sanitizeValue(meta) as Record<string, unknown>;
    Object.assign(base, sanitized);
  }

  return base;
}

export function safeStringify(record: unknown): string {
  try {
    return JSON.stringify(record);
  } catch {
    return JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      source: "logger",
      message: "Failed to serialize log record",
    });
  }
}

function emitLog(
  level: LogLevel,
  source: string,
  message: string,
  meta?: LogMeta
): void {
  const record = formatLogRecord(level, source, message, meta);
  const jsonString = safeStringify(record);

  switch (level) {
    case "info":
      console.log(jsonString);
      break;
    case "warn":
      console.warn(jsonString);
      break;
    case "error":
      console.error(jsonString);
      break;
  }
}

export const logger = {
  info(source: string, message: string, meta?: LogMeta): void {
    emitLog("info", source, message, meta);
  },
  warn(source: string, message: string, meta?: LogMeta): void {
    emitLog("warn", source, message, meta);
  },
  error(source: string, message: string, meta?: LogMeta): void {
    emitLog("error", source, message, meta);
  },
};
