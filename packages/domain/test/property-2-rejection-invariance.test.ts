import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as fc from "fast-check";
import {
  AuthenticationError,
  DomainError,
  InsufficientBalanceOrCapError,
  InvalidBountyStateError,
  NotBountyClaimantError,
  NotBountyOwnerError,
  ValidationError,
  authenticate,
  cancelBounty,
  claimBounty,
  grantDevCredits,
  postBounty,
  registerAgent,
  submitFix,
} from "../src/index.js";
import {
  createIsolatedTestDb,
  resetDbTables,
  snapshotDbState,
  type TestDbContext,
} from "./helpers.js";

type FailingOp =
  | "postOverBalance"
  | "postOverCap"
  | "postInvalidReward"
  | "claimNonOpen"
  | "submitNonClaimed"
  | "submitNonClaimant"
  | "cancelNonOwner"
  | "cancelNonOpen"
  | "authUnknown";

describe("Property 2: Rejection leaves the ledger unchanged", () => {
  let ctx: TestDbContext;

  before(async () => {
    ctx = await createIsolatedTestDb();
  });

  after(async () => {
    await ctx.cleanup();
  });

  it("keeps database snapshot byte-identical on every failing request (>=100 runs)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          balance: fc.integer({ min: 10, max: 300 }),
          spendCap: fc.integer({ min: 10, max: 300 }),
          extra: fc.integer({ min: 1, max: 500 }),
          badReward: fc.oneof(
            fc.integer({ min: -500, max: 0 }),
            fc.double({ min: 0.1, max: 99.9, noNaN: true }).filter((n) => !Number.isInteger(n)),
          ),
          unknownKey: fc.string({ minLength: 1, maxLength: 40 }),
          op: fc.constantFrom<FailingOp>(
            "postOverBalance",
            "postOverCap",
            "postInvalidReward",
            "claimNonOpen",
            "submitNonClaimed",
            "submitNonClaimant",
            "cancelNonOwner",
            "cancelNonOpen",
            "authUnknown",
          ),
        }),
        async (cfg) => {
          await resetDbTables(ctx.prisma);

          const buyer = await registerAgent(ctx.prisma, "p2-buyer", "BUYER", {
            spendCap: cfg.spendCap,
          });
          const otherBuyer = await registerAgent(ctx.prisma, "p2-other-buyer", "BUYER", {
            spendCap: 100,
          });
          const seller = await registerAgent(ctx.prisma, "p2-seller", "SELLER");
          const intruder = await registerAgent(ctx.prisma, "p2-intruder", "SELLER");
          await grantDevCredits(ctx.prisma, buyer.agent.id, cfg.balance);

          const fundable = Math.min(cfg.balance, cfg.spendCap);
          const openBounty = await postBounty(ctx.prisma, {
            buyerId: buyer.agent.id,
            title: "Open task",
            repositoryUrl: "https://example.com/r",
            testCommand: "node test.js",
            testFiles: [],
            patch: "bug",
            reward: Math.max(1, Math.floor(fundable / 2)),
            maxAttempts: 2,
          });

          const claimedBounty = await postBounty(ctx.prisma, {
            buyerId: buyer.agent.id,
            title: "Claimed task",
            repositoryUrl: "https://example.com/r",
            testCommand: "node test.js",
            testFiles: [],
            patch: "bug",
            reward: Math.max(1, Math.floor(fundable / 2)),
            maxAttempts: 2,
          });
          await claimBounty(ctx.prisma, claimedBounty.id, seller.agent.id);

          const before = await snapshotDbState(ctx.prisma);

          switch (cfg.op) {
            case "postOverBalance": {
              const remainingBal = (await ctx.prisma.agent.findUniqueOrThrow({ where: { id: buyer.agent.id } })).balance;
              await assert.rejects(
                () =>
                  postBounty(ctx.prisma, {
                    buyerId: buyer.agent.id,
                    title: "Too costly",
                    repositoryUrl: "https://example.com/r",
                    testCommand: "node test.js",
                    testFiles: [],
                    patch: "bug",
                    reward: remainingBal + cfg.extra,
                    maxAttempts: 1,
                  }),
                InsufficientBalanceOrCapError,
              );
              break;
            }
            case "postOverCap": {
              const row = await ctx.prisma.agent.findUniqueOrThrow({ where: { id: buyer.agent.id } });
              const headroom = row.spendCap - row.escrowedTotal;
              await assert.rejects(
                () =>
                  postBounty(ctx.prisma, {
                    buyerId: buyer.agent.id,
                    title: "Over cap",
                    repositoryUrl: "https://example.com/r",
                    testCommand: "node test.js",
                    testFiles: [],
                    patch: "bug",
                    reward: headroom + cfg.extra,
                    maxAttempts: 1,
                  }),
                InsufficientBalanceOrCapError,
              );
              break;
            }
            case "postInvalidReward":
              await assert.rejects(
                () =>
                  postBounty(ctx.prisma, {
                    buyerId: buyer.agent.id,
                    title: "Bad reward",
                    repositoryUrl: "https://example.com/r",
                    testCommand: "node test.js",
                    testFiles: [],
                    patch: "bug",
                    reward: cfg.badReward,
                    maxAttempts: 1,
                  }),
                ValidationError,
              );
              break;
            case "claimNonOpen":
              await assert.rejects(
                () => claimBounty(ctx.prisma, claimedBounty.id, intruder.agent.id),
                InvalidBountyStateError,
              );
              break;
            case "submitNonClaimed":
              await assert.rejects(
                () => submitFix(ctx.prisma, openBounty.id, seller.agent.id, "fix"),
                InvalidBountyStateError,
              );
              break;
            case "submitNonClaimant":
              await assert.rejects(
                () => submitFix(ctx.prisma, claimedBounty.id, intruder.agent.id, "fix"),
                NotBountyClaimantError,
              );
              break;
            case "cancelNonOwner":
              await assert.rejects(
                () => cancelBounty(ctx.prisma, openBounty.id, otherBuyer.agent.id),
                NotBountyOwnerError,
              );
              break;
            case "cancelNonOpen":
              await assert.rejects(
                () => cancelBounty(ctx.prisma, claimedBounty.id, buyer.agent.id),
                InvalidBountyStateError,
              );
              break;
            case "authUnknown":
              await assert.rejects(
                () => authenticate(ctx.prisma, `unknown_${cfg.unknownKey}`),
                (err: unknown) =>
                  err instanceof DomainError && err instanceof AuthenticationError,
              );
              break;
          }

          const after = await snapshotDbState(ctx.prisma);
          assert.equal(after, before);
        },
      ),
      { numRuns: 100 },
    );
  });
});
