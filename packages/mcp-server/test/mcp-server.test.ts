import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  PrismaClient,
  grantDevCredits,
  recordErc8183Attestation,
  registerAgent,
} from "@realm/domain";
import {
  buildAttestationBundle,
  computeDeliverableHash,
} from "@realm/erc8183-evaluator";
import { LocalRunnerEvaluator } from "@realm/sandbox";
import { MCP_TOOL_NAMES, createMcpServer } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOMAIN_ROOT = path.resolve(__dirname, "..", "..", "..", "domain");
const SCHEMA_PATH = path.join(DOMAIN_ROOT, "prisma", "schema.prisma");
const require = createRequire(import.meta.url);

function resolvePrismaCliEntrypoint(): string {
  const pkgJsonPath = require.resolve("prisma/package.json", {
    paths: [DOMAIN_ROOT],
  });
  return path.join(path.dirname(pkgJsonPath), "build", "index.js");
}

function parseToolJson(result: Awaited<ReturnType<Client["callTool"]>>) {
  const content = result.content as Array<{ type: string; text?: string }>;
  assert.ok(content.length > 0);
  const text = content[0]?.text;
  assert.equal(typeof text, "string");
  return JSON.parse(text!) as Record<string, unknown>;
}

describe("MCP server contract tests (InMemoryTransport + isolated SQLite)", () => {
  it("exposes all required tools, enforces auth/authz/validation, and completes the PAID loop without leaking secrets", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "realm-mcp-test-"));
    const dbPath = path.join(tempDir, "test.db");
    const databaseUrl = `file:${dbPath}`;

    execFileSync(
      process.execPath,
      [
        resolvePrismaCliEntrypoint(),
        "db",
        "push",
        "--skip-generate",
        "--accept-data-loss",
        "--schema",
        SCHEMA_PATH,
      ],
      {
        cwd: DOMAIN_ROOT,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        stdio: "pipe",
      },
    );

    const { privateKey } = generateKeyPairSync("ed25519");
    const privateKeyPem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const savedKey = process.env.RECEIPT_SIGNING_PRIVATE_KEY;
    process.env.RECEIPT_SIGNING_PRIVATE_KEY = privateKeyPem;

    const prisma = new PrismaClient({
      datasources: { db: { url: databaseUrl } },
    });
    await prisma.$connect();

    const server = createMcpServer({
      prisma,
      evaluator: new LocalRunnerEvaluator(),
    });
    const client = new Client({ name: "contract-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      // 1. Tool discovery inventory.
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [...MCP_TOOL_NAMES].sort());

      // Register agents and fund buyer.
      const buyer = await registerAgent(prisma, "mcp-buyer", "BUYER", {
        spendCap: 500,
      });
      const seller = await registerAgent(prisma, "mcp-seller", "SELLER");
      const intruder = await registerAgent(prisma, "mcp-intruder", "SELLER");
      await grantDevCredits(prisma, buyer.agent.id, 300);

      // 2. Authentication rejection on missing and unknown API keys.
      const unauthMissing = await client.callTool({
        name: "list_open_bounties",
        arguments: {},
      });
      assert.equal(unauthMissing.isError, true);
      assert.equal(
        (parseToolJson(unauthMissing).error as { code: string }).code,
        "UNAUTHENTICATED",
      );

      const unauthBad = await client.callTool({
        name: "post_bounty",
        arguments: {
          apiKey: "rp_invalid",
          title: "Should fail",
          repositoryUrl: "https://example.com/r",
          testCommand: "node test.js",
          reward: 100,
        },
      });
      assert.equal(unauthBad.isError, true);
      assert.equal(
        (parseToolJson(unauthBad).error as { code: string }).code,
        "UNAUTHENTICATED",
      );
      assert.equal(await prisma.bounty.count(), 0);

      // 3. Malformed input rejection (negative reward) before any ledger write.
      const malformed = await client.callTool({
        name: "post_bounty",
        arguments: {
          apiKey: buyer.apiKey,
          title: "Bad reward",
          repositoryUrl: "https://example.com/r",
          testCommand: "node test.js",
          reward: -50,
        },
      });
      assert.equal(malformed.isError, true);
      assert.equal(
        (parseToolJson(malformed).error as { code: string }).code,
        "VALIDATION_ERROR",
      );
      assert.equal(await prisma.bounty.count(), 0);

      // 4. post_bounty succeeds and returns bountyId + OPEN.
      const snapshot = JSON.stringify({
        "package.json": JSON.stringify({ name: "mcp-fix", type: "module" }),
        "add.js": "export const add = (a, b) => a - b;\n",
      });
      const testFile = JSON.stringify({
        path: "add.test.js",
        content:
          'import assert from "node:assert/strict";\nimport { add } from "./add.js";\nassert.equal(add(2, 3), 5);\nconsole.log("passed");\n',
      });

      const postedRes = await client.callTool({
        name: "post_bounty",
        arguments: {
          apiKey: buyer.apiKey,
          title: "Fix add function",
          repositoryUrl: "https://example.com/add",
          testCommand: "node add.test.js",
          testFiles: [testFile],
          patch: snapshot,
          reward: 120,
          maxAttempts: 2,
        },
      });
      assert.equal(postedRes.isError ?? false, false);
      const posted = parseToolJson(postedRes);
      assert.equal(posted.state, "OPEN");
      const bountyId = String(posted.bountyId);

      // 5. list_open_bounties shows the bounty with testCommand, patch, and testFiles.
      const openRes = await client.callTool({
        name: "list_open_bounties",
        arguments: { apiKey: seller.apiKey },
      });
      const openBody = parseToolJson(openRes);
      const openList = openBody.bounties as Array<Record<string, unknown>>;
      assert.equal(openList.length, 1);
      assert.equal(openList[0]?.testCommand, "node add.test.js");
      assert.equal(openList[0]?.patch, snapshot);
      assert.deepEqual(openList[0]?.testFiles, [testFile]);

      // 6. claim_bounty returns CLAIMED + claimantId.
      const claimedRes = await client.callTool({
        name: "claim_bounty",
        arguments: { apiKey: seller.apiKey, bountyId },
      });
      assert.equal(claimedRes.isError ?? false, false);
      const claimed = parseToolJson(claimedRes);
      assert.equal(claimed.state, "CLAIMED");
      assert.equal(claimed.claimantId, seller.agent.id);

      // 7. Non-claimant submit_fix rejected with NOT_BOUNTY_CLAIMANT.
      const intrudeRes = await client.callTool({
        name: "submit_fix",
        arguments: {
          apiKey: intruder.apiKey,
          bountyId,
          fixPatch: JSON.stringify({
            "add.js": "export const add = (a, b) => a + b;\n",
          }),
        },
      });
      assert.equal(intrudeRes.isError, true);
      assert.equal(
        (parseToolJson(intrudeRes).error as { code: string }).code,
        "NOT_BOUNTY_CLAIMANT",
      );

      // 8. Claiming seller submits passing fix -> PAID + signed receipt.
      const submitRes = await client.callTool({
        name: "submit_fix",
        arguments: {
          apiKey: seller.apiKey,
          bountyId,
          fixPatch: JSON.stringify({
            "add.js": "export const add = (a, b) => a + b;\n",
          }),
        },
      });
      assert.equal(submitRes.isError ?? false, false);
      const submitText = JSON.stringify(parseToolJson(submitRes));
      assert.equal(submitText.includes("BEGIN PRIVATE KEY"), false);
      const submitted = parseToolJson(submitRes);
      assert.equal(submitted.state, "PAID");
      const receipt = submitted.receipt as { id: string; kind: string };
      assert.equal(receipt.kind, "PAID");

      // 9. get_bounty_status & get_agent_profile & verify_receipt.
      const statusRes = await client.callTool({
        name: "get_bounty_status",
        arguments: { apiKey: buyer.apiKey, bountyId },
      });
      const status = parseToolJson(statusRes);
      assert.equal(status.state, "PAID");
      assert.equal(status.escrowAmount, 120);
      assert.equal(status.submissionCount, 1);
      assert.equal(status.claimantId, seller.agent.id);

      const profileRes = await client.callTool({
        name: "get_agent_profile",
        arguments: { apiKey: seller.apiKey },
      });
      const profile = parseToolJson(profileRes);
      assert.equal(profile.balance, 120);
      assert.equal(profile.reputation, 1);
      assert.equal("apiKeyHash" in profile, false);
      assert.equal("apiKey" in profile, false);

      const verifyRes = await client.callTool({
        name: "verify_receipt",
        arguments: { apiKey: buyer.apiKey, receiptId: receipt.id },
      });
      const verifyBody = parseToolJson(verifyRes);
      assert.equal(verifyBody.valid, true);
      assert.equal(
        typeof verifyBody.publicKeyPem === "string" &&
          verifyBody.publicKeyPem.includes("BEGIN PUBLIC KEY"),
        true,
      );
      assert.equal(JSON.stringify(verifyBody).includes("BEGIN PRIVATE KEY"), false);

      // 10. ERC-8183 tools: read-only discovery/audit work without apiKey,
      //     evidence registration requires valid apiKey.
      const infoRes = await client.callTool({
        name: "erc8183_evaluator_info",
        arguments: {},
      });
      assert.equal(infoRes.isError ?? false, false);
      const infoBody = parseToolJson(infoRes);
      assert.equal(infoBody.allowSelfEvaluation, false);
      assert.ok(
        typeof infoBody.ed25519PublicKeyPem === "string" &&
          infoBody.ed25519PublicKeyPem.includes("BEGIN PUBLIC KEY"),
      );
      assert.equal(JSON.stringify(infoBody).includes("BEGIN PRIVATE KEY"), false);
      const networks = infoBody.supportedNetworks as Array<{ chainId: number }>;
      assert.ok(networks.some((n) => n.chainId === 84532));

      const evContract = "0x3333333333333333333333333333333333333333";
      const evFixPatch = JSON.stringify({
        "add.js": "export const add = (a, b) => a + b;\n",
      });

      const unauthEvidence = await client.callTool({
        name: "erc8183_register_evidence",
        arguments: {
          chainId: 84532,
          contractAddress: evContract,
          jobId: "7",
          testCommand: "node add.test.js",
          baseFiles: { "add.js": "export const add = (a, b) => a - b;\n" },
          testFiles: [testFile],
          fixPatch: evFixPatch,
        },
      });
      assert.equal(unauthEvidence.isError, true);
      assert.equal(
        (parseToolJson(unauthEvidence).error as { code: string }).code,
        "UNAUTHENTICATED",
      );

      const regEvRes = await client.callTool({
        name: "erc8183_register_evidence",
        arguments: {
          apiKey: seller.apiKey,
          chainId: 84532,
          contractAddress: evContract,
          jobId: "7",
          testCommand: "node add.test.js",
          baseFiles: { "add.js": "export const add = (a, b) => a - b;\n" },
          testFiles: [testFile],
          fixPatch: evFixPatch,
        },
      });
      assert.equal(regEvRes.isError ?? false, false);
      const regEvBody = parseToolJson(regEvRes);
      const expectedDeliverableHash = computeDeliverableHash(evFixPatch);
      assert.equal(regEvBody.deliverableHash, expectedDeliverableHash);

      const bundle = buildAttestationBundle({
        chainId: 84532,
        contractAddress: evContract,
        jobId: "7",
        deliverableHash: expectedDeliverableHash,
        outcome: "COMPLETE",
        exitCode: 0,
        timedOut: false,
        durationMs: 25,
        stdout: "passed",
        stderr: "",
      });

      await recordErc8183Attestation(prisma, {
        reasonHash: bundle.reasonHash,
        chainId: 84532,
        contractAddress: evContract,
        jobId: "7",
        deliverableHash: expectedDeliverableHash,
        outcome: "COMPLETE",
        txHash: `0x${"a".repeat(64)}`,
        exitCode: 0,
        timedOut: false,
        durationMs: 25,
        bundleJson: JSON.stringify(bundle),
      });

      // Verify attestation without API key.
      const verifyAttRes = await client.callTool({
        name: "erc8183_verify_attestation",
        arguments: { reasonHash: bundle.reasonHash },
      });
      assert.equal(verifyAttRes.isError ?? false, false);
      const verifyAttBody = parseToolJson(verifyAttRes);
      assert.equal(verifyAttBody.found, true);
      const verification = verifyAttBody.verification as {
        signatureValid: boolean;
        reasonHashMatches: boolean;
        verified: boolean;
      };
      assert.equal(verification.signatureValid, true);
      assert.equal(verification.reasonHashMatches, true);
      assert.equal(verification.verified, true);
      assert.equal(JSON.stringify(verifyAttBody).includes("BEGIN PRIVATE KEY"), false);

      // Unknown reasonHash returns found: false, verified: false without requiring apiKey.
      const missingAttRes = await client.callTool({
        name: "erc8183_verify_attestation",
        arguments: { reasonHash: `0x${"e".repeat(64)}` },
      });
      assert.equal(missingAttRes.isError ?? false, false);
      const missingAttBody = parseToolJson(missingAttRes);
      assert.equal(missingAttBody.found, false);
      assert.equal(
        (missingAttBody.verification as { verified: boolean }).verified,
        false,
      );
    } finally {
      await client.close();
      await server.close();
      await prisma.$disconnect();
      if (savedKey === undefined) delete process.env.RECEIPT_SIGNING_PRIVATE_KEY;
      else process.env.RECEIPT_SIGNING_PRIVATE_KEY = savedKey;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
