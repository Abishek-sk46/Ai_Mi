import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runParallelCompletion, runParallelStartup } from "./functions";
import { extractAgentOutputText } from "./failure";
import { aggregateUsageFromAgentResults } from "./usage-metrics";

describe("TASK 11B: Parallel Workflow Operations", () => {
  it("dispatches startup operations (get-previous-files and get-sandbox-id) concurrently", async () => {
    const events: string[] = [];
    let releaseFiles!: () => void;
    let releaseSandbox!: () => void;

    const filesDone = new Promise<void>((resolve) => {
      releaseFiles = resolve;
    });
    const sandboxDone = new Promise<void>((resolve) => {
      releaseSandbox = resolve;
    });

    const startupPromise = runParallelStartup({
      loadPreviousFiles: async () => {
        events.push("files:start");
        await filesDone;
        events.push("files:end");
        return { files: { "app/page.tsx": "code" } };
      },
      createSandbox: async () => {
        events.push("sandbox:start");
        await sandboxDone;
        events.push("sandbox:end");
        return "sbx_parallel_1";
      },
    });

    // Both must have started before either resolves
    assert.deepEqual(events, ["files:start", "sandbox:start"]);

    releaseSandbox();
    releaseFiles();

    const result = await startupPromise;
    assert.deepEqual(result.previousSnapshot, {
      files: { "app/page.tsx": "code" },
    });
    assert.equal(result.sandboxId, "sbx_parallel_1");
  });

  it("dispatches completion operations (get-sandbox-url, title, response) concurrently", async () => {
    const events: string[] = [];
    let releaseUrl!: () => void;
    let releaseTitle!: () => void;
    let releaseResponse!: () => void;

    const urlGate = new Promise<void>((r) => {
      releaseUrl = r;
    });
    const titleGate = new Promise<void>((r) => {
      releaseTitle = r;
    });
    const responseGate = new Promise<void>((r) => {
      releaseResponse = r;
    });

    const completionPromise = runParallelCompletion({
      resolveUrl: async () => {
        events.push("url:start");
        await urlGate;
        events.push("url:end");
        return "https://sbx.e2b.dev";
      },
      generateTitle: async () => {
        events.push("title:start");
        await titleGate;
        events.push("title:end");
        return {
          output: [{ type: "text", content: "Landing Page" }],
          raw: JSON.stringify({
            model: "gpt-4o-mini",
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
          }),
        };
      },
      generateResponse: async () => {
        events.push("response:start");
        await responseGate;
        events.push("response:end");
        return {
          output: [{ type: "text", content: "Built your landing page." }],
          raw: JSON.stringify({
            model: "gpt-4o-mini",
            usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
          }),
        };
      },
    });

    // All three must have started before any resolves
    assert.deepEqual(events, ["url:start", "title:start", "response:start"]);

    releaseTitle();
    releaseResponse();
    releaseUrl();

    const { sandboxUrl, fragmentTitleResult, responseResult } =
      await completionPromise;

    assert.equal(sandboxUrl, "https://sbx.e2b.dev");
    assert.equal(
      extractAgentOutputText(fragmentTitleResult?.output ?? [], "Fragment"),
      "Landing Page"
    );
    assert.equal(
      extractAgentOutputText(responseResult?.output ?? [], "Response"),
      "Built your landing page."
    );

    const usage = aggregateUsageFromAgentResults([
      {
        raw: JSON.stringify({
          model: "gpt-4o",
          usage: { prompt_tokens: 1000, completion_tokens: 300, total_tokens: 1300 },
        }),
      },
      fragmentTitleResult,
      responseResult,
    ]);
    assert.equal(usage.aiCallCount, 3);
    assert.equal(usage.promptTokens, 1220);
    assert.equal(usage.completionTokens, 330);
    assert.equal(usage.totalTokens, 1550);
  });

  it("preserves auxiliary agent fallbacks when one or both auxiliary agents fail", async () => {
    type AuxResult = {
      output: Array<{ type: string; content: string }>;
      raw?: string;
    } | null;

    const { sandboxUrl, fragmentTitleResult, responseResult } =
      await runParallelCompletion<string, AuxResult, AuxResult>({
        resolveUrl: async () => "https://sbx.e2b.dev",
        generateTitle: async () => Promise.reject(new Error("429")).catch(() => null),
        generateResponse: async () => ({
          output: [{ type: "text", content: "Here is your app." }],
          raw: JSON.stringify({
            model: "gpt-4o-mini",
            usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
          }),
        }),
      });

    assert.equal(sandboxUrl, "https://sbx.e2b.dev");
    assert.equal(fragmentTitleResult, null);
    assert.equal(
      extractAgentOutputText((fragmentTitleResult as AuxResult)?.output ?? [], "Fragment"),
      "Fragment"
    );
    assert.equal(
      extractAgentOutputText(responseResult?.output ?? [], "Response"),
      "Here is your app."
    );

    const usage = aggregateUsageFromAgentResults([
      fragmentTitleResult,
      responseResult,
    ]);
    assert.equal(usage.aiCallCount, 1);
    assert.equal(usage.totalTokens, 95);
  });

  it("preserves fail-fast behavior when sandbox URL resolution fails", async () => {
    await assert.rejects(
      async () => {
        await runParallelCompletion({
          resolveUrl: async () => {
            throw new Error("Sandbox host unavailable");
          },
          generateTitle: async () => ({
            output: [{ type: "text", content: "Title" }],
          }),
          generateResponse: async () => ({
            output: [{ type: "text", content: "Response" }],
          }),
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "Sandbox host unavailable");
        return true;
      }
    );
  });
});
