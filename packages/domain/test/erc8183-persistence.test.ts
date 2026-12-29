import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ValidationError,
  getErc8183AttestationByReasonHash,
  getErc8183Evidence,
  listErc8183Attestations,
  listErc8183Evidence,
  recordErc8183Attestation,
  upsertErc8183Evidence,
} from "../src/index.js";
import { createIsolatedTestDb } from "./helpers.js";

const CONTRACT_ADDR = "0x1111111111111111111111111111111111111111";
const DELIVERABLE_1 = `0x${"a".repeat(64)}`;
const DELIVERABLE_2 = `0x${"b".repeat(64)}`;
const REASON_1 = `0x${"1".repeat(64)}`;
const REASON_2 = `0x${"2".repeat(64)}`;
const TX_1 = `0x${"c".repeat(64)}`;
const TX_2 = `0x${"d".repeat(64)}`;

describe("ERC-8183 Prisma persistence helpers", () => {
  it("upserts, queries, and filters evidence and keeps attestations immutable", async () => {
    const ctx = await createIsolatedTestDb();
    try {
      // 1. Insert evidence with mixed-case contract address / hash.
      const created = await upsertErc8183Evidence(ctx.prisma, {
        chainId: 31337,
        contractAddress: CONTRACT_ADDR.toUpperCase().replace("0X", "0x"),
        jobId: "0",
        deliverableHash: DELIVERABLE_1.toUpperCase().replace("0X", "0x"),
        testCommand: "node test.js",
        baseFilesJson: JSON.stringify({ "a.js": "export const x = 1;" }),
        testFilesJson: JSON.stringify([]),
        fixPatchJson: JSON.stringify({ "a.js": "export const x = 2;" }),
      });
      assert.equal(created.contractAddress, CONTRACT_ADDR);
      assert.equal(created.deliverableHash, DELIVERABLE_1);

      // 2. Lookup is case-insensitive.
      const fetched = await getErc8183Evidence(ctx.prisma, {
        chainId: 31337,
        contractAddress: CONTRACT_ADDR.toUpperCase().replace("0X", "0x"),
        jobId: "0",
      });
      assert.ok(fetched);
      assert.equal(fetched.id, created.id);

      // 3. Upsert updates existing row rather than creating a duplicate.
      const updated = await upsertErc8183Evidence(ctx.prisma, {
        chainId: 31337,
        contractAddress: CONTRACT_ADDR,
        jobId: "0",
        deliverableHash: DELIVERABLE_2,
        testCommand: "node test-v2.js",
        baseFilesJson: JSON.stringify({ "a.js": "export const x = 1;" }),
        testFilesJson: JSON.stringify([]),
        fixPatchJson: JSON.stringify({ "a.js": "export const x = 3;" }),
      });
      assert.equal(updated.id, created.id);
      assert.equal(updated.deliverableHash, DELIVERABLE_2);
      assert.equal(updated.testCommand, "node test-v2.js");

      const allEvidence = await listErc8183Evidence(ctx.prisma, {
        chainId: 31337,
      });
      assert.equal(allEvidence.length, 1);

      // 4. Record two attestations and verify newest-first order.
      const att1 = await recordErc8183Attestation(ctx.prisma, {
        reasonHash: REASON_1,
        chainId: 31337,
        contractAddress: CONTRACT_ADDR,
        jobId: "0",
        deliverableHash: DELIVERABLE_1,
        outcome: "COMPLETE",
        txHash: TX_1,
        exitCode: 0,
        timedOut: false,
        durationMs: 42,
        bundleJson: JSON.stringify({ ok: true, id: 1 }),
      });

      // Small delay so SQLite timestamp ordering is strictly deterministic.
      await new Promise((r) => setTimeout(r, 15));

      const att2 = await recordErc8183Attestation(ctx.prisma, {
        reasonHash: REASON_2,
        chainId: 84532,
        contractAddress: CONTRACT_ADDR,
        jobId: "1",
        deliverableHash: DELIVERABLE_2,
        outcome: "REJECT",
        txHash: TX_2,
        exitCode: 1,
        timedOut: false,
        durationMs: 88,
        bundleJson: JSON.stringify({ ok: false, id: 2 }),
      });

      // Duplicate reasonHash stays immutable (original row returned).
      const duplicate = await recordErc8183Attestation(ctx.prisma, {
        reasonHash: REASON_1.toUpperCase().replace("0X", "0x"),
        chainId: 31337,
        contractAddress: CONTRACT_ADDR,
        jobId: "0",
        deliverableHash: DELIVERABLE_1,
        outcome: "REJECT",
        txHash: TX_2,
        exitCode: 99,
        timedOut: true,
        durationMs: 999,
        bundleJson: JSON.stringify({ tampered: true }),
      });
      assert.equal(duplicate.id, att1.id);
      assert.equal(duplicate.outcome, "COMPLETE");
      assert.equal(duplicate.exitCode, 0);

      const lookedUp = await getErc8183AttestationByReasonHash(
        ctx.prisma,
        REASON_2.toUpperCase().replace("0X", "0x"),
      );
      assert.ok(lookedUp);
      assert.equal(lookedUp.id, att2.id);

      const feed = await listErc8183Attestations(ctx.prisma);
      assert.equal(feed.length, 2);
      assert.equal(feed[0]?.id, att2.id);
      assert.equal(feed[1]?.id, att1.id);

      const filtered = await listErc8183Attestations(ctx.prisma, {
        chainId: 84532,
      });
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0]?.outcome, "REJECT");

      // 5. Validation guards reject malformed inputs.
      await assert.rejects(
        upsertErc8183Evidence(ctx.prisma, {
          chainId: 0,
          contractAddress: CONTRACT_ADDR,
          jobId: "0",
          deliverableHash: DELIVERABLE_1,
          testCommand: "node test.js",
          baseFilesJson: "{}",
          testFilesJson: "[]",
          fixPatchJson: "{}",
        }),
        ValidationError,
      );

      await assert.rejects(
        getErc8183AttestationByReasonHash(ctx.prisma, "not-a-hash"),
        ValidationError,
      );
    } finally {
      await ctx.cleanup();
    }
  });
});
