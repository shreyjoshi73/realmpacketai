import type { FailureFeedback, LlmClient } from "./llm.js";
import {
  McpToolError,
  type AgentProfileResponse,
  type McpWorkerClient,
  type OpenBounty,
  type VerifyReceiptResponse,
} from "./mcp-client.js";
import {
  parseAndGuardFixPatch,
  parseSourceSnapshot,
  parseTestFiles,
  PatchValidationError,
} from "./patch.js";
import { matchSpecialist, type SpecialistBot, type SpecialistId } from "./router.js";

export type WorkerLogger = (line: string) => void;

export const DEFAULT_POLL_MS = 4_000;

export interface BountyProcessingResult {
  bountyId: string;
  specialistId: SpecialistId;
  outcome: "PAID" | "REFUNDED" | "CLAIMED" | "SKIPPED" | "ERROR";
  attempts: number;
  receiptId?: string;
  receiptValid?: boolean;
  newBalance?: number;
  reputation?: number;
  error?: string;
}

export interface WorkerPassSummary {
  polled: number;
  matched: number;
  results: BountyProcessingResult[];
}

export interface WorkerDeps {
  mcp: Pick<
    McpWorkerClient,
    | "listOpenBounties"
    | "claimBounty"
    | "submitFix"
    | "getBountyStatus"
    | "getAgentProfile"
    | "verifyReceipt"
  >;
  specialists: readonly SpecialistBot[];
  llm: LlmClient;
  logger?: WorkerLogger;
}

function formatLogFields(fields: Record<string, string | number | boolean | undefined>): string {
  const parts: string[] = ["[seller-worker]"];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      continue;
    }
    const serialized =
      typeof value === "string" && /\s/.test(value)
        ? JSON.stringify(value)
        : String(value);
    parts.push(`${key}=${serialized}`);
  }
  return parts.join(" ");
}

function defaultLogger(line: string): void {
  process.stdout.write(`${line}\n`);
}

function isRetryableClaimError(err: unknown): boolean {
  return (
    err instanceof McpToolError &&
    (err.code === "INVALID_BOUNTY_STATE" || err.code === "BOUNTY_ALREADY_CLAIMED")
  );
}

/**
 * Claims a matched bounty and drives the LLM generate -> patch tamper guard ->
 * submit_fix -> stderr feedback retry loop until PAID, REFUNDED, or exhausted.
 */
