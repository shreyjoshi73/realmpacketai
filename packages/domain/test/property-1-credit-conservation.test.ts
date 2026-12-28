import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as fc from "fast-check";
import {
  cancelBounty,
  claimBounty,
  evaluateAndSettle,
  grantDevCredits,
  postBounty,
  registerAgent,
  submitFix,
  type SandboxEvaluatorLike,
} from "../src/index.js";
import {
  assertCreditConservation,
  createIsolatedTestDb,
  resetDbTables,
  type TestDbContext,
} from "./helpers.js";

type Command =
  | { type: "grant"; buyerIdx: number; amount: number }
  | { type: "post"; buyerIdx: number; reward: number; maxAttempts: number }
  | { type: "claim"; bountySlot: number; sellerIdx: number }
  | { type: "submitPass"; bountySlot: number }
  | { type: "submitFail"; bountySlot: number }
  | { type: "cancel"; bountySlot: number };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    type: fc.constant("grant" as const),
    buyerIdx: fc.integer({ min: 0, max: 1 }),
    amount: fc.integer({ min: 10, max: 200 }),
  }),
  fc.record({
    type: fc.constant("post" as const),
    buyerIdx: fc.integer({ min: 0, max: 1 }),
    reward: fc.integer({ min: 1, max: 120 }),
    maxAttempts: fc.integer({ min: 1, max: 3 }),
  }),
  fc.record({
    type: fc.constant("claim" as const),
    bountySlot: fc.integer({ min: 0, max: 4 }),
    sellerIdx: fc.integer({ min: 0, max: 1 }),
  }),
  fc.record({
    type: fc.constant("submitPass" as const),
    bountySlot: fc.integer({ min: 0, max: 4 }),
  }),
  fc.record({
    type: fc.constant("submitFail" as const),
    bountySlot: fc.integer({ min: 0, max: 4 }),
  }),
  fc.record({
    type: fc.constant("cancel" as const),
    bountySlot: fc.integer({ min: 0, max: 4 }),
  }),
);

const passEval: SandboxEvaluatorLike = {
  evaluate: async () => ({
    exitCode: 0,
    output: "pass",
    durationMs: 5,
    timedOut: false,
    reason: "EXIT_ZERO",
  }),
};

const failEval: SandboxEvaluatorLike = {
  evaluate: async () => ({
    exitCode: 1,
    output: "fail",
    durationMs: 5,
    timedOut: false,
    reason: "EXIT_NONZERO",
  }),
};

