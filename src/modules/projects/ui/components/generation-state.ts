export const DEFAULT_GENERATION_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
export const GENERATION_POLL_INTERVAL_MS = 2000; // 2 seconds

export interface MessageLike {
  role?: "USER" | "ASSISTANT" | string;
  createdAt?: Date | string | number;
  [key: string]: unknown;
}

export interface GenerationState {
  isGenerating: boolean;
  isTimedOut: boolean;
  lastMessage: MessageLike | null;
  elapsedMs: number;
}

export interface DeriveGenerationStateParams {
  messages?: MessageLike[] | null;
  now?: number;
  timeoutMs?: number;
}

/**
 * Derives generation state, timeout status, and elapsed duration from the messages array.
 *
 * Rules:
 * - Empty messages -> not generating, not timed out.
 * - Latest message is ASSISTANT -> not generating, not timed out.
 * - Latest message is USER and within timeout -> generating, not timed out.
 * - Latest message is USER and exceeds timeout -> not generating, timed out (allowing recovery).
 */
export function deriveGenerationState({
  messages,
  now = Date.now(),
  timeoutMs = DEFAULT_GENERATION_TIMEOUT_MS,
}: DeriveGenerationStateParams): GenerationState {
  if (!messages || messages.length === 0) {
    return {
      isGenerating: false,
      isTimedOut: false,
      lastMessage: null,
      elapsedMs: 0,
    };
  }

  const lastMessage = messages[messages.length - 1];
  if (!lastMessage || lastMessage.role !== "USER") {
    return {
      isGenerating: false,
      isTimedOut: false,
      lastMessage: lastMessage ?? null,
      elapsedMs: 0,
    };
  }

  let createdAtMs = now;
  if (lastMessage.createdAt) {
    if (lastMessage.createdAt instanceof Date) {
      createdAtMs = lastMessage.createdAt.getTime();
    } else if (typeof lastMessage.createdAt === "number") {
      createdAtMs = lastMessage.createdAt;
    } else if (typeof lastMessage.createdAt === "string") {
      const parsed = new Date(lastMessage.createdAt).getTime();
      if (!isNaN(parsed)) {
        createdAtMs = parsed;
      }
    }
  }

  const elapsedMs = Math.max(0, now - createdAtMs);
  const isTimedOut = elapsedMs > timeoutMs;
  const isGenerating = !isTimedOut;

  return {
    isGenerating,
    isTimedOut,
    lastMessage,
    elapsedMs,
  };
}

/**
 * Computes the polling refetch interval for TanStack Query.
 * Returns pollIntervalMs (default 2000ms) only while generation is actively running.
 * Returns false when generation is completed or timed out.
 */
export function computeGenerationRefetchInterval({
  messages,
  now = Date.now(),
  timeoutMs = DEFAULT_GENERATION_TIMEOUT_MS,
  pollIntervalMs = GENERATION_POLL_INTERVAL_MS,
}: DeriveGenerationStateParams & { pollIntervalMs?: number }): number | false {
  const { isGenerating } = deriveGenerationState({ messages, now, timeoutMs });
  return isGenerating ? pollIntervalMs : false;
}

export interface GenerationStatusLike {
  id: string;
  role: "USER" | "ASSISTANT" | string;
  type: "RESULT" | "ERROR" | string;
  createdAt: Date | string | number;
}

/**
 * Returns true when the lightweight status query has observed a newly completed
 * ASSISTANT message (RESULT or ERROR) that is not yet present in `messages` and
 * has not already triggered an invalidation.
 */
export function shouldInvalidateMessagesForStatus({
  latestStatus,
  messages,
  lastInvalidatedStatusId,
}: {
  latestStatus?: GenerationStatusLike | null;
  messages?: Array<{ id?: string }> | null;
  lastInvalidatedStatusId?: string | null;
}): boolean {
  if (!latestStatus || latestStatus.role !== "ASSISTANT") {
    return false;
  }

  if (lastInvalidatedStatusId && latestStatus.id === lastInvalidatedStatusId) {
    return false;
  }

  if (messages && messages.some((m) => m.id === latestStatus.id)) {
    return false;
  }

  return true;
}

/**
 * Computes the polling interval for the lightweight `messages.getStatus` query.
 * - Stops polling (`false`) when `isGenerating` is false.
 * - Stops polling (`false`) when `latestStatus` reports an unseen ASSISTANT completion.
 * - Ignores stale cached ASSISTANT status from an earlier turn already in `messages`.
 * - Stops polling (`false`) when the 5-minute generation timeout is exceeded.
 */
export function computeStatusPollingInterval({
  isGenerating,
  latestStatus,
  messages,
  now = Date.now(),
  timeoutMs = DEFAULT_GENERATION_TIMEOUT_MS,
  pollIntervalMs = GENERATION_POLL_INTERVAL_MS,
}: {
  isGenerating: boolean;
  latestStatus?: GenerationStatusLike | null;
  messages?: MessageLike[] | null;
  now?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): number | false {
  if (!isGenerating) {
    return false;
  }

  if (latestStatus) {
    const isAlreadyInMessages = Boolean(
      messages?.some((m) => (m as { id?: string }).id === latestStatus.id)
    );

    if (latestStatus.role === "ASSISTANT" && !isAlreadyInMessages) {
      return false;
    }

    if (latestStatus.role === "USER") {
      const { isGenerating: statusActive } = deriveGenerationState({
        messages: [{ role: latestStatus.role, createdAt: latestStatus.createdAt }],
        now,
        timeoutMs,
      });
      return statusActive ? pollIntervalMs : false;
    }
  }

  // Fallback to current messages state while initial status request is in-flight
  // or if cached status belongs to an earlier completed turn
  return computeGenerationRefetchInterval({
    messages,
    now,
    timeoutMs,
    pollIntervalMs,
  });
}
