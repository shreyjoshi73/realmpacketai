import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  AgentNotFoundError,
  AuthenticationError,
  BountyNotFoundError,
  InsufficientBalanceOrCapError,
  InvalidBountyStateError,
  MaxAttemptsExceededError,
  NotBountyClaimantError,
  NotBountyOwnerError,
  ReceiptNotFoundError,
  SigningKeyError,
  ValidationError,
  authenticate,
  cancelBounty,
  claimBounty,
  evaluateAndSettle,
  getAgentProfile,
  getBountyStatus,
  getPublicVerificationKeyPem,
  grantDevCredits,
  hashApiKey,
  listOpenBounties,
  postBounty,
  registerAgent,
  serializeReceiptPayload,
  submitFix,
  verifyReceipt,
  verifyReceiptSignature,
  type EvaluationResult,
  type SandboxEvaluatorLike,
} from "../src/index.js";
import {
  assertCreditConservation,
  createIsolatedTestDb,
  snapshotDbState,
  type TestDbContext,
} from "./helpers.js";

function makeFakeEvaluator(
  fn: () => Promise<EvaluationResult>,
): SandboxEvaluatorLike {
  return { evaluate: async () => fn() };
}

describe("domain escrow ledger (isolated SQLite)", () => {
  let ctx: TestDbContext;

  beforeEach(async () => {
    ctx = await createIsolatedTestDb();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  it("registers agents with hashed keys, returns plaintext once, and authenticates safely", async () => {
    const buyerReg = await registerAgent(ctx.prisma, "buyer-alpha", "BUYER", {
      spendCap: 500,
    });
    const sellerReg = await registerAgent(ctx.prisma, "seller-beta", "SELLER");

    assert.ok(buyerReg.apiKey.startsWith("rp_"));
    assert.ok(sellerReg.apiKey.startsWith("rp_"));
    assert.notEqual(buyerReg.apiKey, sellerReg.apiKey);
    assert.equal("apiKeyHash" in buyerReg.agent, false);

    // Stored record contains only SHA-256 hash, never plaintext.
    const rawBuyer = await ctx.prisma.agent.findUniqueOrThrow({
      where: { id: buyerReg.agent.id },
    });
    assert.equal(rawBuyer.apiKeyHash, hashApiKey(buyerReg.apiKey));
    assert.notEqual(rawBuyer.apiKeyHash, buyerReg.apiKey);

    const authBuyer = await authenticate(ctx.prisma, buyerReg.apiKey);
    assert.deepEqual(authBuyer, {
      agentId: buyerReg.agent.id,
      role: "BUYER",
    });

    const authSeller = await authenticate(ctx.prisma, sellerReg.apiKey);
    assert.deepEqual(authSeller, {
      agentId: sellerReg.agent.id,
      role: "SELLER",
    });

    // Profile view never exposes key material.
    const profile = await getAgentProfile(ctx.prisma, buyerReg.agent.id);
    assert.equal("apiKeyHash" in profile, false);
    assert.equal("apiKey" in profile, false);
    assert.equal(profile.balance, 0);
    assert.equal(profile.spendCap, 500);
    assert.equal(profile.escrowedTotal, 0);
    assert.equal(profile.reputation, 0);

    // Reject unknown/empty/malformed keys with zero DB mutation.
    const before = await snapshotDbState(ctx.prisma);
    await assert.rejects(
      () => authenticate(ctx.prisma, "rp_unknown_key"),
      AuthenticationError,
    );
    await assert.rejects(() => authenticate(ctx.prisma, ""), AuthenticationError);
    await assert.rejects(
      () => authenticate(ctx.prisma, "   "),
      AuthenticationError,
    );
    assert.equal(await snapshotDbState(ctx.prisma), before);

    // Duplicate agent name rejected.
    await assert.rejects(
      () => registerAgent(ctx.prisma, "buyer-alpha", "BUYER"),
      ValidationError,
    );
    await assert.rejects(
      () => registerAgent(ctx.prisma, "bad-cap", "BUYER", { spendCap: -1 }),
      ValidationError,
    );
    await assert.rejects(
      () => registerAgent(ctx.prisma, "float-cap", "BUYER", { spendCap: 1.5 }),
      ValidationError,
    );
  });

  it("grants dev credits with explicit DEV_GRANT entries and validates inputs", async () => {
    const { agent } = await registerAgent(ctx.prisma, "buyer-1", "BUYER", {
      spendCap: 1000,
    });

    const updated = await grantDevCredits(ctx.prisma, agent.id, 300);
    assert.equal(updated.balance, 300);
    assert.equal("apiKeyHash" in updated, false);

    const entries = await ctx.prisma.ledgerEntry.findMany({
      orderBy: { sequence: "asc" },
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.kind, "DEV_GRANT");
    assert.equal(entries[0]?.agentId, agent.id);
    assert.equal(entries[0]?.bountyId, null);
    assert.equal(entries[0]?.amount, 300);
    assert.equal(entries[0]?.sequence, 1);

    await assertCreditConservation(ctx.prisma, 300);

    await assert.rejects(
      () => grantDevCredits(ctx.prisma, agent.id, 0),
      ValidationError,
    );
    await assert.rejects(
      () => grantDevCredits(ctx.prisma, agent.id, -50),
      ValidationError,
    );
    await assert.rejects(
      () => grantDevCredits(ctx.prisma, agent.id, 12.34),
      ValidationError,
    );
    await assert.rejects(
      () => grantDevCredits(ctx.prisma, "non-existent", 100),
      AgentNotFoundError,
    );
  });

  it("posts bounties atomically and rolls back fully on insufficient balance or spend cap", async () => {
    const { agent: buyer } = await registerAgent(ctx.prisma, "buyer-escrow", "BUYER", {
      spendCap: 150,
    });
    await grantDevCredits(ctx.prisma, buyer.id, 200);

    // Reward 250 > balance 200 (and > spendCap 150).
    const beforeReject1 = await snapshotDbState(ctx.prisma);
    await assert.rejects(
      () =>
        postBounty(ctx.prisma, {
          buyerId: buyer.id,
          title: "Too expensive",
          repositoryUrl: "https://example.com/repo",
          testCommand: "npm test",
          testFiles: ["test/a.test.ts"],
          patch: "diff",
          reward: 250,
          maxAttempts: 3,
        }),
      InsufficientBalanceOrCapError,
    );
    assert.equal(await snapshotDbState(ctx.prisma), beforeReject1);

    // Reward 160 <= balance 200, but > spendCap 150.
    await assert.rejects(
      () =>
        postBounty(ctx.prisma, {
          buyerId: buyer.id,
          title: "Over spend cap",
          repositoryUrl: "https://example.com/repo",
          testCommand: "npm test",
          testFiles: ["test/a.test.ts"],
          patch: "diff",
          reward: 160,
          maxAttempts: 3,
        }),
      InsufficientBalanceOrCapError,
    );
    assert.equal(await snapshotDbState(ctx.prisma), beforeReject1);

    // Valid post of reward 100 succeeds.
    const bounty = await postBounty(ctx.prisma, {
      buyerId: buyer.id,
      title: "Fix off-by-one",
      repositoryUrl: "https://example.com/repo",
      testCommand: "npm test",
      testFiles: ["test/math.test.ts"],
      patch: "buggy",
      reward: 100,
      maxAttempts: 2,
    });
    assert.equal(bounty.state, "OPEN");

    const profileAfter = await getAgentProfile(ctx.prisma, buyer.id);
    assert.equal(profileAfter.balance, 100);
    assert.equal(profileAfter.escrowedTotal, 100);

    const status = await getBountyStatus(ctx.prisma, bounty.id);
    assert.equal(status.state, "OPEN");
    assert.equal(status.escrowAmount, 100);
    assert.equal(status.escrowStatus, "ACTIVE");
    assert.equal(status.submissionCount, 0);
    assert.equal(status.claimantId, null);

    // Active hold consumes spend-cap headroom: remaining headroom is 50, balance is 100.
    const beforeReject2 = await snapshotDbState(ctx.prisma);
    await assert.rejects(
      () =>
        postBounty(ctx.prisma, {
          buyerId: buyer.id,
          title: "Exceeds remaining cap",
          repositoryUrl: "https://example.com/repo",
          testCommand: "npm test",
          testFiles: ["test/b.test.ts"],
          patch: "buggy",
          reward: 60,
          maxAttempts: 2,
        }),
      InsufficientBalanceOrCapError,
    );
    assert.equal(await snapshotDbState(ctx.prisma), beforeReject2);

    // Reject malformed integer reward.
    await assert.rejects(
      () =>
        postBounty(ctx.prisma, {
          buyerId: buyer.id,
          title: "Float reward",
          repositoryUrl: "https://example.com/repo",
          testCommand: "npm test",
          testFiles: [],
          patch: "",
          reward: 10.5,
          maxAttempts: 2,
        }),
      ValidationError,
    );

    await assertCreditConservation(ctx.prisma, 200);
    assert.equal((await listOpenBounties(ctx.prisma)).length, 1);

    const lockEntries = await ctx.prisma.ledgerEntry.findMany({
      where: { kind: "ESCROW_LOCK" },
    });
    assert.equal(lockEntries.length, 1);
    assert.equal(lockEntries[0]?.bountyId, bounty.id);
    assert.equal(lockEntries[0]?.amount, 100);
  });

  it("enforces single-claimant claiming and unclaimed buyer cancellation with signed refund receipt", async () => {
    const { agent: buyer } = await registerAgent(ctx.prisma, "buyer-cc", "BUYER", {
      spendCap: 500,
    });
    const { agent: otherBuyer } = await registerAgent(
      ctx.prisma,
      "buyer-other",
      "BUYER",
    );
    const { agent: seller1 } = await registerAgent(
      ctx.prisma,
      "seller-1",
      "SELLER",
    );
    const { agent: seller2 } = await registerAgent(
      ctx.prisma,
      "seller-2",
      "SELLER",
    );
    await grantDevCredits(ctx.prisma, buyer.id, 300);

    const bounty1 = await postBounty(ctx.prisma, {
      buyerId: buyer.id,
      title: "Claimable task",
      repositoryUrl: "https://example.com/repo",
      testCommand: "npm test",
      testFiles: [],
      patch: "bug",
      reward: 100,
      maxAttempts: 2,
    });

    const bounty2 = await postBounty(ctx.prisma, {
      buyerId: buyer.id,
      title: "Cancelable task",
      repositoryUrl: "https://example.com/repo",
      testCommand: "npm test",
      testFiles: [],
      patch: "bug",
      reward: 80,
      maxAttempts: 2,
    });

    // Claim bounty1.
    const claimed = await claimBounty(ctx.prisma, bounty1.id, seller1.id);
    assert.equal(claimed.state, "CLAIMED");

    // Second claim rejected without altering state.
    const afterClaim = await snapshotDbState(ctx.prisma);
    await assert.rejects(
      () => claimBounty(ctx.prisma, bounty1.id, seller2.id),
      InvalidBountyStateError,
    );
    assert.equal(await snapshotDbState(ctx.prisma), afterClaim);

    // Cannot cancel already-claimed bounty.
    await assert.rejects(
      () => cancelBounty(ctx.prisma, bounty1.id, buyer.id),
      InvalidBountyStateError,
    );

    // Cannot cancel another buyer's OPEN bounty.
    await assert.rejects(
      () => cancelBounty(ctx.prisma, bounty2.id, otherBuyer.id),
      NotBountyOwnerError,
    );

    // Buyer cancels unclaimed OPEN bounty2 -> REFUNDED + signed receipt.
    const cancelled = await cancelBounty(ctx.prisma, bounty2.id, buyer.id);
    assert.equal(cancelled.state, "REFUNDED");

    const buyerProfile = await getAgentProfile(ctx.prisma, buyer.id);
    assert.equal(buyerProfile.balance, 200);
    assert.equal(buyerProfile.escrowedTotal, 100);

    const receipts = await ctx.prisma.receipt.findMany({
      where: { bountyId: bounty2.id },
    });
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.kind, "REFUNDED");
    assert.equal(receipts[0]?.amount, 80);
    assert.equal(receipts[0]?.sellerId, null);

    const verification = await verifyReceipt(
      ctx.prisma,
      receipts[0]!.id,
      ctx.publicKeyPem,
    );
    assert.equal(verification.valid, true);

    // Terminal REFUNDED bounty rejects further claim, submit, and cancel.
    const afterCancel = await snapshotDbState(ctx.prisma);
    await assert.rejects(
      () => claimBounty(ctx.prisma, bounty2.id, seller1.id),
      InvalidBountyStateError,
    );
    await assert.rejects(
      () => submitFix(ctx.prisma, bounty2.id, seller1.id, "fix"),
      InvalidBountyStateError,
    );
    await assert.rejects(
      () => cancelBounty(ctx.prisma, bounty2.id, buyer.id),
      InvalidBountyStateError,
    );
    assert.equal(await snapshotDbState(ctx.prisma), afterCancel);

    await assertCreditConservation(ctx.prisma, 300);
    assert.deepEqual(
      (await listOpenBounties(ctx.prisma)).map((b) => b.id),
      [],
    );
  });

  it("validates submitFix authorization and state transitions, then settles PAID path with verified receipt", async () => {
    const { agent: buyer } = await registerAgent(ctx.prisma, "buyer-paid", "BUYER", {
      spendCap: 500,
    });
    const { agent: seller } = await registerAgent(
      ctx.prisma,
      "seller-paid",
      "SELLER",
    );
    const { agent: intruder } = await registerAgent(
      ctx.prisma,
      "seller-intruder",
      "SELLER",
    );
    await grantDevCredits(ctx.prisma, buyer.id, 250);

    const bounty = await postBounty(ctx.prisma, {
      buyerId: buyer.id,
      title: "Fix sum bug",
      repositoryUrl: "https://example.com/sum",
      testCommand: "node --test",
      testFiles: ["sum.test.js"],
      patch: "return a - b;",
      reward: 120,
      maxAttempts: 3,
    });

    // Cannot submit on OPEN bounty.
    await assert.rejects(
      () => submitFix(ctx.prisma, bounty.id, seller.id, "return a + b;"),
      InvalidBountyStateError,
    );

    await claimBounty(ctx.prisma, bounty.id, seller.id);

    // Non-claimant seller rejected.
    const afterClaim = await snapshotDbState(ctx.prisma);
    await assert.rejects(
      () => submitFix(ctx.prisma, bounty.id, intruder.id, "return a + b;"),
      NotBountyClaimantError,
    );
    assert.equal(await snapshotDbState(ctx.prisma), afterClaim);

    // Claiming seller submits fix.
    const sub = await submitFix(ctx.prisma, bounty.id, seller.id, "return a + b;");
    assert.equal(sub.attempt, 1);
    assert.equal(sub.status, "PENDING");
    assert.equal((await getBountyStatus(ctx.prisma, bounty.id)).state, "VERIFYING");

    // Cannot submit a second fix while VERIFYING.
    await assert.rejects(
      () => submitFix(ctx.prisma, bounty.id, seller.id, "other fix"),
      InvalidBountyStateError,
    );

    // Settle with passing evaluation.
    const settlement = await evaluateAndSettle(
      ctx.prisma,
      bounty.id,
      makeFakeEvaluator(async () => ({
        exitCode: 0,
        output: "all tests passed",
        durationMs: 42,
        timedOut: false,
        reason: "EXIT_ZERO",
      })),
    );

    assert.equal(settlement.state, "PAID");
    assert.equal(settlement.submission.status, "PASSED");
    assert.ok(settlement.receipt);

    const buyerAfter = await getAgentProfile(ctx.prisma, buyer.id);
    const sellerAfter = await getAgentProfile(ctx.prisma, seller.id);
    assert.equal(buyerAfter.balance, 130);
    assert.equal(buyerAfter.escrowedTotal, 0);
    assert.equal(sellerAfter.balance, 120);
    assert.equal(sellerAfter.reputation, 1);

    const evalLog = await ctx.prisma.evalLog.findUniqueOrThrow({
      where: { submissionId: sub.id },
    });
    assert.equal(evalLog.exitCode, 0);
    assert.equal(evalLog.durationMs, 42);
    assert.equal(evalLog.reason, "EXIT_ZERO");

    const verified = await verifyReceipt(
      ctx.prisma,
      settlement.receipt.id,
      getPublicVerificationKeyPem(),
    );
    assert.equal(verified.valid, true);
    assert.equal(verified.kind, "PAID");
    assert.equal(verified.sellerId, seller.id);

    // Terminal PAID bounty rejects further mutations.
    const afterPaid = await snapshotDbState(ctx.prisma);
    await assert.rejects(
      () => claimBounty(ctx.prisma, bounty.id, intruder.id),
      InvalidBountyStateError,
    );
    await assert.rejects(
      () => submitFix(ctx.prisma, bounty.id, seller.id, "late"),
      InvalidBountyStateError,
    );
    await assert.rejects(
      () => cancelBounty(ctx.prisma, bounty.id, buyer.id),
      InvalidBountyStateError,
    );
    await assert.rejects(
      () =>
        evaluateAndSettle(
          ctx.prisma,
          bounty.id,
          makeFakeEvaluator(async () => ({
            exitCode: 0,
            output: "",
            durationMs: 1,
            timedOut: false,
            reason: "EXIT_ZERO",
          })),
        ),
      InvalidBountyStateError,
    );
    assert.equal(await snapshotDbState(ctx.prisma), afterPaid);

    await assertCreditConservation(ctx.prisma, 250);
  });

  it("handles failed attempts, timeouts, retry-to-PASS, infra errors, and max-attempts REFUNDED", async () => {
    const { agent: buyer } = await registerAgent(ctx.prisma, "buyer-fail", "BUYER", {
      spendCap: 500,
    });
    const { agent: seller } = await registerAgent(
      ctx.prisma,
      "seller-fail",
      "SELLER",
    );
    await grantDevCredits(ctx.prisma, buyer.id, 300);

    // Bounty 1: fail attempt 1 (timeout), then succeed attempt 2.
    const b1 = await postBounty(ctx.prisma, {
      buyerId: buyer.id,
      title: "Timeout then pass",
      repositoryUrl: "https://example.com/repo",
      testCommand: "npm test",
      testFiles: [],
      patch: "bug",
      reward: 100,
      maxAttempts: 2,
    });
    await claimBounty(ctx.prisma, b1.id, seller.id);
    const s1 = await submitFix(ctx.prisma, b1.id, seller.id, "infinite loop");
    const r1 = await evaluateAndSettle(
      ctx.prisma,
      b1.id,
      makeFakeEvaluator(async () => ({
        exitCode: 124,
        output: "partial output before timeout",
        durationMs: 30_000,
        timedOut: true,
        reason: "TIMEOUT",
      })),
    );
    assert.equal(r1.state, "CLAIMED");
    assert.equal(r1.receipt, undefined);
    assert.equal(r1.submission.timedOut, true);
    assert.equal(r1.submission.output, "partial output before timeout");

    const log1 = await ctx.prisma.evalLog.findUniqueOrThrow({
      where: { submissionId: s1.id },
    });
    assert.equal(log1.reason, "TIMEOUT");

    // Attempt 2 passes (also exercises infra-error single retry!).
    await submitFix(ctx.prisma, b1.id, seller.id, "good fix");
    let calls = 0;
    const r2 = await evaluateAndSettle(
      ctx.prisma,
      b1.id,
      makeFakeEvaluator(async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("transient microVM error");
        }
        return {
          exitCode: 0,
          output: "ok",
          durationMs: 15,
          timedOut: false,
          reason: "EXIT_ZERO",
        };
      }),
    );
    assert.equal(calls, 2);
    assert.equal(r2.state, "PAID");
    assert.ok(r2.receipt);

    // Bounty 2: exhaust maxAttempts=2 via non-zero exit + persistent infra error -> REFUNDED.
    const b2 = await postBounty(ctx.prisma, {
      buyerId: buyer.id,
      title: "Always fails",
      repositoryUrl: "https://example.com/repo",
      testCommand: "npm test",
      testFiles: [],
      patch: "bug",
      reward: 90,
      maxAttempts: 2,
    });
    await claimBounty(ctx.prisma, b2.id, seller.id);
    await submitFix(ctx.prisma, b2.id, seller.id, "still broken");
    const f1 = await evaluateAndSettle(
      ctx.prisma,
      b2.id,
      makeFakeEvaluator(async () => ({
        exitCode: 1,
        output: "assertion failed",
        durationMs: 25,
        timedOut: false,
        reason: "EXIT_NONZERO",
      })),
    );
    assert.equal(f1.state, "CLAIMED");

    const f2Sub = await submitFix(ctx.prisma, b2.id, seller.id, "still broken 2");
    const f2 = await evaluateAndSettle(
      ctx.prisma,
      b2.id,
      makeFakeEvaluator(async () => {
        throw new Error("persistent infra failure");
      }),
    );
    assert.equal(f2.state, "REFUNDED");
    assert.ok(f2.receipt);
    assert.equal(f2.receipt.kind, "REFUNDED");
    assert.equal(f2.receipt.amount, 90);
    assert.ok(f2.receipt.sequence > r2.receipt.sequence);

    const log2 = await ctx.prisma.evalLog.findUniqueOrThrow({
      where: { submissionId: f2Sub.id },
    });
    assert.equal(log2.reason, "INFRA_ERROR");

    const buyerFinal = await getAgentProfile(ctx.prisma, buyer.id);
    const sellerFinal = await getAgentProfile(ctx.prisma, seller.id);
    assert.equal(buyerFinal.balance, 200);
    assert.equal(buyerFinal.escrowedTotal, 0);
    assert.equal(sellerFinal.balance, 100);
    assert.equal(sellerFinal.reputation, 1);

    await assertCreditConservation(ctx.prisma, 300);

    // Extra sanity: missing bounty/receipt throw typed errors.
    await assert.rejects(
      () => getBountyStatus(ctx.prisma, "missing-bounty"),
      BountyNotFoundError,
    );
    await assert.rejects(
      () => verifyReceipt(ctx.prisma, "missing-receipt"),
      ReceiptNotFoundError,
    );
  });

  it("detects receipt payload/signature/row tampering and rejects missing signing keys", async () => {
    const canonical = serializeReceiptPayload({
      sequence: 1,
      sellerId: "s1",
      kind: "PAID",
      buyerId: "b1",
      bountyId: "bn1",
      amount: 50,
    });
    assert.equal(
      canonical,
      '{"amount":50,"bountyId":"bn1","buyerId":"b1","kind":"PAID","sellerId":"s1","sequence":1}',
    );

    const { agent: buyer } = await registerAgent(ctx.prisma, "buyer-sig", "BUYER", {
      spendCap: 200,
    });
    await grantDevCredits(ctx.prisma, buyer.id, 100);
    const bounty = await postBounty(ctx.prisma, {
      buyerId: buyer.id,
      title: "Receipt tamper test",
      repositoryUrl: "https://example.com/repo",
      testCommand: "npm test",
      testFiles: [],
      patch: "bug",
      reward: 50,
      maxAttempts: 1,
    });
    await cancelBounty(ctx.prisma, bounty.id, buyer.id);
    const receipt = await ctx.prisma.receipt.findFirstOrThrow({
      where: { bountyId: bounty.id },
    });

    // Valid with matching public key, invalid with a different Ed25519 key.
    assert.equal(
      (await verifyReceipt(ctx.prisma, receipt.id, ctx.publicKeyPem)).valid,
      true,
    );
    const otherKey = generateKeyPairSync("ed25519").publicKey;
    assert.equal(
      verifyReceiptSignature(receipt.payload, receipt.signature, otherKey),
      false,
    );

    // Tamper signature -> invalid.
    const rawSig = Buffer.from(receipt.signature, "base64");
    rawSig[0] = (rawSig[0] ?? 0) ^ 0xff;
    await ctx.prisma.receipt.update({
      where: { id: receipt.id },
      data: { signature: rawSig.toString("base64") },
    });
    assert.equal(
      (await verifyReceipt(ctx.prisma, receipt.id, ctx.publicKeyPem)).valid,
      false,
    );

    // Restore signature, tamper payload -> invalid.
    await ctx.prisma.receipt.update({
      where: { id: receipt.id },
      data: {
        signature: receipt.signature,
        payload: receipt.payload.replace("50", "51"),
      },
    });
    assert.equal(
      (await verifyReceipt(ctx.prisma, receipt.id, ctx.publicKeyPem)).valid,
      false,
    );

    // Restore payload, tamper DB column -> invalid.
    await ctx.prisma.receipt.update({
      where: { id: receipt.id },
      data: {
        payload: receipt.payload,
        amount: 999,
      },
    });
    assert.equal(
      (await verifyReceipt(ctx.prisma, receipt.id, ctx.publicKeyPem)).valid,
      false,
    );

    // Missing signing key fails safely without leaking secret value.
    const saved = process.env.RECEIPT_SIGNING_PRIVATE_KEY;
    delete process.env.RECEIPT_SIGNING_PRIVATE_KEY;
    assert.throws(() => getPublicVerificationKeyPem(), SigningKeyError);

    process.env.RECEIPT_SIGNING_PRIVATE_KEY = "not-a-real-secret-value";
    assert.throws(
      () => getPublicVerificationKeyPem(),
      (err: unknown) => {
        assert.ok(err instanceof SigningKeyError);
        assert.equal(err.message.includes("not-a-real-secret-value"), false);
        return true;
      },
    );
    process.env.RECEIPT_SIGNING_PRIVATE_KEY = saved;
  });

  it("enforces maxAttempts rejection if submitFix is called past bounty.maxAttempts", async () => {
    const { agent: buyer } = await registerAgent(ctx.prisma, "buyer-max", "BUYER", {
      spendCap: 200,
    });
    const { agent: seller } = await registerAgent(
      ctx.prisma,
      "seller-max",
      "SELLER",
    );
    await grantDevCredits(ctx.prisma, buyer.id, 100);
    const bounty = await postBounty(ctx.prisma, {
      buyerId: buyer.id,
      title: "Single attempt",
      repositoryUrl: "https://example.com/repo",
      testCommand: "npm test",
      testFiles: [],
      patch: "bug",
      reward: 50,
      maxAttempts: 1,
    });
    await claimBounty(ctx.prisma, bounty.id, seller.id);

    // Pre-insert a FAILED attempt directly to verify submitFix enforces maxAttempts guard.
    await ctx.prisma.submission.create({
      data: {
        bountyId: bounty.id,
        sellerId: seller.id,
        fixPatch: "old",
        attempt: 1,
        status: "FAILED",
      },
    });

    await assert.rejects(
      () => submitFix(ctx.prisma, bounty.id, seller.id, "too many"),
      MaxAttemptsExceededError,
    );
  });
});
