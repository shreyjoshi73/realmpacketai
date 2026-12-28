import type {
  AgentProfileView,
  AgentRole,
  BountyState,
  EscrowHoldStatus,
  LedgerKind,
  PrismaClient,
  ReceiptKind,
  SubmissionStatus,
} from "@realm/domain";

const SAFE_AGENT_SELECT = {
  id: true,
  name: true,
  role: true,
  balance: true,
  spendCap: true,
  escrowedTotal: true,
  reputation: true,
  createdAt: true,
} as const;

export interface DashboardBountyRow {
  id: string;
  buyerId: string;
  buyerName: string;
  title: string;
  repositoryUrl: string;
  reward: number;
  maxAttempts: number;
  state: BountyState;
  escrowAmount: number;
  escrowStatus: EscrowHoldStatus | null;
  claimantId: string | null;
  claimantName: string | null;
  submissionCount: number;
  createdAt: Date;
}

export async function getDashboardBounties(
  prisma: PrismaClient,
  stateFilter?: string,
): Promise<DashboardBountyRow[]> {
  const bounties = await prisma.bounty.findMany({
    where: stateFilter ? { state: stateFilter } : undefined,
    orderBy: { createdAt: "desc" },
    include: {
      buyer: { select: { name: true } },
      escrowHold: true,
      claim: { include: { seller: { select: { name: true } } } },
      _count: { select: { submissions: true } },
    },
  });

  return bounties.map((b) => ({
    id: b.id,
    buyerId: b.buyerId,
    buyerName: b.buyer.name,
    title: b.title,
    repositoryUrl: b.repositoryUrl,
    reward: b.reward,
    maxAttempts: b.maxAttempts,
    state: b.state as BountyState,
    escrowAmount: b.escrowHold?.amount ?? 0,
    escrowStatus: (b.escrowHold?.status as EscrowHoldStatus | undefined) ?? null,
    claimantId: b.claim?.sellerId ?? null,
    claimantName: b.claim?.seller.name ?? null,
    submissionCount: b._count.submissions,
    createdAt: b.createdAt,
  }));
}

export async function getBountyDetail(prisma: PrismaClient, bountyId: string) {
  const bounty = await prisma.bounty.findUnique({
    where: { id: bountyId },
    include: {
      buyer: { select: SAFE_AGENT_SELECT },
      escrowHold: true,
      claim: { include: { seller: { select: SAFE_AGENT_SELECT } } },
      submissions: {
        orderBy: { attempt: "desc" },
        include: {
          seller: { select: { id: true, name: true } },
          evalLog: true,
        },
      },
      ledgerEntries: {
        orderBy: { sequence: "desc" },
        include: { agent: { select: { id: true, name: true } } },
      },
      receipts: {
        orderBy: { sequence: "desc" },
        include: {
          buyer: { select: { id: true, name: true } },
          seller: { select: { id: true, name: true } },
        },
      },
    },
  });

  if (!bounty) {
    return null;
  }

  return {
    id: bounty.id,
    title: bounty.title,
    repositoryUrl: bounty.repositoryUrl,
    testCommand: bounty.testCommand,
    reward: bounty.reward,
    maxAttempts: bounty.maxAttempts,
    state: bounty.state as BountyState,
    createdAt: bounty.createdAt,
    buyer: {
      ...bounty.buyer,
      role: bounty.buyer.role as AgentRole,
    },
    claimant: bounty.claim
      ? {
          ...bounty.claim.seller,
          role: bounty.claim.seller.role as AgentRole,
          claimedAt: bounty.claim.claimedAt,
        }
      : null,
    escrowHold: bounty.escrowHold
      ? {
          id: bounty.escrowHold.id,
          amount: bounty.escrowHold.amount,
          status: bounty.escrowHold.status as EscrowHoldStatus,
        }
      : null,
    submissions: bounty.submissions.map((s) => ({
      id: s.id,
      attempt: s.attempt,
      sellerId: s.sellerId,
      sellerName: s.seller.name,
      fixPatch: s.fixPatch,
      exitCode: s.exitCode,
      output: s.output,
      timedOut: s.timedOut,
      durationMs: s.durationMs,
      status: s.status as SubmissionStatus,
      evaluatedAt: s.evaluatedAt,
      evalLog: s.evalLog,
    })),
    ledgerEntries: bounty.ledgerEntries.map((e) => ({
      id: e.id,
      kind: e.kind as LedgerKind,
      agentId: e.agentId,
      agentName: e.agent.name,
      amount: e.amount,
      sequence: e.sequence,
      createdAt: e.createdAt,
    })),
    receipts: bounty.receipts.map((r) => ({
      id: r.id,
      kind: r.kind as ReceiptKind,
      amount: r.amount,
      sequence: r.sequence,
      buyerId: r.buyerId,
      buyerName: r.buyer.name,
      sellerId: r.sellerId,
      sellerName: r.seller?.name ?? null,
      payload: r.payload,
      signature: r.signature,
      createdAt: r.createdAt,
    })),
  };
}

