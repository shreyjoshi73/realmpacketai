import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as fc from "fast-check";
import {
  cancelBounty,
  getPublicVerificationKeyPem,
  grantDevCredits,
  postBounty,
  registerAgent,
  serializeReceiptPayload,
  signReceiptPayload,
  verifyReceipt,
  verifyReceiptSignature,
  type ReceiptKind,
} from "../src/index.js";
import {
  createIsolatedTestDb,
  type TestDbContext,
} from "./helpers.js";

describe("Property 5: Receipt signing round-trip and tamper detection", () => {
  let ctx: TestDbContext;

  before(async () => {
    ctx = await createIsolatedTestDb();
  });

  after(async () => {
    await ctx.cleanup();
  });

  it("verifies valid signatures and rejects any single-byte payload or signature mutation (>=100 runs)", () => {
    const publicKeyPem = getPublicVerificationKeyPem();

    fc.assert(
      fc.property(
        fc.record({
          amount: fc.integer({ min: 1, max: 1_000_000 }),
          bountyId: fc.string({ minLength: 1, maxLength: 32 }),
          buyerId: fc.string({ minLength: 1, maxLength: 32 }),
          kind: fc.constantFrom<ReceiptKind>("PAID", "REFUNDED"),
          sellerId: fc.option(fc.string({ minLength: 1, maxLength: 32 }), {
            nil: null,
          }),
          sequence: fc.integer({ min: 1, max: 1_000_000 }),
          sigByteIdx: fc.integer({ min: 0, max: 63 }),
          xorMask: fc.integer({ min: 1, max: 255 }),
          payloadCharOffset: fc.integer({ min: 0, max: 1000 }),
        }),
        (cfg) => {
          const canonical = serializeReceiptPayload({
            amount: cfg.amount,
            bountyId: cfg.bountyId,
            buyerId: cfg.buyerId,
            kind: cfg.kind,
            sellerId: cfg.sellerId,
            sequence: cfg.sequence,
          });
          const signature = signReceiptPayload(canonical);

          // Valid round-trip.
          assert.equal(
            verifyReceiptSignature(canonical, signature, publicKeyPem),
            true,
          );

          // Mutate one byte of signature -> must fail.
          const sigBytes = Buffer.from(signature, "base64");
          assert.equal(sigBytes.length, 64);
          sigBytes[cfg.sigByteIdx] = (sigBytes[cfg.sigByteIdx] ?? 0) ^ cfg.xorMask;
          assert.equal(
            verifyReceiptSignature(
              canonical,
              sigBytes.toString("base64"),
              publicKeyPem,
            ),
            false,
          );

          // Mutate one character of payload -> must fail.
          const idx = cfg.payloadCharOffset % canonical.length;
          const originalChar = canonical[idx]!;
          const replacement = originalChar === "X" ? "Y" : "X";
          const tamperedPayload =
            canonical.slice(0, idx) + replacement + canonical.slice(idx + 1);
          assert.notEqual(tamperedPayload, canonical);
          assert.equal(
            verifyReceiptSignature(tamperedPayload, signature, publicKeyPem),
            false,
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  it("assigns strictly increasing ledger sequence numbers across created receipts", async () => {
    const { agent: buyer } = await registerAgent(ctx.prisma, "p5-buyer", "BUYER", {
      spendCap: 10_000,
    });
    await grantDevCredits(ctx.prisma, buyer.id, 1000);

    const sequences: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const b = await postBounty(ctx.prisma, {
        buyerId: buyer.id,
        title: `seq-${i}`,
        repositoryUrl: "https://example.com/r",
        testCommand: "node test.js",
        testFiles: [],
        patch: "bug",
        reward: 10,
        maxAttempts: 1,
      });
      await cancelBounty(ctx.prisma, b.id, buyer.id);
      const r = await ctx.prisma.receipt.findFirstOrThrow({
        where: { bountyId: b.id },
      });
      const verified = await verifyReceipt(ctx.prisma, r.id, ctx.publicKeyPem);
      assert.equal(verified.valid, true);
      sequences.push(r.sequence);
    }

    for (let i = 1; i < sequences.length; i += 1) {
      assert.ok(sequences[i]! > sequences[i - 1]!);
    }
  });
});
