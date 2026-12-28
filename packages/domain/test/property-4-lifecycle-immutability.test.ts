import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as fc from "fast-check";
import {
  InvalidBountyStateError,
  cancelBounty,
  claimBounty,
  evaluateAndSettle,
  grantDevCredits,
  postBounty,
  registerAgent,
  submitFix,
  type BountyState,
  type SandboxEvaluatorLike,
} from "../src/index.js";
import {
  createIsolatedTestDb,
  resetDbTables,
  type TestDbContext,
} from "./helpers.js";

const ALLOWED_TRANSITIONS: Record<BountyState, BountyState[]> = {
  OPEN: ["CLAIMED", "REFUNDED"],
  CLAIMED: ["VERIFYING"],
  VERIFYING: ["CLAIMED", "PAID", "REFUNDED"],
  PAID: [],
  REFUNDED: [],
};

const passEval: SandboxEvaluatorLike = {
  evaluate: async () => ({
    exitCode: 0,
    output: "ok",
    durationMs: 1,
    timedOut: false,
    reason: "EXIT_ZERO",
  }),
};

const failEval: SandboxEvaluatorLike = {
  evaluate: async () => ({
    exitCode: 1,
    output: "fail",
    durationMs: 1,
    timedOut: false,
    reason: "EXIT_NONZERO",
  }),
};

async function snapshotBounty(prisma: TestDbContext["prisma"], bountyId: string) {
  const [bounty, claim, hold, submissions, receipts, entries] = await Promise.all([
    prisma.bounty.findUniqueOrThrow({ where: { id: bountyId } }),
    prisma.claim.findUnique({ where: { bountyId } }),
    prisma.escrowHold.findUnique({ where: { bountyId } }),
    prisma.submission.findMany({ where: { bountyId }, orderBy: { attempt: "asc" } }),
    prisma.receipt.findMany({ where: { bountyId }, orderBy: { sequence: "asc" } }),
    prisma.ledgerEntry.findMany({ where: { bountyId }, orderBy: { sequence: "asc" } }),
  ]);
  return JSON.stringify({ bounty, claim, hold, submissions, receipts, entries });
}

describe("Property 4: Lifecycle monotonicity and terminal immutability", () => {
  let ctx: TestDbContext;

  before(async () => {
    ctx = await createIsolatedTestDb();
  });

  after(async () => {
    await ctx.cleanup();
  });

  it("allows only valid transitions, at most one claimant, and immutable PAID/REFUNDED states (>=100 runs)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          maxAttempts: fc.integer({ min: 1, max: 3 }),
          actions: fc.array(
            fc.constantFrom<
              "claim0" | "claim1" | "submitPass" | "submitFail" | "cancel"
            >("claim0", "claim1", "submitPass", "submitFail", "cancel"),
            { minLength: 1, maxLength: 12 },
          ),
        }),
        async (cfg) => {
          await resetDbTables(ctx.prisma);

          const buyer = (
            await registerAgent(ctx.prisma, "p4-buyer", "BUYER", {
              spendCap: 500,
            })
          ).agent;
          const seller0 = (await registerAgent(ctx.prisma, "p4-s0", "SELLER")).agent;
          const seller1 = (await registerAgent(ctx.prisma, "p4-s1", "SELLER")).agent;
          await grantDevCredits(ctx.prisma, buyer.id, 200);

          const bounty = await postBounty(ctx.prisma, {
            buyerId: buyer.id,
            title: "Lifecycle task",
            repositoryUrl: "https://example.com/r",
            testCommand: "node test.js",
            testFiles: [],
            patch: "bug",
            reward: 50,
            maxAttempts: cfg.maxAttempts,
          });

          let state: BountyState = "OPEN";
          let claimantId: string | null = null;
          let terminalSnapshot: string | null = null;

          for (const action of cfg.actions) {
            const isTerminal = state === "PAID" || state === "REFUNDED";

            if (isTerminal) {
              assert.ok(terminalSnapshot !== null);
              if (action === "claim0" || action === "claim1") {
                const sid = action === "claim0" ? seller0.id : seller1.id;
                await assert.rejects(
                  () => claimBounty(ctx.prisma, bounty.id, sid),
                  InvalidBountyStateError,
                );
              } else if (action === "cancel") {
                await assert.rejects(
                  () => cancelBounty(ctx.prisma, bounty.id, buyer.id),
                  InvalidBountyStateError,
                );
              } else {
                const sid = claimantId ?? seller0.id;
                await assert.rejects(
                  () => submitFix(ctx.prisma, bounty.id, sid, "late fix"),
                  InvalidBountyStateError,
                );
              }
              assert.equal(await snapshotBounty(ctx.prisma, bounty.id), terminalSnapshot);
              continue;
            }

            const prevState: BountyState = state;
            if (action === "claim0" || action === "claim1") {
              const sid = action === "claim0" ? seller0.id : seller1.id;
              if (state === "OPEN") {
                await claimBounty(ctx.prisma, bounty.id, sid);
                state = "CLAIMED";
                claimantId = sid;
              } else {
                await assert.rejects(
                  () => claimBounty(ctx.prisma, bounty.id, sid),
                  InvalidBountyStateError,
                );
              }
            } else if (action === "cancel") {
              if (state === "OPEN") {
                await cancelBounty(ctx.prisma, bounty.id, buyer.id);
                state = "REFUNDED";
              } else {
                await assert.rejects(
                  () => cancelBounty(ctx.prisma, bounty.id, buyer.id),
                  InvalidBountyStateError,
                );
              }
            } else if (action === "submitPass" || action === "submitFail") {
              if (state === "CLAIMED" && claimantId !== null) {
                await submitFix(ctx.prisma, bounty.id, claimantId, "patch");
                assert.ok(ALLOWED_TRANSITIONS[state].includes("VERIFYING"));
                const settled = await evaluateAndSettle(
                  ctx.prisma,
                  bounty.id,
                  action === "submitPass" ? passEval : failEval,
                );
                assert.ok(ALLOWED_TRANSITIONS["VERIFYING"].includes(settled.state));
                state = settled.state;
              }
            }

            if (state !== prevState) {
              if (prevState === "CLAIMED" && action.startsWith("submit")) {
                // Already checked CLAIMED -> VERIFYING -> settled above.
              } else {
                assert.ok(ALLOWED_TRANSITIONS[prevState].includes(state));
              }
            }

            // At most one claimant ever exists per bounty.
            const claimCount = await ctx.prisma.claim.count({
              where: { bountyId: bounty.id },
            });
            assert.ok(claimCount <= 1);

            if ((state === "PAID" || state === "REFUNDED") && terminalSnapshot === null) {
              terminalSnapshot = await snapshotBounty(ctx.prisma, bounty.id);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