export async function getAgentLeaderboard(
  prisma: PrismaClient,
): Promise<AgentProfileView[]> {
  const agents = await prisma.agent.findMany({
    orderBy: [{ reputation: "desc" }, { balance: "desc" }, { createdAt: "asc" }],
    select: SAFE_AGENT_SELECT,
  });

  return agents.map((a) => ({
    ...a,
    role: a.role as AgentRole,
  }));
}

export async function getAgentDetail(prisma: PrismaClient, agentId: string) {
  const agent = await prisma.agent.findUnique({
    where: { id: agentId },
    select: {
      ...SAFE_AGENT_SELECT,
      bountiesPosted: {
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          title: true,
          state: true,
          reward: true,
          createdAt: true,
        },
      },
      claims: {
        orderBy: { claimedAt: "desc" },
        include: {
          bounty: {
            select: { id: true, title: true, state: true, reward: true },
          },
        },
      },
      ledgerEntries: {
        orderBy: { sequence: "desc" },
        include: {
          bounty: { select: { id: true, title: true } },
        },
      },
    },
  });

  if (!agent) {
    return null;
  }

  return {
    id: agent.id,
    name: agent.name,
    role: agent.role as AgentRole,
    balance: agent.balance,
    spendCap: agent.spendCap,
    escrowedTotal: agent.escrowedTotal,
    reputation: agent.reputation,
    createdAt: agent.createdAt,
    bountiesPosted: agent.bountiesPosted.map((b) => ({
      ...b,
      state: b.state as BountyState,
    })),
    claims: agent.claims.map((c) => ({
      id: c.id,
      claimedAt: c.claimedAt,
      bounty: {
        ...c.bounty,
        state: c.bounty.state as BountyState,
      },
    })),
    ledgerEntries: agent.ledgerEntries.map((e) => ({
      id: e.id,
      kind: e.kind as LedgerKind,
      amount: e.amount,
      sequence: e.sequence,
      bountyId: e.bountyId,
      bountyTitle: e.bounty?.title ?? null,
      createdAt: e.createdAt,
    })),
  };
}

export async function getEscrowFeed(prisma: PrismaClient) {
  const [entries, agents, activeHolds, grantAgg] = await Promise.all([
    prisma.ledgerEntry.findMany({
      orderBy: { sequence: "desc" },
      include: {
        agent: { select: { id: true, name: true } },
        bounty: { select: { id: true, title: true } },
      },
    }),
    prisma.agent.aggregate({
      _sum: { balance: true, escrowedTotal: true },
    }),
    prisma.escrowHold.aggregate({
      where: { status: "ACTIVE" },
      _sum: { amount: true },
    }),
    prisma.ledgerEntry.aggregate({
      where: { kind: "DEV_GRANT" },
      _sum: { amount: true },
    }),
  ]);

  const totalBalances = agents._sum.balance ?? 0;
  const totalActiveEscrow = activeHolds._sum.amount ?? 0;
  const totalDevGrants = grantAgg._sum.amount ?? 0;

  return {
    summary: {
      totalBalances,
      totalActiveEscrow,
      totalDevGrants,
      conserved: totalBalances + totalActiveEscrow === totalDevGrants,
    },
    entries: entries.map((e) => ({
      id: e.id,
      kind: e.kind as LedgerKind,
      agentId: e.agentId,
      agentName: e.agent.name,
      bountyId: e.bountyId,
      bountyTitle: e.bounty?.title ?? null,
      amount: e.amount,
      sequence: e.sequence,
      createdAt: e.createdAt,
    })),
  };
}

export async function getEvalLogs(prisma: PrismaClient) {
  const logs = await prisma.evalLog.findMany({
    orderBy: { id: "desc" },
    include: {
      submission: {
        include: {
          bounty: { select: { id: true, title: true } },
          seller: { select: { id: true, name: true } },
        },
      },
    },
  });

  return logs.map((l) => ({
    id: l.id,
    submissionId: l.submissionId,
    bountyId: l.submission.bounty.id,
    bountyTitle: l.submission.bounty.title,
    sellerId: l.submission.seller.id,
    sellerName: l.submission.seller.name,
    attempt: l.submission.attempt,
    submissionStatus: l.submission.status as SubmissionStatus,
    exitCode: l.exitCode,
    durationMs: l.durationMs,
    output: l.output,
    reason: l.reason,
    evaluatedAt: l.submission.evaluatedAt,
  }));
}
