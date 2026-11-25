import {
  AuthenticationError,
  CommandExitError,
  NotEnoughSpaceError,
  NotFoundError,
  TimeoutError,
} from "@e2b/code-interpreter";
import { logger } from "@/lib/logger";

export type E2bFailureCategory =
  | "command_exit"
  | "timeout"
  | "auth"
  | "not_found"
  | "disk_space"
  | "connection"
  | "unexpected";

export type E2bOperation =
  | "get-sandbox-id"
  | "restore-previous-files"
  | "terminal"
  | "CreateOrUpdateFiles"
  | "readFiles"
  | "get-sandbox-url";

export interface E2bTelemetryContext {
  projectId?: string | null;
  userId?: string | null;
  userMessageId?: string | null;
}

export interface E2bExecutionMetrics extends E2bTelemetryContext {
  sandboxId?: string | null;
  operation: E2bOperation;
  ok: boolean;
  durationMs?: number;
  connectDurationMs?: number;
  executionDurationMs?: number;
  totalDurationMs?: number;
  exitCode?: number | null;
  stdoutLength?: number;
  stderrLength?: number;
  truncated?: boolean;
  requestedCount?: number;
  succeededCount?: number;
  failedCount?: number;
  restoredCount?: number;
  batchesExecuted?: number;
  failureCategory?: E2bFailureCategory;
}

const CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * Classifies an E2B error into a grounded failure category using installed SDK
 * error classes first, then phase/network-level context, and defaulting to "unexpected".
 */
export function classifyE2bError(
  err: unknown,
  phase: "create" | "connect" | "execute" = "execute"
): E2bFailureCategory {
  if (err instanceof CommandExitError) {
    return "command_exit";
  }

  if (err instanceof TimeoutError) {
    return "timeout";
  }

  if (err instanceof AuthenticationError) {
    return "auth";
  }

  if (err instanceof NotFoundError) {
    return "not_found";
  }

  if (err instanceof NotEnoughSpaceError) {
    return "disk_space";
  }

  if (err && typeof err === "object") {
    const record = err as { code?: unknown; cause?: unknown };
    if (typeof record.code === "string" && CONNECTION_ERROR_CODES.has(record.code)) {
      return "connection";
    }
    if (record.cause && typeof record.cause === "object") {
      const causeCode = (record.cause as { code?: unknown }).code;
      if (typeof causeCode === "string" && CONNECTION_ERROR_CODES.has(causeCode)) {
        return "connection";
      }
    }
  }

  if (phase === "connect" && err instanceof Error) {
    return "connection";
  }

  return "unexpected";
}

export function measureDurationMs(startMs: number): number {
  return Math.max(0, Math.round((performance.now() - startMs) * 100) / 100);
}

/**
 * Emits a structured E2B execution metric log record using the centralized logger.
 * Only safe numeric, boolean, and identifier metadata are logged.
 */
export function logE2bExecution(metrics: E2bExecutionMetrics): void {
  const payload: Record<string, unknown> = {
    projectId: metrics.projectId ?? null,
    userId: metrics.userId ?? null,
    userMessageId: metrics.userMessageId ?? null,
    sandboxId: metrics.sandboxId ?? null,
    operation: metrics.operation,
    ok: metrics.ok,
  };

  if (metrics.durationMs !== undefined) {
    payload.durationMs = metrics.durationMs;
  }
  if (metrics.connectDurationMs !== undefined) {
    payload.connectDurationMs = metrics.connectDurationMs;
  }
  if (metrics.executionDurationMs !== undefined) {
    payload.executionDurationMs = metrics.executionDurationMs;
  }
  if (metrics.totalDurationMs !== undefined) {
    payload.totalDurationMs = metrics.totalDurationMs;
  }
  if (metrics.exitCode !== undefined) {
    payload.exitCode = metrics.exitCode;
  }
  if (metrics.stdoutLength !== undefined) {
    payload.stdoutLength = metrics.stdoutLength;
  }
  if (metrics.stderrLength !== undefined) {
    payload.stderrLength = metrics.stderrLength;
  }
  if (metrics.truncated !== undefined) {
    payload.truncated = metrics.truncated;
  }
  if (metrics.requestedCount !== undefined) {
    payload.requestedCount = metrics.requestedCount;
  }
  if (metrics.succeededCount !== undefined) {
    payload.succeededCount = metrics.succeededCount;
  }
  if (metrics.failedCount !== undefined) {
    payload.failedCount = metrics.failedCount;
  }
  if (metrics.restoredCount !== undefined) {
    payload.restoredCount = metrics.restoredCount;
  }
  if (metrics.batchesExecuted !== undefined) {
    payload.batchesExecuted = metrics.batchesExecuted;
  }
  if (!metrics.ok && metrics.failureCategory) {
    payload.failureCategory = metrics.failureCategory;
  }

  if (metrics.ok) {
    logger.info("e2b", `E2B ${metrics.operation} succeeded`, payload);
  } else if (metrics.failureCategory === "command_exit") {
    logger.warn("e2b", `E2B ${metrics.operation} exited with non-zero status`, payload);
  } else {
    logger.error("e2b", `E2B ${metrics.operation} failed`, payload);
  }
}
