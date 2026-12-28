import type { Bounty, PrismaClient, Submission } from "@prisma/client";
import { SAFE_AGENT_SELECT, toSafeAgent } from "./auth.js";
import {
  AgentNotFoundError,
  BountyAlreadyClaimedError,
  BountyNotFoundError,
  InsufficientBalanceOrCapError,
  InvalidBountyStateError,
  MaxAttemptsExceededError,
  NotBountyClaimantError,
  NotBountyOwnerError,
  ValidationError,
} from "./errors.js";
import {
  nextLedgerSequence,
  refundEscrow,
  releaseEscrow,
} from "./receipts.js";
import {
  BOUNTY_STATES,
  DEFAULT_EVALUATION_TIMEOUT_MS,
  DEFAULT_REPUTATION_INCREMENT,
  ESCROW_HOLD_STATUSES,
  type AgentProfileView,
  type BountyState,
  type BountyStatusView,
  type EscrowHoldStatus,
  type EvaluationInput,
  type EvaluationResult,
  type PostBountyInput,
  type SafeAgent,
  type SandboxEvaluatorLike,
  type SettleOptions,
  type SettleResult,
  type SubmissionStatus,
} from "./types.js";

function assertPositiveInt(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    throw new ValidationError(`${field} must be a positive integer`, {
      details: { field },
    });
  }
  return value;
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`${field} must be a non-empty string`, {
      details: { field },
    });
  }
  return value.trim();
}

function toBountyState(state: string): BountyState {
  if ((BOUNTY_STATES as readonly string[]).includes(state)) {
    return state as BountyState;
  }
  throw new InvalidBountyStateError(`Unknown bounty state: ${state}`);
}

function toEscrowHoldStatus(status: string): EscrowHoldStatus {
  if ((ESCROW_HOLD_STATUSES as readonly string[]).includes(status)) {
    return status as EscrowHoldStatus;
  }
  throw new InvalidBountyStateError(`Unknown escrow hold status: ${status}`);
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "P2002"
  );
}

interface SnapshotEnvelope {
  patch: string;
  testFiles: string[];
}

function serializeRepositorySnapshot(snapshot: SnapshotEnvelope): string {
  return JSON.stringify({
    patch: snapshot.patch,
    testFiles: snapshot.testFiles,
  });
}

function parseRepositorySnapshot(raw: string): SnapshotEnvelope {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "patch" in parsed &&
      typeof (parsed as { patch?: unknown }).patch === "string" &&
      "testFiles" in parsed &&
      Array.isArray((parsed as { testFiles?: unknown }).testFiles) &&
      (parsed as { testFiles: unknown[] }).testFiles.every(
        (item) => typeof item === "string",
      )
    ) {
      return {
        patch: (parsed as { patch: string }).patch,
        testFiles: (parsed as { testFiles: string[] }).testFiles,
      };
    }
  } catch {
    // Fall through to treat raw snapshot text directly.
  }
  return { patch: raw, testFiles: [] };
}

/**
 * Atomically verifies buyer balance and spend-cap headroom, deducts reward,
 * increments escrowedTotal, creates the OPEN bounty and ACTIVE escrow hold,
 * and appends an ESCROW_LOCK ledger entry in one interactive transaction.
 */
