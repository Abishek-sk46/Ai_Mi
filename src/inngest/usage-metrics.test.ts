import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aggregateUsageFromAgentResults,
  extractUsageFromRaw,
} from "./usage-metrics";

describe("TASK 10D.2: OpenAI Token Usage Extraction & Aggregation", () => {
  it("extracts valid usage and model from a standard OpenAI raw response", () => {
    const raw = JSON.stringify({
      id: "chatcmpl-123",
      object: "chat.completion",
      model: "gpt-4o-2024-08-06",
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 350,
        total_tokens: 1550,
      },
    });

    const extracted = extractUsageFromRaw(raw);
    assert.deepEqual(extracted, {
      model: "gpt-4o-2024-08-06",
      promptTokens: 1200,
      completionTokens: 350,
      totalTokens: 1550,
    });
  });

  it("aggregates multiple AgentResults across different models", () => {
    const results = [
      {
        raw: JSON.stringify({
          model: "gpt-4o-2024-08-06",
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 400,
            total_tokens: 1400,
          },
        }),
      },
      {
        raw: JSON.stringify({
          model: "gpt-4o-2024-08-06",
          usage: {
            prompt_tokens: 1500,
            completion_tokens: 600,
            total_tokens: 2100,
          },
        }),
      },
      {
        raw: JSON.stringify({
          model: "gpt-4o-mini-2024-07-18",
          usage: {
            prompt_tokens: 200,
            completion_tokens: 30,
            total_tokens: 230,
          },
        }),
      },
    ];

    const aggregated = aggregateUsageFromAgentResults(results);
    assert.deepEqual(aggregated, {
      promptTokens: 2700,
      completionTokens: 1030,
      totalTokens: 3730,
      aiCallCount: 3,
      byModel: {
        "gpt-4o-2024-08-06": {
          promptTokens: 2500,
          completionTokens: 1000,
          totalTokens: 3500,
          aiCallCount: 2,
        },
        "gpt-4o-mini-2024-07-18": {
          promptTokens: 200,
          completionTokens: 30,
          totalTokens: 230,
          aiCallCount: 1,
        },
      },
    });
  });

  it("handles missing or empty raw strings safely", () => {
    assert.equal(extractUsageFromRaw(undefined), null);
    assert.equal(extractUsageFromRaw(null), null);
    assert.equal(extractUsageFromRaw(""), null);
    assert.equal(extractUsageFromRaw("   "), null);

    const aggregated = aggregateUsageFromAgentResults([
      { raw: undefined },
      { raw: "" },
      null,
      undefined,
    ]);
    assert.deepEqual(aggregated, {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      aiCallCount: 0,
      byModel: {},
    });
  });

  it("handles invalid JSON and non-object JSON safely", () => {
    assert.equal(extractUsageFromRaw("{not-valid-json"), null);
    assert.equal(extractUsageFromRaw("[]"), null);
    assert.equal(extractUsageFromRaw("123"), null);
    assert.equal(extractUsageFromRaw('"string"'), null);
    assert.equal(extractUsageFromRaw("null"), null);
  });

  it("handles missing usage object safely", () => {
    const raw = JSON.stringify({
      id: "chatcmpl-no-usage",
      model: "gpt-4o",
      choices: [],
    });
    assert.equal(extractUsageFromRaw(raw), null);
  });

  it("handles incomplete usage fields defensively", () => {
    // Missing total_tokens: falls back to promptTokens + completionTokens
    const missingTotal = JSON.stringify({
      model: "gpt-4o",
      usage: {
        prompt_tokens: 300,
        completion_tokens: 120,
      },
    });
    assert.deepEqual(extractUsageFromRaw(missingTotal), {
      model: "gpt-4o",
      promptTokens: 300,
      completionTokens: 120,
      totalTokens: 420,
    });

    // Missing model: falls back to "unknown"
    const missingModel = JSON.stringify({
      usage: {
        prompt_tokens: 50,
        completion_tokens: 10,
        total_tokens: 60,
      },
    });
    assert.deepEqual(extractUsageFromRaw(missingModel), {
      model: "unknown",
      promptTokens: 50,
      completionTokens: 10,
      totalTokens: 60,
    });
  });

  it("rejects malformed or invalid numeric usage values", () => {
    const nonNumericUsage = JSON.stringify({
      model: "gpt-4o",
      usage: {
        prompt_tokens: "100",
        completion_tokens: null,
        total_tokens: -5,
      },
    });
    assert.equal(extractUsageFromRaw(nonNumericUsage), null);

    const mixedInvalidAndValid = [
      { raw: nonNumericUsage },
      { raw: "{broken" },
      {
        raw: JSON.stringify({
          model: "gpt-4o-mini",
          usage: {
            prompt_tokens: 80,
            completion_tokens: 20,
            total_tokens: 100,
          },
        }),
      },
    ];

    const aggregated = aggregateUsageFromAgentResults(mixedInvalidAndValid);
    assert.equal(aggregated.aiCallCount, 1);
    assert.equal(aggregated.totalTokens, 100);
    assert.deepEqual(Object.keys(aggregated.byModel), ["gpt-4o-mini"]);
  });
});