export async function processBounty(
  deps: WorkerDeps,
  specialist: SpecialistBot,
  bounty: OpenBounty,
  options?: { fallback?: boolean },
): Promise<BountyProcessingResult> {
  const log = deps.logger ?? defaultLogger;

  // 1. Claim the open bounty atomically via MCP.
  try {
    const claimed = await deps.mcp.claimBounty(specialist.apiKey, bounty.id);
    log(
      formatLogFields({
        event: "claimed",
        bountyId: bounty.id,
        bot: specialist.id,
        fallback: options?.fallback ? true : undefined,
        state: claimed.state,
        reward: bounty.reward,
        maxAttempts: bounty.maxAttempts,
      }),
    );
  } catch (err) {
    if (isRetryableClaimError(err)) {
      log(
        formatLogFields({
          event: "skip",
          bountyId: bounty.id,
          bot: specialist.id,
          reason: err instanceof McpToolError ? err.code : "ALREADY_CLAIMED",
        }),
      );
      return {
        bountyId: bounty.id,
        specialistId: specialist.id,
        outcome: "SKIPPED",
        attempts: 0,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    log(
      formatLogFields({
        event: "claim_error",
        bountyId: bounty.id,
        bot: specialist.id,
        error: message,
      }),
    );
    return {
      bountyId: bounty.id,
      specialistId: specialist.id,
      outcome: "ERROR",
      attempts: 0,
      error: message,
    };
  }

  const sourceFiles = parseSourceSnapshot(bounty.patch);
  const { files: testFiles, forbiddenPaths } = parseTestFiles(bounty.testFiles);
  const forbiddenList = [...forbiddenPaths].sort();

  let previousFailure: FailureFeedback | undefined;
  let attemptsRun = 0;

  for (let attempt = 1; attempt <= bounty.maxAttempts; attempt += 1) {
    let guardedPatch: Record<string, string>;
    try {
      const rawResponse = await deps.llm.generateFix({
        bountyId: bounty.id,
        bountyTitle: bounty.title,
        repositoryUrl: bounty.repositoryUrl,
        testCommand: bounty.testCommand,
        sourceFiles,
        testFiles,
        forbiddenTestPaths: forbiddenList,
        attempt,
        maxAttempts: bounty.maxAttempts,
        ...(previousFailure !== undefined ? { previousFailure } : {}),
      });

      guardedPatch = parseAndGuardFixPatch(rawResponse, forbiddenPaths);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof PatchValidationError ? err.code : "LLM_ERROR";
      log(
        formatLogFields({
          event: "patch_rejected",
          bountyId: bounty.id,
          bot: specialist.id,
          attempt,
          code,
          error: message,
        }),
      );
      previousFailure = {
        exitCode: 1,
        timedOut: false,
        reason: code,
        output: `Previous response rejected before submission: ${message}`,
      };
      if (attempt >= bounty.maxAttempts) {
        return {
          bountyId: bounty.id,
          specialistId: specialist.id,
          outcome: "ERROR",
          attempts: attemptsRun,
          error: message,
        };
      }
      continue;
    }

    const fixPatch = JSON.stringify(guardedPatch);
    attemptsRun += 1;

    const submitted = await deps.mcp.submitFix(
      specialist.apiKey,
      bounty.id,
      fixPatch,
      true,
    );

    const outcomeReason = submitted.evaluation?.reason ?? submitted.state;

    if (submitted.state === "PAID" || submitted.state === "REFUNDED") {
      let receiptCheck: VerifyReceiptResponse | undefined;
      if (submitted.receipt?.id) {
        receiptCheck = await deps.mcp.verifyReceipt(
          specialist.apiKey,
          submitted.receipt.id,
        );
      }
      const profile: AgentProfileResponse = await deps.mcp.getAgentProfile(
        specialist.apiKey,
      );

      log(
        formatLogFields({
          event: "settled",
          bountyId: bounty.id,
          bot: specialist.id,
          attempt: submitted.attempt,
          outcome: submitted.state,
          exitCode: submitted.evaluation?.exitCode,
          durationMs: submitted.evaluation?.durationMs,
          receiptId: submitted.receipt?.id,
          receiptValid: receiptCheck?.valid,
          newBalance: profile.balance,
          reputation: profile.reputation,
        }),
      );

      return {
        bountyId: bounty.id,
        specialistId: specialist.id,
        outcome: submitted.state,
        attempts: submitted.attempt,
        ...(submitted.receipt?.id !== undefined
          ? { receiptId: submitted.receipt.id }
          : {}),
        ...(receiptCheck !== undefined
          ? { receiptValid: receiptCheck.valid }
          : {}),
        newBalance: profile.balance,
        reputation: profile.reputation,
      };
    }

    if (submitted.state === "CLAIMED") {
      const output = submitted.evaluation?.output ?? "";
      previousFailure = {
        exitCode: submitted.evaluation?.exitCode ?? 1,
        timedOut: submitted.evaluation?.timedOut ?? false,
        reason: outcomeReason,
        output,
      };
      log(
        formatLogFields({
          event: "attempt_failed",
          bountyId: bounty.id,
          bot: specialist.id,
          attempt: submitted.attempt,
          outcome: outcomeReason,
          exitCode: submitted.evaluation?.exitCode,
          timedOut: submitted.evaluation?.timedOut,
          retrying: attempt < bounty.maxAttempts,
        }),
      );
      continue;
    }

    // Unexpected state — check current status via MCP and stop looping.
    const status = await deps.mcp.getBountyStatus(specialist.apiKey, bounty.id);
    log(
      formatLogFields({
        event: "unexpected_state",
        bountyId: bounty.id,
        bot: specialist.id,
        attempt: submitted.attempt,
        state: status.state,
      }),
    );
    return {
      bountyId: bounty.id,
      specialistId: specialist.id,
      outcome:
        status.state === "PAID" || status.state === "REFUNDED"
          ? status.state
          : "CLAIMED",
      attempts: submitted.attempt,
    };
  }

  return {
    bountyId: bounty.id,
    specialistId: specialist.id,
    outcome: "CLAIMED",
    attempts: attemptsRun,
  };
}

/**
 * Executes a single poll pass over open bounties via MCP.
 */
export async function runWorkerOnce(deps: WorkerDeps): Promise<WorkerPassSummary> {
  const log = deps.logger ?? defaultLogger;
  const pollBot = deps.specialists[0];
  if (!pollBot) {
    throw new Error("At least one specialist seller API key must be configured");
  }

  const openBounties = await deps.mcp.listOpenBounties(pollBot.apiKey);
  const results: BountyProcessingResult[] = [];
  let matched = 0;

  for (const bounty of openBounties) {
    const route = matchSpecialist(bounty.testCommand, deps.specialists);
    if (!route) {
      log(
        formatLogFields({
          event: "unmatched",
          bountyId: bounty.id,
          testCommand: bounty.testCommand,
        }),
      );
      continue;
    }
    matched += 1;
    const result = await processBounty(deps, route.specialist, bounty, {
      fallback: route.fallback,
    });
    results.push(result);
  }

  return {
    polled: openBounties.length,
    matched,
    results,
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RunWorkerLoopOptions {
  pollMs?: number;
  once?: boolean;
  signal?: AbortSignal;
}

/**
 * Continuously polls list_open_bounties until aborted, or exits after a single
 * pass when `once` is true.
 */
export async function runWorkerLoop(
  deps: WorkerDeps,
  options: RunWorkerLoopOptions = {},
): Promise<WorkerPassSummary> {
  const log = deps.logger ?? defaultLogger;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const once = options.once ?? false;

  log(
    formatLogFields({
      event: "start",
      bots: deps.specialists.map((s) => s.id).join(","),
      llm: deps.llm.provider,
      pollMs,
      once,
    }),
  );

  let lastSummary: WorkerPassSummary = { polled: 0, matched: 0, results: [] };

  do {
    try {
      lastSummary = await runWorkerOnce(deps);
      if (once || lastSummary.polled === 0) {
        log(
          formatLogFields({
            event: "poll",
            polled: lastSummary.polled,
            matched: lastSummary.matched,
            processed: lastSummary.results.length,
          }),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(
        formatLogFields({
          event: "poll_error",
          error: message,
        }),
      );
      if (once) {
        throw err;
      }
    }

    if (once || options.signal?.aborted) {
      break;
    }

    await sleep(pollMs, options.signal);
  } while (!options.signal?.aborted);

  return lastSummary;
}
