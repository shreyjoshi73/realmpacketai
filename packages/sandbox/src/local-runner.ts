import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalizeEvaluationResult, resolveTimeoutMs } from "./normalize.js";
import type {
  EvaluationInput,
  EvaluationResult,
  SandboxEvaluator,
} from "./types.js";
import { materializeFiles } from "./workspace.js";

const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576; // 1 MiB
const TASKKILL_TIMEOUT_MS = 1_500;
const KILL_GRACE_MS = 2_000;

const ALLOWED_ENV_KEYS = [
  "PATH",
  "Path",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "NODE_PATH",
] as const;

/**
 * Determines whether a command requires a shell interpreter or can be spawned
 * directly (avoiding an unnecessary cmd.exe/sh wrapper so child.kill() always
 * reaches the target executable even in restricted sandboxes).
 */
function parseDirectCommand(
  command: string,
): { file: string; args: string[] } | null {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return null;
  }
  // Any shell operator, quoting, redirection, glob, or variable expansion goes through a shell.
  if (/[&|;<>"'`$%^*?(){}[\]~]/.test(trimmed)) {
    return null;
  }
  const parts = trimmed.split(/\s+/);
  const file = parts[0];
  if (!file) {
    return null;
  }
  return { file, args: parts.slice(1) };
}

function buildScrubbedEnv(workspaceDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    CI: "1",
    TEMP: workspaceDir,
    TMP: workspaceDir,
  };
  for (const key of ALLOWED_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined && env[key] === undefined) {
      env[key] = value;
    }
  }
  return env;
}

function terminateProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) {
    return Promise.resolve();
  }

  if (process.platform === "win32") {
    return new Promise((resolve) => {
      let done = false;
      const finishKill = (): void => {
        if (done) {
          return;
        }
        done = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
        resolve();
      };

      const killProc = execFile(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS },
        () => {
          finishKill();
        },
      );
      killProc.on("error", () => {
        finishKill();
      });
    });
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
  }
  return Promise.resolve();
}

function writeWorkspaceFiles(
  workspaceDir: string,
  files: Map<string, string>,
): void {
  const rootWithSep = workspaceDir.endsWith(path.sep)
    ? workspaceDir
    : `${workspaceDir}${path.sep}`;

  for (const [relativePosix, content] of files.entries()) {
    const targetPath = path.resolve(workspaceDir, relativePosix);
    if (!targetPath.startsWith(rootWithSep)) {
      throw new Error(`Path escapes sandbox workspace: ${relativePosix}`);
    }
    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, "utf8");
  }
}

export interface LocalRunnerOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
}

/**
 * Offline SandboxEvaluator implementation that runs the buyer's test command
 * against the patched repository snapshot in an isolated temp directory with
 * scrubbed environment variables and reliable process-tree termination on
 * Windows and POSIX.
 */
export class LocalRunnerEvaluator implements SandboxEvaluator {
  private readonly defaultTimeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(options?: LocalRunnerOptions) {
    this.defaultTimeoutMs = resolveTimeoutMs(options?.timeoutMs);
    this.maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  }

  async evaluate(input: EvaluationInput): Promise<EvaluationResult> {
    const startedAt = Date.now();
    const timeoutMs = resolveTimeoutMs(
      input.timeoutMs > 0 ? input.timeoutMs : this.defaultTimeoutMs,
    );

    if (typeof input.testCommand !== "string" || input.testCommand.trim().length === 0) {
      return normalizeEvaluationResult({
        exitCode: 1,
        output: "testCommand must be a non-empty string",
        durationMs: Date.now() - startedAt,
        timedOut: false,
      });
    }

    const workspaceDir = mkdtempSync(path.join(tmpdir(), "realm-sandbox-"));

    try {
      const files = materializeFiles(input);
      writeWorkspaceFiles(workspaceDir, files);

      return await this.runCommand(workspaceDir, input.testCommand, timeoutMs, startedAt);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return normalizeEvaluationResult({
        exitCode: 1,
        output: `Sandbox preparation error: ${message}`,
        durationMs: Date.now() - startedAt,
        timedOut: false,
      });
    } finally {
      try {
        rmSync(workspaceDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      } catch {
        // Best-effort cleanup; never mask the evaluation result.
      }
    }
  }

  private runCommand(
    workspaceDir: string,
    testCommand: string,
    timeoutMs: number,
    startedAt: number,
  ): Promise<EvaluationResult> {
    return new Promise((resolve) => {
      const outputChunks: Buffer[] = [];
      let capturedBytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let forceResolveTimer: NodeJS.Timeout | undefined;

      const appendChunk = (chunk: Buffer): void => {
        if (truncated) {
          return;
        }
        const remaining = this.maxOutputBytes - capturedBytes;
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        if (chunk.length > remaining) {
          outputChunks.push(chunk.subarray(0, remaining));
          capturedBytes += remaining;
          truncated = true;
          return;
        }
        outputChunks.push(chunk);
        capturedBytes += chunk.length;
      };

      const getOutput = (): string => {
        const text = Buffer.concat(outputChunks).toString("utf8");
        return truncated ? `${text}\n...[output truncated]` : text;
      };

      const finish = (exitCode: number | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
        }
        if (forceResolveTimer !== undefined) {
          clearTimeout(forceResolveTimer);
        }
        resolve(
          normalizeEvaluationResult({
            exitCode,
            output: getOutput(),
            durationMs: Date.now() - startedAt,
            timedOut,
          }),
        );
      };

      const direct = parseDirectCommand(testCommand);
      const spawnOptions = {
        cwd: workspaceDir,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
        env: buildScrubbedEnv(workspaceDir),
      };
      const child =
        direct !== null
          ? spawn(direct.file, direct.args, { ...spawnOptions, shell: false })
          : spawn(testCommand, { ...spawnOptions, shell: true });

      child.stdout?.on("data", (chunk: Buffer | string) => {
        appendChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        appendChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      child.on("error", (err) => {
        appendChunk(Buffer.from(`\nProcess error: ${err.message}`));
        finish(1);
      });

      child.on("close", (code) => {
        finish(code);
      });

      timeoutTimer = setTimeout(() => {
        if (settled) {
          return;
        }
        timedOut = true;
        // Schedule force-resolve immediately so evaluate() can never hang even
        // if taskkill itself stalls or a grandchild holds stdio open.
        forceResolveTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(124);
        }, KILL_GRACE_MS);

        void terminateProcessTree(child).finally(() => {
          if (settled) {
            return;
          }
          // Close pipes if they are still held open after termination attempt.
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(124);
        });
      }, timeoutMs);
    });
  }
}
