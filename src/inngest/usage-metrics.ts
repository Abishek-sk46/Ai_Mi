/**
 * Pure, dependency-free helper for extracting and aggregating OpenAI token usage
 * from @inngest/agent-kit AgentResult objects.
 */

export interface AgentResultLike {
  raw?: string | null;
}

export interface ModelUsageSummary {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  aiCallCount: number;
}

export interface AggregatedUsageMetrics {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  aiCallCount: number;
  byModel: Record<string, ModelUsageSummary>;
}

export interface ExtractedUsageRecord {
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

function toNonNegativeFiniteNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

/**
 * Safely parses a single AgentResult.raw JSON string and extracts token usage
 * and model identification. Returns null if raw is missing, malformed, or lacks
 * usable token usage data.
 */
export function extractUsageFromRaw(raw: unknown): ExtractedUsageRecord | null {
  if (typeof raw !== "string") {
    return null;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const usageRaw = record.usage;

  if (!usageRaw || typeof usageRaw !== "object" || Array.isArray(usageRaw)) {
    return null;
  }

  const usage = usageRaw as Record<string, unknown>;
  const promptTokensRaw = toNonNegativeFiniteNumber(usage.prompt_tokens);
  const completionTokensRaw = toNonNegativeFiniteNumber(usage.completion_tokens);
  const totalTokensRaw = toNonNegativeFiniteNumber(usage.total_tokens);

  // Require at least one valid numeric token field to count as a valid usage record
  if (
    promptTokensRaw === null &&
    completionTokensRaw === null &&
    totalTokensRaw === null
  ) {
    return null;
  }

  const promptTokens = promptTokensRaw ?? 0;
  const completionTokens = completionTokensRaw ?? 0;
  const totalTokens = totalTokensRaw ?? promptTokens + completionTokens;

  const model =
    typeof record.model === "string" && record.model.trim().length > 0
      ? record.model.trim()
      : "unknown";

  return {
    model,
    promptTokens,
    completionTokens,
    totalTokens,
  };
}

/**
 * Aggregates token usage across an array of AgentResult-like objects,
 * grouping totals by returned model identifier.
 */
export function aggregateUsageFromAgentResults(
  results: ReadonlyArray<AgentResultLike | null | undefined>
): AggregatedUsageMetrics {
  const summary: AggregatedUsageMetrics = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    aiCallCount: 0,
    byModel: {},
  };

  if (!Array.isArray(results)) {
    return summary;
  }

  for (const item of results) {
    if (!item || typeof item !== "object") {
      continue;
    }

    const extracted = extractUsageFromRaw(item.raw);
    if (!extracted) {
      continue;
    }

    summary.promptTokens += extracted.promptTokens;
    summary.completionTokens += extracted.completionTokens;
    summary.totalTokens += extracted.totalTokens;
    summary.aiCallCount += 1;

    const existing = summary.byModel[extracted.model];
    if (existing) {
      existing.promptTokens += extracted.promptTokens;
      existing.completionTokens += extracted.completionTokens;
      existing.totalTokens += extracted.totalTokens;
      existing.aiCallCount += 1;
    } else {
      summary.byModel[extracted.model] = {
        promptTokens: extracted.promptTokens,
        completionTokens: extracted.completionTokens,
        totalTokens: extracted.totalTokens,
        aiCallCount: 1,
      };
    }
  }

  return summary;
}
