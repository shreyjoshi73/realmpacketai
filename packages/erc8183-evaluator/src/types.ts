import type { KeyObject } from "node:crypto";
import type { Address, Chain, Hex, PublicClient, WalletClient } from "viem";
import type { EvaluationResult, SandboxEvaluator } from "@realm/sandbox";

/**
 * ERC-8183 job lifecycle states matching the on-chain `JobStatus` enum.
 */
export enum JobStatus {
  Open = 0,
  Funded = 1,
  Submitted = 2,
  Completed = 3,
  Rejected = 4,
  Expired = 5,
}

export const JOB_STATUS_NAMES: Record<JobStatus, string> = {
  [JobStatus.Open]: "Open",
  [JobStatus.Funded]: "Funded",
  [JobStatus.Submitted]: "Submitted",
  [JobStatus.Completed]: "Completed",
  [JobStatus.Rejected]: "Rejected",
  [JobStatus.Expired]: "Expired",
};

export interface ERC8183Job {
  id: bigint;
  client: Address;
  provider: Address;
  evaluator: Address;
  description: string;
  budget: bigint;
  expiredAt: bigint;
  status: JobStatus;
  hook: Address;
  deliverable: Hex;
  reason: Hex;
}

export type AttestationOutcome = "COMPLETE" | "REJECT";

export interface AttestationPayload {
  chainId: number;
  contractAddress: Address;
  deliverableHash: Hex;
  durationMs: number;
  evaluatedAt: string;
  exitCode: number;
  jobId: string;
  outcome: AttestationOutcome;
  stderrHash: Hex;
  stdoutHash: Hex;
  timedOut: boolean;
}

export interface AttestationBundle {
  payload: AttestationPayload;
  canonicalPayload: string;
  signature: string;
  publicKeyPem: string;
  canonicalBundle: string;
  reasonHash: Hex;
}

export interface BuildAttestationInput {
  chainId: number;
  contractAddress: Address;
  jobId: bigint | string;
  deliverableHash: Hex;
  outcome: AttestationOutcome;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  evaluatedAt?: string;
  /**
   * Optional Ed25519 private key override (PEM/base64 DER string or KeyObject).
   * When omitted, falls back to `@realm/domain` signing helpers reading
   * `RECEIPT_SIGNING_PRIVATE_KEY`.
   */
  signingPrivateKey?: string | KeyObject;
}

export interface JobEvidence {
  repositorySnapshot: string;
  testFiles: string[];
  fixPatch: string;
  testCommand: string;
  timeoutMs?: number;
}

export interface EvaluationDecision {
  jobId: bigint;
  outcome: AttestationOutcome;
  reasonHash: Hex;
  txHash: Hex;
  attestation: AttestationBundle;
  sandboxResult?: EvaluationResult;
  hashMismatch: boolean;
}

export interface JobSubmittedEventInfo {
  jobId: bigint;
  provider: Address;
  deliverable: Hex;
  blockNumber: bigint;
  transactionHash: Hex;
}

export interface ERC8183EvaluatorConfig {
  publicClient: PublicClient;
  walletClient: WalletClient;
  contractAddress: Address;
  chain?: Chain;
  /**
   * Defaults to `createEvaluator()` from `@realm/sandbox` (uses E2B when
   * `E2B_API_KEY` is configured, otherwise `LocalRunnerEvaluator`).
   */
  sandboxEvaluator?: SandboxEvaluator;
  /**
   * When true, permits evaluating jobs where `job.client === job.evaluator`.
   * Defaults to `false` to prevent self-grading.
   */
  allowSelfEvaluation?: boolean;
  /**
   * Optional Ed25519 private key override for attestation signing.
   * Falls back to `RECEIPT_SIGNING_PRIVATE_KEY` via `@realm/domain`.
   */
  signingPrivateKey?: string | KeyObject;
  /**
   * Default timeout (ms) forwarded to the sandbox evaluator when
   * `evidence.timeoutMs` is not specified.
   */
  defaultTimeoutMs?: number;
}

export interface WatchSubmittedJobsOptions {
  /**
   * Resolves off-chain evidence (repository snapshot, tests, and patch) for a
   * submitted job. Returning `null` skips evaluation for this poll cycle.
   */
  resolveEvidence: (
    event: JobSubmittedEventInfo,
    job: ERC8183Job,
  ) => Promise<JobEvidence | null> | JobEvidence | null;
  onDecision?: (decision: EvaluationDecision) => Promise<void> | void;
  onError?: (error: unknown, event?: JobSubmittedEventInfo) => void;
  pollIntervalMs?: number;
  fromBlock?: bigint;
  /**
   * When true, ignores self-evaluation errors / skips jobs not assigned to
   * this evaluator. Defaults to skipping non-matching jobs.
   */
  includeExisting?: boolean;
}

export interface WatchHandle {
  stop(): void;
  pollOnce(): Promise<EvaluationDecision[]>;
}
