/**
 * Lightweight, zero-dependency structured JSON logger for Buildo.
 * Emits single-line JSON records formatted for cloud log aggregation (e.g. Vercel, Datadog, CloudWatch).
 *
 * Guarantees:
 * - One JSON object per log line
 * - Consistent fields: timestamp, level, source, message (protected against metadata collisions)
 * - Safe handling of Error instances, BigInt values, and circular object references
 * - Automatic redaction of sensitive keys and secret patterns in error messages
 * - Dependency-free implementation using native platform primitives
 */

export type LogLevel = "info" | "warn" | "error";

export interface LogMeta {
  [key: string]: unknown;
}

const MAX_ERROR_MESSAGE_LENGTH = 500;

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

/**
 * Scrubs credentials, connection-string passwords, bearer tokens, and common API key
 * patterns from error message strings while preserving useful diagnostic context.
 */
export function sanitizeErrorMessage(rawMessage: string): string {
  if (!rawMessage) {
    return "";
  }

  let sanitized = rawMessage
    // Scrub credentials in URLs / connection strings (e.g. postgresql://user:pass@host)
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@\s]+):([^@\s]+)@/g, "$1[REDACTED]@")
    // Scrub Bearer tokens
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    // Scrub OpenAI / Stripe / Clerk / E2B style key prefixes
    .replace(/\b(?:sk|pk|rk)_(?:live|test|proj)_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_KEY]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "sk-[REDACTED]")
    .replace(/\be2b_[A-Za-z0-9_-]{8,}\b/g, "e2b_[REDACTED]")
    // Scrub inline key=value or key: value secrets
    .replace(
      /\b(password|passwd|pwd|token|secret|api_?key|authorization|cookie)\s*[:=]\s*(['"]?)[^\s,'";]+\2/gi,
      "$1=[REDACTED]"
    );

  if (sanitized.length > MAX_ERROR_MESSAGE_LENGTH) {
    sanitized = `${sanitized.slice(0, MAX_ERROR_MESSAGE_LENGTH)}...[truncated]`;
  }

  return sanitized;
}

export function sanitizeValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (value instanceof Error) {
    const errorObj: Record<string, unknown> = {
      name: value.name,
      message: sanitizeErrorMessage(value.message),
    };
    const errorWithMeta = value as Error & {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
    };
    if (errorWithMeta.code !== undefined) {
      errorObj.code = sanitizeValue(errorWithMeta.code, seen);
    }
    if (typeof errorWithMeta.status === "number") {
      errorObj.status = errorWithMeta.status;
    }
    if (typeof errorWithMeta.statusCode === "number") {
      errorObj.statusCode = errorWithMeta.statusCode;
    }
    return errorObj;
  }

  if (typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);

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
  const sanitizedMeta =
    meta && typeof meta === "object"
      ? (sanitizeValue(meta) as Record<string, unknown>)
      : {};

  // Place required base fields last so metadata can never overwrite them
  return {
    ...sanitizedMeta,
    timestamp: new Date().toISOString(),
    level,
    source,
    message: sanitizeErrorMessage(message),
  };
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