export async function postBounty(
  prisma: PrismaClient,
  input: PostBountyInput,
): Promise<Bounty> {
  const buyerId = assertNonEmptyString(input.buyerId, "buyerId");
  const title = assertNonEmptyString(input.title, "title");
  const repositoryUrl = assertNonEmptyString(input.repositoryUrl, "repositoryUrl");
  const testCommand = assertNonEmptyString(input.testCommand, "testCommand");
  const reward = assertPositiveInt(input.reward, "reward");
  const maxAttempts = assertPositiveInt(input.maxAttempts, "maxAttempts");

  if (
    !Array.isArray(input.testFiles) ||
    !input.testFiles.every((file) => typeof file === "string")
  ) {
    throw new ValidationError("testFiles must be an array of strings", {
      details: { field: "testFiles" },
    });
  }
  if (typeof input.patch !== "string") {
    throw new ValidationError("patch must be a string", {
      details: { field: "patch" },
    });
  }

  const repositorySnapshot = serializeRepositorySnapshot({
    patch: input.patch,
    testFiles: input.testFiles,
  });

  return prisma.$transaction(async (tx) => {
    // Guarded conditional UPDATE works identically on SQLite and PostgreSQL.
    const updatedRows = await tx.$executeRaw`
      UPDATE "Agent"
      SET "balance" = "balance" - ${reward},
          "escrowedTotal" = "escrowedTotal" + ${reward}
      WHERE "id" = ${buyerId}
        AND "balance" >= ${reward}
        AND ("spendCap" - "escrowedTotal") >= ${reward}
    `;

    if (updatedRows !== 1) {
      const buyer = await tx.agent.findUnique({
        where: { id: buyerId },
        select: { id: true, balance: true, spendCap: true, escrowedTotal: true },
      });
      if (!buyer) {
        throw new AgentNotFoundError(buyerId);
      }
      throw new InsufficientBalanceOrCapError(
        `Buyer ${buyerId} cannot fund reward ${reward} (balance: ${buyer.balance}, spend-cap headroom: ${buyer.spendCap - buyer.escrowedTotal})`,
        {
          details: {
            buyerId,
            reward,
            balance: buyer.balance,
            spendCapHeadroom: buyer.spendCap - buyer.escrowedTotal,
          },
        },
      );
    }

    const bounty = await tx.bounty.create({
      data: {
        buyerId,
        title,
        repositoryUrl,
        testCommand,
        reward,
        maxAttempts,
        state: "OPEN",
        repositorySnapshot,
      },
    });

    await tx.escrowHold.create({
      data: {
        bountyId: bounty.id,
        amount: reward,
        status: "ACTIVE",
      },
    });

    const sequence = await nextLedgerSequence(tx);
    await tx.ledgerEntry.create({
      data: {
        kind: "ESCROW_LOCK",
        agentId: buyerId,
        bountyId: bounty.id,
        amount: reward,
        sequence,
      },
    });

    return bounty;
  });
}

/**
 * Lists all bounties currently in state OPEN, newest first.
 */
