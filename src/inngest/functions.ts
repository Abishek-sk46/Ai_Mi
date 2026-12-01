import z from "zod";
import { Sandbox } from "@e2b/code-interpreter";
import {
  createAgent,
  createNetwork,
  createState,
  createTool,
  openai,
  Message,
  Tool,
} from "@inngest/agent-kit";

import { FRAGMENT_TITLE_PROMPT, PROMPT, RESPONSE_PROMPT } from "@/prompt";

import { inngest } from "./client";
import { getAsyncCtx } from "inngest/experimental";
import {
  extractAgentOutputText,
  handleGenerationFailure,
  loadPreviousConversationMessages,
  resolveSandboxUrl,
  saveGenerationResult,
} from "./failure";
import { executeCreateOrUpdateFilesTool } from "./files";
import { executeReadFilesTool } from "./read-files";
import {
  buildAgentSystemPrompt,
  executeRestoreProjectFiles,
  loadProjectFileSnapshot,
  reconcileFileWriteErrors,
  reconcileTerminalRecovery,
  shouldPersistFragment,
} from "./restore";
import { executeTerminalTool } from "./terminal";
import { getSandbox, lastAssistantTextMessageContent } from "./utils";

import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { SANDBOX_TIMEOUT } from "./types";
import { refundCreditForUserMessage } from "@/lib/usage";
import { aggregateUsageFromAgentResults } from "./usage-metrics";
import {
  classifyE2bError,
  logE2bExecution,
  measureDurationMs,
} from "./e2b-observability";

interface AgentState {
  summary: string;
  files: { [path: string]: string };
  unresolvedFileErrors: Record<string, string>;
}

/**
 * Runs independent startup operations concurrently: loading the historical
 * project snapshot from PostgreSQL and provisioning the E2B sandbox.
 */
export async function runParallelStartup<TSnapshot, TSandboxId>({
  loadPreviousFiles,
  createSandbox,
}: {
  loadPreviousFiles: () => Promise<TSnapshot>;
  createSandbox: () => Promise<TSandboxId>;
}): Promise<{ previousSnapshot: TSnapshot; sandboxId: TSandboxId }> {
  const [previousSnapshot, sandboxId] = await Promise.all([
    loadPreviousFiles(),
    createSandbox(),
  ]);
  return { previousSnapshot, sandboxId };
}

/**
 * Runs independent completion operations concurrently: resolving the E2B
 * preview URL and generating the fragment title and assistant response.
 * Auxiliary LLM calls preserve their individual fallback behavior, while
 * sandbox URL resolution remains fail-fast.
 */
export async function runParallelCompletion<
  TUrl,
  TTitleResult,
  TResponseResult,
>({
  resolveUrl,
  generateTitle,
  generateResponse,
}: {
  resolveUrl: () => Promise<TUrl>;
  generateTitle: () => Promise<TTitleResult>;
  generateResponse: () => Promise<TResponseResult>;
}): Promise<{
  sandboxUrl: TUrl;
  fragmentTitleResult: TTitleResult;
  responseResult: TResponseResult;
}> {
  const [sandboxUrl, fragmentTitleResult, responseResult] = await Promise.all([
    resolveUrl(),
    generateTitle(),
    generateResponse(),
  ]);
  return { sandboxUrl, fragmentTitleResult, responseResult };
}

