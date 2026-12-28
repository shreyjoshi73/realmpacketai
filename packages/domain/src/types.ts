export const BOUNTY_STATES = [
  "OPEN",
  "CLAIMED",
  "VERIFYING",
  "PAID",
  "REFUNDED",
] as const;

export type BountyState = (typeof BOUNTY_STATES)[number];

export const LEDGER_KINDS = [
  "ESCROW_LOCK",
  "ESCROW_RELEASE",
  "ESCROW_REFUND",
  "DEV_GRANT",
] as const;

export type LedgerKind = (typeof LEDGER_KINDS)[number];

export const AGENT_ROLES = ["BUYER", "SELLER"] as const;

export type AgentRole = (typeof AGENT_ROLES)[number];

export const ESCROW_HOLD_STATUSES = [
  "ACTIVE",
  "RELEASED",
  "REFUNDED",
] as const;

export type EscrowHoldStatus = (typeof ESCROW_HOLD_STATUSES)[number];

export const SUBMISSION_STATUSES = ["PENDING", "PASSED", "FAILED"] as const;

export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];

export const RECEIPT_KINDS = ["PAID", "REFUNDED"] as const;

export type ReceiptKind = (typeof RECEIPT_KINDS)[number];

export const EVALUATION_REASONS = [
  "TIMEOUT",
  "EXIT_NONZERO",
  "EXIT_ZERO",
] as const;

export type EvaluationReason = (typeof EVALUATION_REASONS)[number];

export const SANDBOX_DRIVER_KINDS = ["local", "e2b"] as const;

export type SandboxDriverKind = (typeof SANDBOX_DRIVER_KINDS)[number];

export interface AuthenticatedAgent {
  agentId: string;
  role: AgentRole;
}

export interface PostBountyInput {
  buyerId: string;
  title: string;
  repositoryUrl: string;
  testCommand: string;
  testFiles: string[];
  patch: string;
  reward: number;
  maxAttempts: number;
}

export interface EvaluationInput {
  repositorySnapshot: string;
  testFiles: string[];
  fixPatch: string;
  testCommand: string;
  timeoutMs: number;
}

export interface EvaluationResult {
  exitCode: number;
  output: string;
  durationMs: number;
  timedOut: boolean;
  reason?: EvaluationReason;
}

export interface SandboxConfig {
  driver?: SandboxDriverKind;
  e2bApiKey?: string;
  timeoutMs?: number;
}

export interface BountyStatusView {
  id: string;
  buyerId: string;
  title: string;
  state: BountyState;
  reward: number;
  escrowAmount: number;
  escrowStatus: EscrowHoldStatus | null;
  submissionCount: number;
  maxAttempts: number;
  claimantId: string | null;
  createdAt: Date;
}

export interface AgentProfileView {
  id: string;
  name: string;
  role: AgentRole;
  balance: number;
  spendCap: number;
  escrowedTotal: number;
  reputation: number;
  createdAt: Date;
}

export type SafeAgent = AgentProfileView;

export interface RegisterAgentOptions {
  spendCap?: number;
  apiKey?: string;
}

export interface RegisterAgentResult {
  agent: SafeAgent;
  apiKey: string;
}

export interface ReceiptPayload {
  amount: number;
  bountyId: string;
  buyerId: string;
  kind: ReceiptKind;
  sellerId: string | null;
  sequence: number;
}

export interface VerifyReceiptResult {
  valid: boolean;
  receiptId: string;
  kind: ReceiptKind;
  sequence: number;
  amount: number;
  buyerId: string;
  sellerId: string | null;
}

export interface SandboxEvaluatorLike {
  evaluate(input: EvaluationInput): Promise<EvaluationResult>;
}

export interface SettleOptions {
  timeoutMs?: number;
  reputationIncrement?: number;
}

export interface SettleResult {
  state: Extract<BountyState, "CLAIMED" | "PAID" | "REFUNDED">;
  submission: {
    id: string;
    bountyId: string;
    sellerId: string;
    attempt: number;
    status: SubmissionStatus;
    exitCode: number | null;
    output: string | null;
    timedOut: boolean;
    durationMs: number | null;
    evaluatedAt: Date | null;
  };
  evaluation: EvaluationResult;
  receipt?: {
    id: string;
    bountyId: string;
    kind: string;
    amount: number;
    buyerId: string;
    sellerId: string | null;
    sequence: number;
    payload: string;
    signature: string;
    createdAt: Date;
  };
}

export const DEFAULT_EVALUATION_TIMEOUT_MS = 30_000;
export const DEFAULT_REPUTATION_INCREMENT = 1;
