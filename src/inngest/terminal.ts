import {
  CommandExitError,
  type CommandResult,
  type CommandStartOpts,
  TimeoutError,
} from "@e2b/code-interpreter";
import {
  classifyE2bError,
  type E2bFailureCategory,
  type E2bTelemetryContext,
  logE2bExecution,
  measureDurationMs,
} from "./e2b-observability";

export const MAX_TERMINAL_OUTPUT_CHARS = 8_000;

const TRUNCATION_NOTICE = "...[output truncated, showing tail]...\n";

export interface TerminalCommandResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  truncated?: boolean;
}

export interface TerminalSandbox {
  commands: {
    run: (
      cmd: string,
      opts?: Pick<CommandStartOpts, "onStdout" | "onStderr" | "timeoutMs">
    ) => Promise<CommandResult>;
  };
}

export interface TerminalStepLike {
  run: (
    id: string,
    fn: () => Promise<TerminalCommandResult>
  ) => Promise<TerminalCommandResult>;
}

export interface RunTerminalCommandOptions {
  maxOutputChars?: number;
  timeoutMs?: number;
}

export interface ExecuteTerminalToolParams {
  command: string;
  sandboxId: string;
  getSandbox: (sandboxId: string) => Promise<TerminalSandbox>;
  step?: TerminalStepLike;
  options?: RunTerminalCommandOptions;
  telemetry?: E2bTelemetryContext;
}

function truncateTail(
  text: string,
  maxChars = MAX_TERMINAL_OUTPUT_CHARS
): { value: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { value: text, truncated: false };
  }

  if (maxChars <= TRUNCATION_NOTICE.length) {
    return { value: text.slice(-maxChars), truncated: true };
  }

  const tailLength = maxChars - TRUNCATION_NOTICE.length;
  return {
    value: `${TRUNCATION_NOTICE}${text.slice(-tailLength)}`,
    truncated: true,
  };
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return String(err);
}

async function runTerminalCommandWithOutcome(
  sandbox: TerminalSandbox,
  command: string,
  options?: RunTerminalCommandOptions
): Promise<{ result: TerminalCommandResult; failureCategory?: E2bFailureCategory }> {
  const maxOutputChars = options?.maxOutputChars ?? MAX_TERMINAL_OUTPUT_CHARS;
  const buffers = { stdout: "", stderr: "" };

  try {
    const result = await sandbox.commands.run(command, {
      onStdout: (data: string) => {
        buffers.stdout += data;
      },
      onStderr: (data: string) => {
        buffers.stderr += data;
      },
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });

    const stdout = truncateTail(result.stdout || buffers.stdout, maxOutputChars);
    const stderr = truncateTail(result.stderr || buffers.stderr, maxOutputChars);

    return {
      result: {
        ok: true,
        exitCode: result.exitCode,
        stdout: stdout.value,
        stderr: stderr.value,
        ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}),
      },
    };
  } catch (err) {
    const failureCategory = classifyE2bError(err, "execute");

    if (err instanceof CommandExitError) {
      const stdout = truncateTail(err.stdout || buffers.stdout, maxOutputChars);
      const stderr = truncateTail(err.stderr || buffers.stderr, maxOutputChars);

      return {
        result: {
          ok: false,
          exitCode: err.exitCode,
          stdout: stdout.value,
          stderr: stderr.value,
          error: err.error || err.message || `Command exited with code ${err.exitCode}`,
          ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}),
        },
        failureCategory,
      };
    }

    const stdout = truncateTail(buffers.stdout, maxOutputChars);
    const stderr = truncateTail(buffers.stderr, maxOutputChars);

    if (err instanceof TimeoutError) {
      const detail = formatErrorMessage(err);
      const errorMessage = detail.toLowerCase().includes("timed out") || detail.toLowerCase().includes("timeout")
        ? detail
        : `Command timed out: ${detail}`;

      return {
        result: {
          ok: false,
          exitCode: null,
          stdout: stdout.value,
          stderr: stderr.value,
          error: errorMessage,
          ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}),
        },
        failureCategory,
      };
    }

    return {
      result: {
        ok: false,
        exitCode: null,
        stdout: stdout.value,
        stderr: stderr.value,
        error: formatErrorMessage(err),
        ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}),
      },
      failureCategory,
    };
  }
}

export async function runTerminalCommand(
  sandbox: TerminalSandbox,
  command: string,
  options?: RunTerminalCommandOptions
): Promise<TerminalCommandResult> {
  const { result } = await runTerminalCommandWithOutcome(sandbox, command, options);
  return result;
}

export async function executeTerminalTool({
  command,
  sandboxId,
  getSandbox,
  step,
  options,
  telemetry,
}: ExecuteTerminalToolParams): Promise<TerminalCommandResult> {
  const run = async (): Promise<TerminalCommandResult> => {
    const totalStart = performance.now();
    const connectStart = performance.now();
    let sandbox: TerminalSandbox;
    try {
      sandbox = await getSandbox(sandboxId);
    } catch (err) {
      const connectDurationMs = measureDurationMs(connectStart);
      const totalDurationMs = measureDurationMs(totalStart);
      logE2bExecution({
        ...telemetry,
        sandboxId,
        operation: "terminal",
        ok: false,
        exitCode: null,
        stdoutLength: 0,
        stderrLength: 0,
        connectDurationMs,
        executionDurationMs: 0,
        totalDurationMs,
        failureCategory: classifyE2bError(err, "connect"),
      });
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        error: formatErrorMessage(err),
      };
    }
    const connectDurationMs = measureDurationMs(connectStart);

    const execStart = performance.now();
    const { result, failureCategory } = await runTerminalCommandWithOutcome(
      sandbox,
      command,
      options
    );
    const executionDurationMs = measureDurationMs(execStart);
    const totalDurationMs = measureDurationMs(totalStart);

    logE2bExecution({
      ...telemetry,
      sandboxId,
      operation: "terminal",
      ok: result.ok,
      ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
      ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
      connectDurationMs,
      executionDurationMs,
      totalDurationMs,
      ...(failureCategory ? { failureCategory } : {}),
    });

    return result;
  };

  return step ? await step.run("terminal", run) : await run();
}