describe("Property 1: Credit conservation across arbitrary ledger histories", () => {
  let ctx: TestDbContext;

  before(async () => {
    ctx = await createIsolatedTestDb();
  });

  after(async () => {
    await ctx.cleanup();
  });

  it("conserves total credits and records one immutable ledger entry per movement (>=100 runs)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(commandArb, { minLength: 1, maxLength: 12 }),
        async (commands) => {
          await resetDbTables(ctx.prisma);

          const buyers = [
            (
              await registerAgent(ctx.prisma, "p1-b0", "BUYER", {
                spendCap: 1000,
              })
            ).agent,
            (
              await registerAgent(ctx.prisma, "p1-b1", "BUYER", {
                spendCap: 1000,
              })
            ).agent,
          ];
          const sellers = [
            (await registerAgent(ctx.prisma, "p1-s0", "SELLER")).agent,
            (await registerAgent(ctx.prisma, "p1-s1", "SELLER")).agent,
          ];

          const balances = new Map<string, number>([
            [buyers[0]!.id, 0],
            [buyers[1]!.id, 0],
            [sellers[0]!.id, 0],
            [sellers[1]!.id, 0],
          ]);
          const escrowed = new Map<string, number>([
            [buyers[0]!.id, 0],
            [buyers[1]!.id, 0],
          ]);
          const bounties: Array<{
            id: string;
            buyerId: string;
            sellerId: string | null;
            reward: number;
            maxAttempts: number;
            attempts: number;
            state: "OPEN" | "CLAIMED" | "PAID" | "REFUNDED";
          }> = [];

          let totalGrants = 0;
          let expectedLedgerEntries = 0;

          for (const cmd of commands) {
            if (cmd.type === "grant") {
              const buyer = buyers[cmd.buyerIdx]!;
              await grantDevCredits(ctx.prisma, buyer.id, cmd.amount);
              balances.set(buyer.id, (balances.get(buyer.id) ?? 0) + cmd.amount);
              totalGrants += cmd.amount;
              expectedLedgerEntries += 1;
            } else if (cmd.type === "post") {
              const buyer = buyers[cmd.buyerIdx]!;
              const bal = balances.get(buyer.id) ?? 0;
              const esc = escrowed.get(buyer.id) ?? 0;
              if (bal >= cmd.reward && 1000 - esc >= cmd.reward) {
                const created = await postBounty(ctx.prisma, {
                  buyerId: buyer.id,
                  title: `b-${bounties.length}`,
                  repositoryUrl: "https://example.com/r",
                  testCommand: "node test.js",
                  testFiles: [],
                  patch: "bug",
                  reward: cmd.reward,
                  maxAttempts: cmd.maxAttempts,
                });
                balances.set(buyer.id, bal - cmd.reward);
                escrowed.set(buyer.id, esc + cmd.reward);
                expectedLedgerEntries += 1;
                bounties.push({
                  id: created.id,
                  buyerId: buyer.id,
                  sellerId: null,
                  reward: cmd.reward,
                  maxAttempts: cmd.maxAttempts,
                  attempts: 0,
                  state: "OPEN",
                });
              }
            } else if (cmd.type === "claim" && bounties.length > 0) {
              const b = bounties[cmd.bountySlot % bounties.length]!;
              const seller = sellers[cmd.sellerIdx]!;
              if (b.state === "OPEN") {
                await claimBounty(ctx.prisma, b.id, seller.id);
                b.state = "CLAIMED";
                b.sellerId = seller.id;
              }
            } else if (cmd.type === "cancel" && bounties.length > 0) {
              const b = bounties[cmd.bountySlot % bounties.length]!;
              if (b.state === "OPEN") {
                await cancelBounty(ctx.prisma, b.id, b.buyerId);
                balances.set(b.buyerId, (balances.get(b.buyerId) ?? 0) + b.reward);
                escrowed.set(b.buyerId, (escrowed.get(b.buyerId) ?? 0) - b.reward);
                expectedLedgerEntries += 1;
                b.state = "REFUNDED";
              }
            } else if (
              (cmd.type === "submitPass" || cmd.type === "submitFail") &&
              bounties.length > 0
            ) {
              const b = bounties[cmd.bountySlot % bounties.length]!;
              if (b.state === "CLAIMED" && b.sellerId !== null) {
                await submitFix(ctx.prisma, b.id, b.sellerId, "patch");
                b.attempts += 1;
                const res = await evaluateAndSettle(
                  ctx.prisma,
                  b.id,
                  cmd.type === "submitPass" ? passEval : failEval,
                );
                if (res.state === "PAID") {
                  balances.set(b.sellerId, (balances.get(b.sellerId) ?? 0) + b.reward);
                  escrowed.set(b.buyerId, (escrowed.get(b.buyerId) ?? 0) - b.reward);
                  expectedLedgerEntries += 1;
                  b.state = "PAID";
                } else if (res.state === "REFUNDED") {
                  balances.set(b.buyerId, (balances.get(b.buyerId) ?? 0) + b.reward);
                  escrowed.set(b.buyerId, (escrowed.get(b.buyerId) ?? 0) - b.reward);
                  expectedLedgerEntries += 1;
                  b.state = "REFUNDED";
                }
              }
            }
          }

          await assertCreditConservation(ctx.prisma, totalGrants);

          const entries = await ctx.prisma.ledgerEntry.findMany({
            orderBy: { sequence: "asc" },
          });
          assert.equal(entries.length, expectedLedgerEntries);
          for (let i = 0; i < entries.length; i += 1) {
            assert.equal(entries[i]!.sequence, i + 1);
            assert.ok(entries[i]!.amount > 0);
            assert.ok(entries[i]!.agentId.length > 0);
          }

          // Verify per-agent balance & escrowedTotal match reference model.
          for (const [id, expectedBal] of balances.entries()) {
            const row = await ctx.prisma.agent.findUniqueOrThrow({ where: { id } });
            assert.equal(row.balance, expectedBal);
            if (escrowed.has(id)) {
              assert.equal(row.escrowedTotal, escrowed.get(id));
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
