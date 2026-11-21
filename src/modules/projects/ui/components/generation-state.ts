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
