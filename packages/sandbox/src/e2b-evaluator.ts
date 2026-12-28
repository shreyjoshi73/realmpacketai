import path from "node:path";
import { normalizeEvaluationResult, resolveTimeoutMs } from "./normalize.js";
import {
  MAX_EVALUATION_TIMEOUT_MS,
  type EvaluationInput,
  type EvaluationResult,
  type SandboxEvaluator,
} from "./types.js";
import { materializeFiles } from "./workspace.js";

const E2B_WORKSPACE_DIR = "/workspace";
const MIN_SANDBOX_LIFETIME_MS = 60_000;
const SANDBOX_LIFETIME_HEADROOM_MS = 30_000;

export interface E2BSandboxCreateOptions {
  apiKey: string;
  timeoutMs: number;
  allowInternetAccess: false;
}

export interface E2BCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface E2BSandboxInstance {
  files: {
    write(remotePath: string, content: string): Promise<unknown>;
  };
  commands: {
    run(
      command: string,
      options: { cwd: string; timeoutMs: number },
    ): Promise<E2BCommandResult>;
  };
  kill(): Promise<void>;
}

export interface E2BClientAdapter {
  createSandbox(options: E2BSandboxCreateOptions): Promise<E2BSandboxInstance>;
}

export interface E2BEvaluatorOptions {
  apiKey: string;
  timeoutMs?: number;
  client?: E2BClientAdapter;
}

function isCommandExitError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const obj = err as { name?: unknown };
  return obj.name === "CommandExitError";
}

function isTimeoutError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const obj = err as { name?: unknown; message?: unknown; code?: unknown };
  const name = typeof obj.name === "string" ? obj.name : "";
  const message = typeof obj.message === "string" ? obj.message : "";
  const code = typeof obj.code === "string" ? obj.code : "";
  return (
    /^(TimeoutError|SandboxNotRunningError|AbortError)$/i.test(name) ||
    /timeout|timed.?out|deadline.?exceeded|abort/i.test(name) ||
    /timeout|timed.?out|deadline.?exceeded|end of life|sandbox.*(was killed|not running)|aborted/i.test(
      message,
    ) ||
    /deadline.?exceeded|abort_err/i.test(code)
  );
}

function extractCommandErrorDetails(err: unknown): {
  exitCode: number | null;
  output: string;
} {
  if (typeof err !== "object" || err === null) {
    return { exitCode: null, output: String(err) };
  }
  const obj = err as {
    result?: { exitCode?: unknown; stdout?: unknown; stderr?: unknown };
    exitCode?: unknown;
    stdout?: unknown;
    stderr?: unknown;
    message?: unknown;
    error?: unknown;
  };
  const src = obj.result ?? obj;
  const stdout = typeof src.stdout === "string" ? src.stdout : "";
  const stderr = typeof src.stderr === "string" ? src.stderr : "";
  const combined = combineOutput(stdout, stderr);
  const exitCode =
    typeof src.exitCode === "number" ? src.exitCode : null;

  if (combined.length > 0) {
    return { exitCode, output: combined };
  }
  const message =
    typeof obj.message === "string" && obj.message.length > 0
      ? obj.message
      : typeof obj.error === "string" && obj.error.length > 0
        ? obj.error
        : String(err);
  return { exitCode, output: message };
}

function combineOutput(stdout: string, stderr: string): string {
  if (stdout.length > 0 && stderr.length > 0) {
    return `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`;
  }
  return stdout.length > 0 ? stdout : stderr;
}

/**
 * Dynamically loads the official `e2b` SDK only when executing against a real
 * E2B microVM without an injected client adapter.
 */
function createDefaultE2BClient(): E2BClientAdapter {
  return {
    async createSandbox(
      options: E2BSandboxCreateOptions,
    ): Promise<E2BSandboxInstance> {
      const moduleName = "e2b";
      const e2bModule = (await import(moduleName)) as {
        Sandbox?: {
          create: (opts: {
            apiKey: string;
            timeoutMs: number;
            allowInternetAccess: boolean;
          }) => Promise<E2BSandboxInstance>;
        };
      };

      if (!e2bModule.Sandbox || typeof e2bModule.Sandbox.create !== "function") {
        throw new Error(
          "The 'e2b' package is required to run E2BEvaluator against live E2B microVMs",
        );
      }

      return e2bModule.Sandbox.create({
        apiKey: options.apiKey,
        timeoutMs: options.timeoutMs,
        allowInternetAccess: options.allowInternetAccess,
      });
    },
  };
}

