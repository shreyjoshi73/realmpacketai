import type { EvaluationInput, EvaluationResult } from "@realm/domain";

export const MAX_EVALUATION_TIMEOUT_MS = 30_000;

/**
 * Pluggable deterministic sandbox evaluation contract. Implementations execute
 * the buyer's unit tests against the seller's fix in an isolated environment
 * with no database handle.
 */
export interface SandboxEvaluator {
  evaluate(input: EvaluationInput): Promise<EvaluationResult>;
}

export type {
  EvaluationInput,
  EvaluationReason,
  EvaluationResult,
  SandboxConfig,
  SandboxDriverKind,
} from "@realm/domain";
