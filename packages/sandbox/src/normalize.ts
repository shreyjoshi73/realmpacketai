import type { EvaluationResult } from "@realm/domain";
import { MAX_EVALUATION_TIMEOUT_MS } from "./types.js";

export interface RawEvaluationOutcome {
  exitCode: number | null;
  output: string;
  durationMs: number;
  timedOut: boolean;
}

/**
 * Clamps and validates evaluation timeout against the hard 30-second cap.
 */
export function resolveTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) {
    return MAX_EVALUATION_TIMEOUT_MS;
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("timeoutMs must be a positive finite number");
  }
  return Math.min(Math.floor(timeoutMs), MAX_EVALUATION_TIMEOUT_MS);
}

/**
 * Normalizes raw execution results into the unified EvaluationResult contract
 * so settlement logic behaves identically across local and E2B evaluators.
 */
export function normalizeEvaluationResult(
  raw: RawEvaluationOutcome,
): EvaluationResult {
  const durationMs = Math.max(0, Math.round(raw.durationMs));
  const output = raw.output;

  if (raw.timedOut) {
    const exitCode =
      raw.exitCode === null || raw.exitCode === 0 ? 124 : raw.exitCode;
    return {
      exitCode,
      output,
      durationMs,
      timedOut: true,
      reason: "TIMEOUT",
    };
  }

  if (raw.exitCode === 0) {
    return {
      exitCode: 0,
      output,
      durationMs,
      timedOut: false,
      reason: "EXIT_ZERO",
    };
  }

  return {
    exitCode: raw.exitCode ?? 1,
    output,
    durationMs,
    timedOut: false,
    reason: "EXIT_NONZERO",
  };
}