export const codeAgentFunctions = inngest.createFunction(
  {
    id: "code-agent",
    concurrency: [{ key: "event.data.projectId", limit: 1 }],
    onFailure: async ({ event, error, step }) => {
      await handleGenerationFailure({
        event,
        error,
        prisma,
        step,
      });
    },
  },
  { event: "code-agent/run" },
  async ({ event, step, ...args }) => {
    // Patch async context for @inngest/agent-kit v0.8.x compatibility
    const asyncCtx = (await getAsyncCtx()) as unknown as (Record<string, unknown> & { ctx?: unknown }) | null;
    if (asyncCtx && !asyncCtx.ctx) {
      asyncCtx.ctx = { step, event, ...args };
    }

    const e2bTelemetry = {
      projectId: event.data.projectId,
      userId: event.data.userId ?? null,
      userMessageId: event.data.userMessageId ?? null,
    };

    const { previousSnapshot, sandboxId } = await runParallelStartup({
      loadPreviousFiles: () =>
        step.run("get-previous-files", async () => {
          return await loadProjectFileSnapshot(prisma, event.data.projectId);
        }),
      createSandbox: () =>
        step.run("get-sandbox-id", async () => {
          const start = performance.now();
          try {
            const sandbox = await Sandbox.create("vibe-prg1");
            await sandbox.setTimeout(SANDBOX_TIMEOUT);
            logE2bExecution({
              ...e2bTelemetry,
              sandboxId: sandbox.sandboxId,
              operation: "get-sandbox-id",
              ok: true,
              durationMs: measureDurationMs(start),
            });
            return sandbox.sandboxId;
          } catch (err) {
            logE2bExecution({
              ...e2bTelemetry,
              operation: "get-sandbox-id",
              ok: false,
              durationMs: measureDurationMs(start),
              failureCategory: classifyE2bError(err, "create"),
            });
            throw err;
          }
        }),
    });

    if (previousSnapshot.invalidHistoricalEntries.length > 0) {
      logger.warn("code-agent", "Skipped invalid historical file entries", {
        projectId: event.data.projectId,
        userMessageId: event.data.userMessageId,
        count: previousSnapshot.invalidHistoricalEntries.length,
        invalidEntries: previousSnapshot.invalidHistoricalEntries,
      });
    }

    const restoreResult = await executeRestoreProjectFiles({
      files: previousSnapshot.files,
      sandboxId,
      getSandbox,
      step,
      telemetry: e2bTelemetry,
    });

    if (!restoreResult.ok) {
      logger.error("code-agent", "Project file restoration failed", {
        projectId: event.data.projectId,
        userMessageId: event.data.userMessageId,
        error: restoreResult.error,
        failedFiles: restoreResult.failedFiles,
      });

      await step.run("save-restore-error", async () => {
        return await prisma.message.create({
          data: {
            projectId: event.data.projectId,
            content:
              "Something went wrong while restoring your previous project files. Please try again.",
            role: "ASSISTANT",
            type: "ERROR",
          },
        });
      });

      if (event.data.userMessageId) {
        await step.run("refund-restore-error", async () => {
          let userId = event.data.userId;
          if (!userId) {
            const project = await prisma.project.findUnique({
              where: { id: event.data.projectId },
              select: { userId: true },
            });
            userId = project?.userId;
          }
          if (userId) {
            await refundCreditForUserMessage({
              userId,
              userMessageId: event.data.userMessageId,
              originalWindowExpire: event.data.originalWindowExpire,
              prismaClient: prisma,
            });
          }
        });
      }

      return {
        url: null,
        title: "Error",
        files: {},
        summary: "",
        error: restoreResult.error,
      };
    }

    const previousMessages = await step.run("get-previous-messages", async () => {
      return (await loadPreviousConversationMessages({
        projectId: event.data.projectId,
        userMessageId: event.data.userMessageId,
        prisma,
        take: 5,
      })) as Message[];
    });

    const restoredFilePaths = Object.keys(previousSnapshot.files);

    const state = createState<AgentState>(
      {
        summary: "",
        files: { ...previousSnapshot.files },
        unresolvedFileErrors: {},
      },
      {
        messages: previousMessages,
      }
    );

    const codeagent = createAgent<AgentState>({
      name: "code-agent",
      description: "An expert coding agent",
      system: buildAgentSystemPrompt(PROMPT, restoredFilePaths),
      model: openai({
        model: "gpt-4o",
        defaultParameters: { temperature: 0.5 },
      }),
      tools: [
        createTool({
          name: "terminal",
          description: "Use terminal to run commands",
          parameters: z.object({
            command: z.string(),
          }),

          handler: async (
            { command },
            { step, network }: Tool.Options<AgentState>
          ) => {
            const toolResult = await executeTerminalTool({
              command,
              sandboxId,
              getSandbox,
              step,
              telemetry: e2bTelemetry,
            });

            if (network) {
              network.state.data.unresolvedFileErrors = reconcileTerminalRecovery(
                network.state.data.unresolvedFileErrors || {},
                command,
                toolResult
              );
            }

            return toolResult;
          },
        }),

        createTool({
          name: "createOrUpdateFiles",
          description: "Create or update files in the sandbox",
          parameters: z.object({
            files: z.array(
              z.object({
                path: z.string(),
                content: z.string(),
              })
            ),
          }),
          handler: async (
            { files },
            { step, network }: Tool.Options<AgentState>
          ) => {
            const toolResult = await executeCreateOrUpdateFilesTool({
              files,
              sandboxId,
              getSandbox,
              network,
              step,
              telemetry: e2bTelemetry,
            });

            if (network) {
              network.state.data.unresolvedFileErrors = reconcileFileWriteErrors(
                network.state.data.unresolvedFileErrors || {},
                toolResult
              );
            }

            return toolResult;
          },
        }),
        createTool({
          name: "readFiles",
          description: "Read project-relative files from the sandbox",
          parameters: z.object({
            files: z.array(z.string()),
          }),
          handler: async ({ files }, { step }) => {
            return await executeReadFilesTool({
              files,
              sandboxId,
              getSandbox,
              step,
              telemetry: e2bTelemetry,
            });
          },
        }),
      ],
      lifecycle: {
        onResponse: async ({ result, network }) => {
          const lastAssistantTextMessageText =
            await lastAssistantTextMessageContent(result);

          if (lastAssistantTextMessageText && network) {
            if (lastAssistantTextMessageText.includes("<task_summary>")) {
              network.state.data.summary = lastAssistantTextMessageText;
            }
          }

          return result;
        },
      },
    });

    const network = createNetwork<AgentState>({
      name: "coding-agent-network",
      agents: [codeagent],
      maxIter: 15,
      defaultState: state,
      router: async ({ network }) => {
        const summary = network.state.data.summary;

        if (summary) {
          return;
        }
        return codeagent;
      },
    });

    const result = await network.run(event.data.value, { state });

    const isError = !shouldPersistFragment({
      summary: result.state.data.summary,
      files: result.state.data.files,
      restoredFileCount: restoredFilePaths.length,
      unresolvedFileErrors: result.state.data.unresolvedFileErrors || {},
    });

    if (isError) {
      await step.run("save-result", async () => {
        return await saveGenerationResult({
          projectId: event.data.projectId,
          isError: true,
          prisma,
        });
      });

      await step.run("log-usage-metrics", async () => {
        const usageMetrics = aggregateUsageFromAgentResults(result.state.results);
        logger.info("code-agent", "AI generation token usage", {
          projectId: event.data.projectId,
          userId: event.data.userId ?? null,
          userMessageId: event.data.userMessageId ?? null,
          ...usageMetrics,
        });
        return usageMetrics;
      });

      return {
        url: null,
        title: "Error",
        files: result.state.data.files,
        summary: result.state.data.summary,
      };
    }

    const fragmentTitleGenerator = createAgent({
      name: "fragment-title-generator",
      description: "A fragment title generator",
      system: FRAGMENT_TITLE_PROMPT,
      model: openai({
        model: "gpt-4o-mini",
      }),
    });

    const responseGenerator = createAgent({
      name: "response-generator",
      description: "A response generator",
      system: RESPONSE_PROMPT,
      model: openai({
        model: "gpt-4o-mini",
      }),
    });

    const { sandboxUrl, fragmentTitleResult, responseResult } =
      await runParallelCompletion({
        resolveUrl: () =>
          step.run("get-sandbox-url", async () => {
            const start = performance.now();
            try {
              const url = await resolveSandboxUrl(sandboxId, getSandbox);
              logE2bExecution({
                ...e2bTelemetry,
                sandboxId,
                operation: "get-sandbox-url",
                ok: true,
                durationMs: measureDurationMs(start),
              });
              return url;
            } catch (err) {
              logE2bExecution({
                ...e2bTelemetry,
                sandboxId,
                operation: "get-sandbox-url",
                ok: false,
                durationMs: measureDurationMs(start),
                failureCategory: classifyE2bError(err, "connect"),
              });
              throw err;
            }
          }),
        generateTitle: () =>
          fragmentTitleGenerator
            .run(result.state.data.summary)
            .catch((err) => {
              logger.warn(
                "code-agent",
                "Fragment title generation failed, using fallback",
                {
                  projectId: event.data.projectId,
                  userMessageId: event.data.userMessageId,
                  error: err,
                }
              );
              return null;
            }),
        generateResponse: () =>
          responseGenerator
            .run(result.state.data.summary)
            .catch((err) => {
              logger.warn(
                "code-agent",
                "Response generation failed, using fallback",
                {
                  projectId: event.data.projectId,
                  userMessageId: event.data.userMessageId,
                  error: err,
                }
              );
              return null;
            }),
      });

    const fragmentTitleOutput = fragmentTitleResult?.output ?? [];
    const responseOutput = responseResult?.output ?? [];

    const title = extractAgentOutputText(fragmentTitleOutput, "Fragment");
    const content = extractAgentOutputText(responseOutput, "Response");

    await step.run("save-result", async () => {
      return await saveGenerationResult({
        projectId: event.data.projectId,
        isError: false,
        sandboxUrl,
        title,
        response: content,
        files: result.state.data.files,
        prisma,
      });
    });

    await step.run("log-usage-metrics", async () => {
      const usageMetrics = aggregateUsageFromAgentResults([
        ...result.state.results,
        fragmentTitleResult,
        responseResult,
      ]);
      logger.info("code-agent", "AI generation token usage", {
        projectId: event.data.projectId,
        userId: event.data.userId ?? null,
        userMessageId: event.data.userMessageId ?? null,
        ...usageMetrics,
      });
      return usageMetrics;
    });

    return {
      url: sandboxUrl,
      title,
      files: result.state.data.files,
      summary: result.state.data.summary,
    };
  }
);