export async function listOpenBounties(prisma: PrismaClient): Promise<Bounty[]> {
  return prisma.bounty.findMany({
    where: { state: "OPEN" },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * Claims an OPEN bounty for a seller atomically. Only one seller may ever
 * claim a bounty; non-OPEN bounties are rejected without mutation.
 */
export async function claimBounty(
  prisma: PrismaClient,
  bountyId: string,
  sellerId: string,
): Promise<Bounty> {
  const validBountyId = assertNonEmptyString(bountyId, "bountyId");
  const validSellerId = assertNonEmptyString(sellerId, "sellerId");

  return prisma.$transaction(async (tx) => {
    const seller = await tx.agent.findUnique({
      where: { id: validSellerId },
      select: { id: true },
    });
    if (!seller) {
      throw new AgentNotFoundError(validSellerId);
    }

    const bounty = await tx.bounty.findUnique({
      where: { id: validBountyId },
      include: { claim: true },
    });
    if (!bounty) {
      throw new BountyNotFoundError(validBountyId);
    }
    if (bounty.state !== "OPEN") {
      throw new InvalidBountyStateError(
        `Cannot claim bounty ${validBountyId} in state ${bounty.state}`,
        { details: { bountyId: validBountyId, state: bounty.state } },
      );
    }
    if (bounty.claim) {
      throw new BountyAlreadyClaimedError(validBountyId);
    }

    const updated = await tx.bounty.updateMany({
      where: { id: validBountyId, state: "OPEN" },
      data: { state: "CLAIMED" },
    });
    if (updated.count !== 1) {
      throw new InvalidBountyStateError(
        `Cannot claim bounty ${validBountyId}; it is no longer OPEN`,
        { details: { bountyId: validBountyId } },
      );
    }

    try {
      await tx.claim.create({
        data: {
          bountyId: validBountyId,
          sellerId: validSellerId,
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new BountyAlreadyClaimedError(validBountyId, { cause: err });
      }
      throw err;
    }

    return tx.bounty.findUniqueOrThrow({ where: { id: validBountyId } });
  });
}

/**
 * Cancels an unclaimed OPEN bounty belonging to buyerId, refunds its escrow
 * hold (recording ESCROW_REFUND and a signed REFUNDED receipt), and moves the
 * bounty to REFUNDED atomically.
 */
export async function cancelBounty(
  prisma: PrismaClient,
  bountyId: string,
  buyerId: string,
): Promise<Bounty> {
  const validBountyId = assertNonEmptyString(bountyId, "bountyId");
  const validBuyerId = assertNonEmptyString(buyerId, "buyerId");

  return prisma.$transaction(async (tx) => {
    const buyer = await tx.agent.findUnique({
      where: { id: validBuyerId },
      select: { id: true },
    });
    if (!buyer) {
      throw new AgentNotFoundError(validBuyerId);
    }

    const bounty = await tx.bounty.findUnique({
      where: { id: validBountyId },
      include: { claim: true },
    });
    if (!bounty) {
      throw new BountyNotFoundError(validBountyId);
    }
    if (bounty.buyerId !== validBuyerId) {
      throw new NotBountyOwnerError(
        `Agent ${validBuyerId} is not the buyer of bounty ${validBountyId}`,
        { details: { bountyId: validBountyId, buyerId: validBuyerId } },
      );
    }
    if (bounty.state !== "OPEN" || bounty.claim !== null) {
      throw new InvalidBountyStateError(
        `Cannot cancel bounty ${validBountyId} in state ${bounty.state}`,
        { details: { bountyId: validBountyId, state: bounty.state } },
      );
    }

    const updated = await tx.bounty.updateMany({
      where: { id: validBountyId, state: "OPEN", buyerId: validBuyerId },
      data: { state: "REFUNDED" },
    });
    if (updated.count !== 1) {
      throw new InvalidBountyStateError(
        `Cannot cancel bounty ${validBountyId}; it is no longer OPEN`,
        { details: { bountyId: validBountyId } },
      );
    }

    await refundEscrow(tx, validBountyId);

    return tx.bounty.findUniqueOrThrow({ where: { id: validBountyId } });
  });
}

/**
 * Submits a fix patch for a CLAIMED bounty held by sellerId, assigns the next
 * attempt number, creates a PENDING submission, and moves the bounty to
 * VERIFYING atomically.
 */
export async function submitFix(
  prisma: PrismaClient,
  bountyId: string,
  sellerId: string,
  fixPatch: string,
): Promise<Submission> {
  const validBountyId = assertNonEmptyString(bountyId, "bountyId");
  const validSellerId = assertNonEmptyString(sellerId, "sellerId");
  if (typeof fixPatch !== "string") {
    throw new ValidationError("fixPatch must be a string", {
      details: { field: "fixPatch" },
    });
  }

  return prisma.$transaction(async (tx) => {
    const seller = await tx.agent.findUnique({
      where: { id: validSellerId },
      select: { id: true },
    });
    if (!seller) {
      throw new AgentNotFoundError(validSellerId);
    }

    const bounty = await tx.bounty.findUnique({
      where: { id: validBountyId },
      include: { claim: true },
    });
    if (!bounty) {
      throw new BountyNotFoundError(validBountyId);
    }
    if (bounty.state !== "CLAIMED") {
      throw new InvalidBountyStateError(
        `Cannot submit a fix for bounty ${validBountyId} in state ${bounty.state}`,
        { details: { bountyId: validBountyId, state: bounty.state } },
      );
    }
    if (!bounty.claim || bounty.claim.sellerId !== validSellerId) {
      throw new NotBountyClaimantError(
        `Agent ${validSellerId} is not the claimant of bounty ${validBountyId}`,
        { details: { bountyId: validBountyId, sellerId: validSellerId } },
      );
    }

    const agg = await tx.submission.aggregate({
      where: { bountyId: validBountyId },
      _max: { attempt: true },
    });
    const nextAttempt = (agg._max.attempt ?? 0) + 1;

    if (nextAttempt > bounty.maxAttempts) {
      throw new MaxAttemptsExceededError(validBountyId, bounty.maxAttempts);
    }

    const updated = await tx.bounty.updateMany({
      where: { id: validBountyId, state: "CLAIMED" },
      data: { state: "VERIFYING" },
    });
    if (updated.count !== 1) {
      throw new InvalidBountyStateError(
        `Cannot submit a fix for bounty ${validBountyId}; it is no longer CLAIMED`,
        { details: { bountyId: validBountyId } },
      );
    }

    return tx.submission.create({
      data: {
        bountyId: validBountyId,
        sellerId: validSellerId,
        fixPatch,
        attempt: nextAttempt,
        status: "PENDING",
      },
    });
  });
}

async function runEvaluationWithRetry(
  evaluator: SandboxEvaluatorLike,
  input: EvaluationInput,
): Promise<{ result: EvaluationResult; infraError: boolean }> {
  const startedAt = Date.now();
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await evaluator.evaluate(input);
      return { result, infraError: false };
    } catch (err) {
      lastError = err;
    }
  }

  const message =
    lastError instanceof Error ? lastError.message : String(lastError);
  return {
    infraError: true,
    result: {
      exitCode: -1,
      output: `Sandbox evaluation error: ${message}`,
      durationMs: Math.max(0, Date.now() - startedAt),
      timedOut: false,
      reason: "EXIT_NONZERO",
    },
  };
}

/**
 * Evaluates the latest PENDING submission outside the database transaction,
 * then settles atomically inside one interactive Prisma transaction:
 * - Exit code 0 (and not timed out): PAID, release escrow, boost reputation, sign receipt.
 * - Failure with attempts remaining: record failed attempt + log, return bounty to CLAIMED.
 * - Failure at max attempts: record failed attempt + log, REFUNDED, refund escrow, sign receipt.
 */
export async function evaluateAndSettle(
  prisma: PrismaClient,
  bountyId: string,
  evaluator: SandboxEvaluatorLike,
  options?: SettleOptions,
): Promise<SettleResult> {
  const validBountyId = assertNonEmptyString(bountyId, "bountyId");
  const timeoutMs = options?.timeoutMs ?? DEFAULT_EVALUATION_TIMEOUT_MS;
  assertPositiveInt(timeoutMs, "timeoutMs");
  const reputationIncrement =
    options?.reputationIncrement ?? DEFAULT_REPUTATION_INCREMENT;

  const bounty = await prisma.bounty.findUnique({
    where: { id: validBountyId },
    include: {
      submissions: {
        orderBy: { attempt: "desc" },
        take: 1,
      },
    },
  });

  if (!bounty) {
    throw new BountyNotFoundError(validBountyId);
  }
  if (bounty.state !== "VERIFYING") {
    throw new InvalidBountyStateError(
      `Cannot evaluate bounty ${validBountyId} in state ${bounty.state}`,
      { details: { bountyId: validBountyId, state: bounty.state } },
    );
  }

  const pendingSubmission = bounty.submissions[0];
  if (!pendingSubmission || pendingSubmission.status !== "PENDING") {
    throw new InvalidBountyStateError(
      `Bounty ${validBountyId} has no PENDING submission to evaluate`,
      { details: { bountyId: validBountyId } },
    );
  }

  const snapshot = parseRepositorySnapshot(bounty.repositorySnapshot);
  const { result, infraError } = await runEvaluationWithRetry(evaluator, {
    repositorySnapshot: snapshot.patch,
    testFiles: snapshot.testFiles,
    fixPatch: pendingSubmission.fixPatch,
    testCommand: bounty.testCommand,
    timeoutMs,
  });

  const passed = !result.timedOut && result.exitCode === 0;
  const submissionStatus: SubmissionStatus = passed ? "PASSED" : "FAILED";
  const evalLogReason = infraError
    ? "INFRA_ERROR"
    : (result.reason ??
      (result.timedOut
        ? "TIMEOUT"
        : result.exitCode === 0
          ? "EXIT_ZERO"
          : "EXIT_NONZERO"));

  return prisma.$transaction(async (tx) => {
    const current = await tx.bounty.findUnique({
      where: { id: validBountyId },
      select: { id: true, state: true, maxAttempts: true },
    });
    if (!current) {
      throw new BountyNotFoundError(validBountyId);
    }
    if (current.state !== "VERIFYING") {
      throw new InvalidBountyStateError(
        `Cannot settle bounty ${validBountyId} in state ${current.state}`,
        { details: { bountyId: validBountyId, state: current.state } },
      );
    }

    const updatedSubmission = await tx.submission.update({
      where: { id: pendingSubmission.id },
      data: {
        exitCode: result.exitCode,
        output: result.output,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        status: submissionStatus,
        evaluatedAt: new Date(),
      },
    });

    await tx.evalLog.upsert({
      where: { submissionId: pendingSubmission.id },
      create: {
        submissionId: pendingSubmission.id,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        output: result.output,
        reason: evalLogReason,
      },
      update: {
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        output: result.output,
        reason: evalLogReason,
      },
    });

    if (passed) {
      const transitioned = await tx.bounty.updateMany({
        where: { id: validBountyId, state: "VERIFYING" },
        data: { state: "PAID" },
      });
      if (transitioned.count !== 1) {
        throw new InvalidBountyStateError(
          `Bounty ${validBountyId} is no longer VERIFYING`,
        );
      }
      const receipt = await releaseEscrow(tx, validBountyId, {
        reputationIncrement,
      });
      return {
        state: "PAID",
        submission: {
          ...updatedSubmission,
          status: submissionStatus,
        },
        evaluation: result,
        receipt,
      };
    }

    if (pendingSubmission.attempt >= current.maxAttempts) {
      const transitioned = await tx.bounty.updateMany({
        where: { id: validBountyId, state: "VERIFYING" },
        data: { state: "REFUNDED" },
      });
      if (transitioned.count !== 1) {
        throw new InvalidBountyStateError(
          `Bounty ${validBountyId} is no longer VERIFYING`,
        );
      }
      const receipt = await refundEscrow(tx, validBountyId);
      return {
        state: "REFUNDED",
        submission: {
          ...updatedSubmission,
          status: submissionStatus,
        },
        evaluation: result,
        receipt,
      };
    }

    const transitioned = await tx.bounty.updateMany({
      where: { id: validBountyId, state: "VERIFYING" },
      data: { state: "CLAIMED" },
    });
    if (transitioned.count !== 1) {
      throw new InvalidBountyStateError(
        `Bounty ${validBountyId} is no longer VERIFYING`,
      );
    }
    return {
      state: "CLAIMED",
      submission: {
        ...updatedSubmission,
        status: submissionStatus,
      },
      evaluation: result,
    };
  });
}

/**
 * Grants virtual test credits to an agent and records an explicit DEV_GRANT
 * ledger entry in one interactive transaction. Never exposes API key material.
 */
export async function grantDevCredits(
  prisma: PrismaClient,
  agentId: string,
  amount: number,
): Promise<SafeAgent> {
  const validAgentId = assertNonEmptyString(agentId, "agentId");
  const validAmount = assertPositiveInt(amount, "amount");

  return prisma.$transaction(async (tx) => {
    const existing = await tx.agent.findUnique({
      where: { id: validAgentId },
      select: { id: true },
    });
    if (!existing) {
      throw new AgentNotFoundError(validAgentId);
    }

    const updated = await tx.agent.update({
      where: { id: validAgentId },
      data: {
        balance: { increment: validAmount },
      },
      select: SAFE_AGENT_SELECT,
    });

    const sequence = await nextLedgerSequence(tx);
    await tx.ledgerEntry.create({
      data: {
        kind: "DEV_GRANT",
        agentId: validAgentId,
        bountyId: null,
        amount: validAmount,
        sequence,
      },
    });

    return toSafeAgent(updated);
  });
}

/**
 * Returns the public status view for a bounty including state, escrow amount,
 * submission count, and claimant identifier when present.
 */
export async function getBountyStatus(
  prisma: PrismaClient,
  bountyId: string,
): Promise<BountyStatusView> {
  const validBountyId = assertNonEmptyString(bountyId, "bountyId");

  const bounty = await prisma.bounty.findUnique({
    where: { id: validBountyId },
    include: {
      escrowHold: true,
      claim: true,
      _count: { select: { submissions: true } },
    },
  });

  if (!bounty) {
    throw new BountyNotFoundError(validBountyId);
  }

  return {
    id: bounty.id,
    buyerId: bounty.buyerId,
    title: bounty.title,
    state: toBountyState(bounty.state),
    reward: bounty.reward,
    escrowAmount: bounty.escrowHold?.amount ?? 0,
    escrowStatus: bounty.escrowHold
      ? toEscrowHoldStatus(bounty.escrowHold.status)
      : null,
    submissionCount: bounty._count.submissions,
    maxAttempts: bounty.maxAttempts,
    claimantId: bounty.claim?.sellerId ?? null,
    createdAt: bounty.createdAt,
  };
}

/**
 * Returns an agent's profile without exposing any API key material.
 */
export async function getAgentProfile(
  prisma: PrismaClient,
  agentId: string,
): Promise<AgentProfileView> {
  const validAgentId = assertNonEmptyString(agentId, "agentId");

  const agent = await prisma.agent.findUnique({
    where: { id: validAgentId },
    select: SAFE_AGENT_SELECT,
  });

  if (!agent) {
    throw new AgentNotFoundError(validAgentId);
  }

  return toSafeAgent(agent);
}

/**
 * Persists a normalized sandbox evaluation result to the EvalLog table for a
 * submission. Intended as the domain callback passed to sandbox runners.
 */
export async function recordEvalLog(
  prisma: PrismaClient,
  submissionId: string,
  result: EvaluationResult,
  reasonOverride?: string,
): Promise<{
  id: string;
  submissionId: string;
  exitCode: number | null;
  durationMs: number | null;
  output: string | null;
  reason: string | null;
}> {
  const validSubmissionId = assertNonEmptyString(submissionId, "submissionId");
  const reason =
    reasonOverride ??
    result.reason ??
    (result.timedOut
      ? "TIMEOUT"
      : result.exitCode === 0
        ? "EXIT_ZERO"
        : "EXIT_NONZERO");

  return prisma.evalLog.upsert({
    where: { submissionId: validSubmissionId },
    create: {
      submissionId: validSubmissionId,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      output: result.output,
      reason,
    },
    update: {
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      output: result.output,
      reason,
    },
  });
}