/**
 * SandboxEvaluator implementation executing each evaluation inside a fresh E2B
 * microVM with outbound network disabled (allowInternetAccess: false) and a
 * hard 30-second timeout cap.
 */
export class E2BEvaluator implements SandboxEvaluator {
  private readonly apiKey: string;
  private readonly defaultTimeoutMs: number;
  private readonly client: E2BClientAdapter;

  constructor(options: E2BEvaluatorOptions) {
    if (typeof options.apiKey !== "string" || options.apiKey.trim().length === 0) {
      throw new Error("E2BEvaluator requires a non-empty apiKey");
    }
    this.apiKey = options.apiKey;
    this.defaultTimeoutMs = Math.min(
      resolveTimeoutMs(options.timeoutMs),
      MAX_EVALUATION_TIMEOUT_MS,
    );
    this.client = options.client ?? createDefaultE2BClient();
  }

  async evaluate(input: EvaluationInput): Promise<EvaluationResult> {
    const startedAt = Date.now();
    const timeoutMs = Math.min(
      resolveTimeoutMs(
        input.timeoutMs > 0 ? input.timeoutMs : this.defaultTimeoutMs,
      ),
      MAX_EVALUATION_TIMEOUT_MS,
    );

    if (typeof input.testCommand !== "string" || input.testCommand.trim().length === 0) {
      return normalizeEvaluationResult({
        exitCode: 1,
        output: "testCommand must be a non-empty string",
        durationMs: Date.now() - startedAt,
        timedOut: false,
      });
    }

    const files = materializeFiles(input);
    const sandboxTimeoutMs = Math.max(
      MIN_SANDBOX_LIFETIME_MS,
      timeoutMs + SANDBOX_LIFETIME_HEADROOM_MS,
    );
    const sandbox = await this.client.createSandbox({
      apiKey: this.apiKey,
      timeoutMs: sandboxTimeoutMs,
      allowInternetAccess: false,
    });

    try {
      for (const [relativePosix, content] of files.entries()) {
        const remotePath = path.posix.join(E2B_WORKSPACE_DIR, relativePosix);
        await sandbox.files.write(remotePath, content);
      }

      const commandResult = await this.runWithTimeout(
        sandbox,
        input.testCommand,
        timeoutMs,
      );

      return normalizeEvaluationResult({
        exitCode: commandResult.exitCode,
        output: combineOutput(commandResult.stdout, commandResult.stderr),
        durationMs: Date.now() - startedAt,
        timedOut: false,
      });
    } catch (err) {
      const details = extractCommandErrorDetails(err);
      if (isCommandExitError(err) && details.exitCode !== null) {
        return normalizeEvaluationResult({
          exitCode: details.exitCode,
          output: details.output,
          durationMs: Date.now() - startedAt,
          timedOut: false,
        });
      }
      if (isTimeoutError(err)) {
        return normalizeEvaluationResult({
          exitCode: details.exitCode ?? 124,
          output: details.output,
          durationMs: Date.now() - startedAt,
          timedOut: true,
        });
      }
      if (details.exitCode !== null) {
        return normalizeEvaluationResult({
          exitCode: details.exitCode,
          output: details.output,
          durationMs: Date.now() - startedAt,
          timedOut: false,
        });
      }
      throw err;
    } finally {
      try {
        await sandbox.kill();
      } catch {
        // Best-effort microVM teardown; never mask evaluation result.
      }
    }
  }

  private async runWithTimeout(
    sandbox: E2BSandboxInstance,
    command: string,
    timeoutMs: number,
  ): Promise<E2BCommandResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const runPromise = sandbox.commands.run(command, {
        cwd: E2B_WORKSPACE_DIR,
        timeoutMs,
      });
      // Prevent unhandled rejection if the timer wins the race and sandbox.kill()
      // subsequently terminates the in-flight command stream.
      runPromise.catch(() => {});

      return await Promise.race([
        runPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            const timeoutErr = new Error(
              `E2B evaluation timed out after ${timeoutMs}ms`,
            );
            timeoutErr.name = "TimeoutError";
            reject(timeoutErr);
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}
