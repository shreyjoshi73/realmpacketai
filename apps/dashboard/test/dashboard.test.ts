import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_ROOT = path.resolve(__dirname, "..");
const DOMAIN_ROOT = path.resolve(DASHBOARD_ROOT, "..", "..", "packages", "domain");
const SCHEMA_PATH = path.join(DOMAIN_ROOT, "prisma", "schema.prisma");
const require = createRequire(import.meta.url);

function resolveBinEntrypoint(pkg: string, relEntry: string, fromDir: string): string {
  const pkgJsonPath = require.resolve(`${pkg}/package.json`, { paths: [fromDir] });
  return path.join(path.dirname(pkgJsonPath), relEntry);
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Failed to allocate free port")));
      }
    });
    srv.on("error", reject);
  });
}

async function waitForServer(
  baseUrl: string,
  probePath = "/api/escrow",
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}${probePath}`);
      if (res.ok) {
        return;
      }
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Dashboard server did not become ready at ${baseUrl}${probePath}`);
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already dead process.
      }
      resolve();
    }, 3_000);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

describe("Next.js Dashboard SSR & REST API contract tests", () => {
  it("serves REST API parity, rejects bad auth/authz/input, renders seeded UI pages, and returns 404 for unknown IDs", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "realm-dashboard-test-"));
    const dbPath = path.join(tempDir, "test.db");
    const databaseUrl = `file:${dbPath}`;

    execFileSync(
      process.execPath,
      [
        resolveBinEntrypoint("prisma", "build/index.js", DOMAIN_ROOT),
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

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const nextBin = resolveBinEntrypoint("next", "dist/bin/next", DASHBOARD_ROOT);

    const server = spawn(
      process.execPath,
      [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)],
      {
        cwd: DASHBOARD_ROOT,
        env: {
          ...process.env,
          DATABASE_URL: databaseUrl,
          RECEIPT_SIGNING_PRIVATE_KEY: privateKeyPem,
          SANDBOX_DRIVER: "local",
          E2B_API_KEY: "",
          ERC8183_EVALUATOR_PRIVATE_KEY: "",
          NODE_ENV: "production",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stderrLog = "";
    server.stderr?.on("data", (chunk: Buffer) => {
      stderrLog += chunk.toString("utf8");
    });

    try {
      await waitForServer(baseUrl);

      // 1. Register buyer, seller, and intruder via REST /api/agents.
      const regBuyerRes = await fetch(`${baseUrl}/api/agents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "web-buyer", role: "BUYER", spendCap: 500 }),
      });
      assert.equal(regBuyerRes.status, 201);
      const buyerReg = (await regBuyerRes.json()) as {
        agent: { id: string; name: string };
        apiKey: string;
      };
      assert.ok(buyerReg.apiKey.startsWith("rp_"));
      assert.equal("apiKeyHash" in buyerReg.agent, false);

      const regSellerRes = await fetch(`${baseUrl}/api/agents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "web-seller", role: "SELLER" }),
      });
      assert.equal(regSellerRes.status, 201);
      const sellerReg = (await regSellerRes.json()) as {
        agent: { id: string };
        apiKey: string;
      };

      const regIntruderRes = await fetch(`${baseUrl}/api/agents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "web-intruder", role: "SELLER" }),
      });
      assert.equal(regIntruderRes.status, 201);
      const intruderReg = (await regIntruderRes.json()) as {
        agent: { id: string };
        apiKey: string;
      };

      // 2. Grant dev credits via /api/agents/[id]/grant -> DEV_GRANT.
      const grantRes = await fetch(`${baseUrl}/api/agents/${buyerReg.agent.id}/grant`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount: 400 }),
      });
      assert.equal(grantRes.status, 200);
      const grantBody = (await grantRes.json()) as { agent: { balance: number } };
      assert.equal(grantBody.agent.balance, 400);

      // 3. Reject unauthenticated & malformed bounty requests.
      const unauthRes = await fetch(`${baseUrl}/api/bounties`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "No key",
          repositoryUrl: "https://example.com/r",
          testCommand: "node test.js",
          reward: 100,
        }),
      });
      assert.equal(unauthRes.status, 401);
      const unauthBody = (await unauthRes.json()) as { error: { code: string } };
      assert.equal(unauthBody.error.code, "UNAUTHENTICATED");

      const badInputRes = await fetch(`${baseUrl}/api/bounties`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${buyerReg.apiKey}`,
        },
        body: JSON.stringify({
          title: "Bad reward",
          repositoryUrl: "https://example.com/r",
          testCommand: "node test.js",
          reward: -10,
        }),
      });
      assert.equal(badInputRes.status, 400);
      const badInputBody = (await badInputRes.json()) as { error: { code: string } };
      assert.equal(badInputBody.error.code, "VALIDATION_ERROR");

      // 4. Post a real runnable bounty via REST.
      const snapshot = JSON.stringify({
        "package.json": JSON.stringify({ name: "web-fix", type: "module" }),
        "calc.js": "export const mul = (a, b) => a + b;\n",
      });
      const testFile = JSON.stringify({
        path: "calc.test.js",
        content:
          'import assert from "node:assert/strict";\nimport { mul } from "./calc.js";\nassert.equal(mul(3, 4), 12);\nconsole.log("calc-ok");\n',
      });

      const postRes = await fetch(`${baseUrl}/api/bounties`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${buyerReg.apiKey}`,
        },
        body: JSON.stringify({
          title: "Fix multiply bug",
          repositoryUrl: "https://example.com/calc",
          testCommand: "node calc.test.js",
          testFiles: [testFile],
          patch: snapshot,
          reward: 150,
          maxAttempts: 2,
        }),
      });
      assert.equal(postRes.status, 201);
      const posted = (await postRes.json()) as { bountyId: string; state: string };
      assert.equal(posted.state, "OPEN");

      // 5. Claim, reject non-claimant submit (403), then submit passing fix -> PAID.
      const claimRes = await fetch(`${baseUrl}/api/bounties/${posted.bountyId}/claim`, {
        method: "POST",
        headers: { "x-api-key": sellerReg.apiKey },
      });
      assert.equal(claimRes.status, 200);
      const claimBody = (await claimRes.json()) as { state: string; claimantId: string };
      assert.equal(claimBody.state, "CLAIMED");
      assert.equal(claimBody.claimantId, sellerReg.agent.id);

      const intrudeRes = await fetch(`${baseUrl}/api/bounties/${posted.bountyId}/submit`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${intruderReg.apiKey}`,
        },
        body: JSON.stringify({
          fixPatch: JSON.stringify({ "calc.js": "export const mul = (a, b) => a * b;\n" }),
        }),
      });
      assert.equal(intrudeRes.status, 403);
      const intrudeBody = (await intrudeRes.json()) as { error: { code: string } };
      assert.equal(intrudeBody.error.code, "NOT_BOUNTY_CLAIMANT");

      const submitRes = await fetch(`${baseUrl}/api/bounties/${posted.bountyId}/submit`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${sellerReg.apiKey}`,
        },
        body: JSON.stringify({
          fixPatch: JSON.stringify({ "calc.js": "export const mul = (a, b) => a * b;\n" }),
        }),
      });
      assert.equal(submitRes.status, 200);
      const submitBody = (await submitRes.json()) as {
        state: string;
        receipt: { id: string; kind: string };
      };
      assert.equal(submitBody.state, "PAID");
      assert.equal(submitBody.receipt.kind, "PAID");

      // 6. Verify receipt, /api/agents/me, /api/escrow, /api/eval-logs (zero key leakage!).
      const verifyRes = await fetch(
        `${baseUrl}/api/receipts/${submitBody.receipt.id}/verify`,
      );
      assert.equal(verifyRes.status, 200);
      const verifyText = await verifyRes.text();
      assert.equal(verifyText.includes("BEGIN PRIVATE KEY"), false);
      const verifyBody = JSON.parse(verifyText) as { valid: boolean };
      assert.equal(verifyBody.valid, true);

      const meRes = await fetch(`${baseUrl}/api/agents/me`, {
        headers: { authorization: `Bearer ${sellerReg.apiKey}` },
      });
      assert.equal(meRes.status, 200);
      const meText = await meRes.text();
      assert.equal(meText.includes("apiKeyHash"), false);
      assert.equal(meText.includes(sellerReg.apiKey), false);
      const meBody = JSON.parse(meText) as { balance: number; reputation: number };
      assert.equal(meBody.balance, 150);
      assert.equal(meBody.reputation, 1);

      const escrowRes = await fetch(`${baseUrl}/api/escrow`);
      assert.equal(escrowRes.status, 200);
      const escrowBody = (await escrowRes.json()) as {
        summary: { conserved: boolean; totalDevGrants: number };
        entries: Array<{ kind: string }>;
      };
      assert.equal(escrowBody.summary.conserved, true);
      assert.equal(escrowBody.summary.totalDevGrants, 400);
      assert.ok(escrowBody.entries.some((e) => e.kind === "DEV_GRANT"));
      assert.ok(escrowBody.entries.some((e) => e.kind === "ESCROW_LOCK"));
      assert.ok(escrowBody.entries.some((e) => e.kind === "ESCROW_RELEASE"));

      const logsRes = await fetch(`${baseUrl}/api/eval-logs`);
      assert.equal(logsRes.status, 200);
      const logsBody = (await logsRes.json()) as {
        logs: Array<{ exitCode: number; reason: string; output: string }>;
      };
      assert.equal(logsBody.logs.length, 1);
      assert.equal(logsBody.logs[0]?.exitCode, 0);
      assert.equal(logsBody.logs[0]?.reason, "EXIT_ZERO");
      assert.match(logsBody.logs[0]?.output ?? "", /calc-ok/);

      // 7. Also verify cancel endpoint on an unclaimed OPEN bounty.
      const openPostRes = await fetch(`${baseUrl}/api/bounties`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${buyerReg.apiKey}`,
        },
        body: JSON.stringify({
          title: "Cancel me",
          repositoryUrl: "https://example.com/cancel",
          testCommand: "node test.js",
          reward: 50,
        }),
      });
      const openPosted = (await openPostRes.json()) as { bountyId: string };
      const cancelRes = await fetch(`${baseUrl}/api/bounties/${openPosted.bountyId}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${buyerReg.apiKey}` },
      });
      assert.equal(cancelRes.status, 200);
      const cancelBody = (await cancelRes.json()) as { state: string };
      assert.equal(cancelBody.state, "REFUNDED");

      // 8. Verify SSR HTML pages render seeded data without leaking secrets.
      const homeHtml = await (await fetch(`${baseUrl}/`)).text();
      assert.match(homeHtml, /Fix multiply bug/);
      assert.match(homeHtml, /PAID/);
      assert.match(homeHtml, /REFUNDED/);
      assert.equal(homeHtml.includes(buyerReg.apiKey), false);
      assert.equal(homeHtml.includes("BEGIN PRIVATE KEY"), false);

      const agentsHtml = await (await fetch(`${baseUrl}/agents`)).text();
      const sellerIdx = agentsHtml.indexOf("web-seller");
      const buyerIdx = agentsHtml.indexOf("web-buyer");
      assert.ok(sellerIdx > -1 && buyerIdx > -1);
      // Reputation leaderboard ordering: web-seller (rep 1) appears before web-buyer (rep 0).
      assert.ok(sellerIdx < buyerIdx);
      assert.equal(agentsHtml.includes("apiKeyHash"), false);

      const escrowHtml = await (await fetch(`${baseUrl}/escrow`)).text();
      assert.match(escrowHtml, /DEV_GRANT/);
      assert.match(escrowHtml, /CONSERVED/);

      const devHtml = await (await fetch(`${baseUrl}/dev`)).text();
      assert.match(devHtml, /Register Agent/);
      assert.match(devHtml, /Grant Virtual Credits/);
      assert.match(devHtml, /calc-ok/);

      const bountyDetailRes = await fetch(`${baseUrl}/bounties/${posted.bountyId}`);
      assert.equal(bountyDetailRes.status, 200);
      const bountyDetailHtml = await bountyDetailRes.text();
      assert.match(bountyDetailHtml, /SIGNATURE VALID/);
      assert.equal(bountyDetailHtml.includes("BEGIN PRIVATE KEY"), false);

      const agentDetailRes = await fetch(`${baseUrl}/agents/${sellerReg.agent.id}`);
      assert.equal(agentDetailRes.status, 200);
      assert.match(await agentDetailRes.text(), /web-seller/);

      // 9. Verify 404 not-found states on unknown bounty and agent routes.
      const missingBountyPage = await fetch(`${baseUrl}/bounties/unknown-id-123`);
      assert.equal(missingBountyPage.status, 404);
      assert.match(await missingBountyPage.text(), /Resource does not exist|404/);

      const missingAgentPage = await fetch(`${baseUrl}/agents/unknown-id-123`);
      assert.equal(missingAgentPage.status, 404);

      const missingBountyApi = await fetch(`${baseUrl}/api/bounties/unknown-id-123`);
      assert.equal(missingBountyApi.status, 404);
      const missingAgentApi = await fetch(`${baseUrl}/api/agents/unknown-id-123`);
      assert.equal(missingAgentApi.status, 404);

      // 10. ERC-8183 REST API, local EVM demo-run, verification, and /erc8183 SSR page.
      const infoRes = await fetch(`${baseUrl}/api/erc8183/info`);
      assert.equal(infoRes.status, 200);
      const infoText = await infoRes.text();
      assert.equal(infoText.includes("BEGIN PRIVATE KEY"), false);
      const infoBody = JSON.parse(infoText) as {
        evaluatorAddress: string | null;
        ed25519PublicKeyPem: string | null;
        allowSelfEvaluation: boolean;
        sandboxDriver: string;
        supportedNetworks: Array<{ chainId: number; name: string }>;
      };
      assert.equal(infoBody.evaluatorAddress, null);
      assert.ok(infoBody.ed25519PublicKeyPem?.includes("BEGIN PUBLIC KEY"));
      assert.equal(infoBody.allowSelfEvaluation, false);
      assert.equal(infoBody.sandboxDriver, "local");
      assert.ok(infoBody.supportedNetworks.some((n) => n.chainId === 84532));

      const evContract = "0x2222222222222222222222222222222222222222";
      const evPatch = JSON.stringify({ "index.js": "export const ok = true;\n" });
      const evPostRes = await fetch(`${baseUrl}/api/erc8183/evidence`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chainId: 84532,
          contractAddress: evContract,
          jobId: "42",
          testCommand: "node test.js",
          baseFiles: { "index.js": "export const ok = false;\n" },
          testFiles: [{ path: "test.js", content: "console.log('ok');" }],
          fixPatch: evPatch,
        }),
      });
      assert.equal(evPostRes.status, 201);
      const evPosted = (await evPostRes.json()) as {
        deliverableHash: string;
        evidence: { id: string; jobId: string; chainId: number };
      };
      assert.match(evPosted.deliverableHash, /^0x[0-9a-f]{64}$/);
      assert.equal(evPosted.evidence.jobId, "42");

      const evListRes = await fetch(
        `${baseUrl}/api/erc8183/evidence?chainId=84532&contractAddress=${evContract}&jobId=42`,
      );
      assert.equal(evListRes.status, 200);
      const evListBody = (await evListRes.json()) as {
        evidence: Array<{ deliverableHash: string }>;
      };
      assert.equal(evListBody.evidence.length, 1);
      assert.equal(evListBody.evidence[0]?.deliverableHash, evPosted.deliverableHash);

      const demoRes = await fetch(`${baseUrl}/api/erc8183/demo-run`, {
        method: "POST",
      });
      assert.equal(demoRes.status, 200);
      const demoText = await demoRes.text();
      assert.equal(demoText.includes("BEGIN PRIVATE KEY"), false);
      const demoBody = JSON.parse(demoText) as {
        chainId: number;
        escrowAddress: string;
        runs: Array<{
          outcome: string;
          reasonHash: string;
          txHash: string;
          jobId: string;
        }>;
      };
      assert.equal(demoBody.chainId, 31337);
      assert.equal(demoBody.runs.length, 2);
      assert.ok(demoBody.runs.some((r) => r.outcome === "COMPLETE"));
      assert.ok(demoBody.runs.some((r) => r.outcome === "REJECT"));

      const attListRes = await fetch(`${baseUrl}/api/erc8183/attestations`);
      assert.equal(attListRes.status, 200);
      const attListBody = (await attListRes.json()) as {
        attestations: Array<{ reasonHash: string; outcome: string }>;
      };
      assert.equal(attListBody.attestations.length, 2);

      const firstReasonHash = demoBody.runs[0]!.reasonHash;
      const attVerifyRes = await fetch(
        `${baseUrl}/api/erc8183/attestations/${firstReasonHash}`,
      );
      assert.equal(attVerifyRes.status, 200);
      const attVerifyText = await attVerifyRes.text();
      assert.equal(attVerifyText.includes("BEGIN PRIVATE KEY"), false);
      const attVerifyBody = JSON.parse(attVerifyText) as {
        verification: {
          signatureValid: boolean;
          reasonHashMatches: boolean;
          verified: boolean;
        };
        bundle: { reasonHash: string };
      };
      assert.equal(attVerifyBody.verification.signatureValid, true);
      assert.equal(attVerifyBody.verification.reasonHashMatches, true);
      assert.equal(attVerifyBody.verification.verified, true);
      assert.equal(attVerifyBody.bundle.reasonHash.toLowerCase(), firstReasonHash.toLowerCase());

      const missingAttRes = await fetch(
        `${baseUrl}/api/erc8183/attestations/0x${"f".repeat(64)}`,
      );
      assert.equal(missingAttRes.status, 404);

      const erc8183Html = await (await fetch(`${baseUrl}/erc8183`)).text();
      assert.match(erc8183Html, /ERC-8183/);
      assert.match(erc8183Html, /Self-Grading: Blocked/);
      assert.match(erc8183Html, /COMPLETE/);
      assert.match(erc8183Html, /REJECT/);
      assert.match(erc8183Html, /Set ERC8183_EVALUATOR_PRIVATE_KEY for live chain/);
      assert.equal(erc8183Html.includes("BEGIN PRIVATE KEY"), false);
      assert.match(homeHtml, /href="\/erc8183"/);
    } finally {
      await stopProcess(server);
      if (stderrLog.trim().length > 0) {
        process.stderr.write(stderrLog);
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("serves read-only PUBLIC_VERIFIER_MODE with zero database/secrets, live Ed25519 verification, and 403 on mutations", async () => {
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const nextBin = resolveBinEntrypoint("next", "dist/bin/next", DASHBOARD_ROOT);

    const server = spawn(
      process.execPath,
      [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)],
      {
        cwd: DASHBOARD_ROOT,
        env: {
          ...process.env,
          PUBLIC_VERIFIER_MODE: "true",
          DATABASE_URL: "",
          RECEIPT_SIGNING_PRIVATE_KEY: "",
          SANDBOX_DRIVER: "local",
          E2B_API_KEY: "",
          ERC8183_EVALUATOR_PRIVATE_KEY: "",
          NODE_ENV: "production",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stderrLog = "";
    server.stderr?.on("data", (chunk: Buffer) => {
      stderrLog += chunk.toString("utf8");
    });

    try {
      await waitForServer(baseUrl, "/api/erc8183/info");

      // 1. Public evaluator info contains zero private key material.
      const infoRes = await fetch(`${baseUrl}/api/erc8183/info`);
      assert.equal(infoRes.status, 200);
      const infoText = await infoRes.text();
      assert.equal(infoText.includes("BEGIN PRIVATE KEY"), false);
      const infoBody = JSON.parse(infoText) as {
        evaluatorAddress: string | null;
        ed25519PublicKeyPem: string | null;
        allowSelfEvaluation: boolean;
        sandboxDriver: string;
      };
      assert.equal(
        infoBody.evaluatorAddress,
        "0x36Aebcf130d82FaF4A2D40186d961ad1e33eC2cF",
      );
      assert.ok(infoBody.ed25519PublicKeyPem?.includes("BEGIN PUBLIC KEY"));
      assert.equal(infoBody.allowSelfEvaluation, false);
      assert.equal(infoBody.sandboxDriver, "e2b");

      // 2. All 3 Base Sepolia attestations returned from bundled snapshot.
      const attListRes = await fetch(`${baseUrl}/api/erc8183/attestations`);
      assert.equal(attListRes.status, 200);
      const attListBody = (await attListRes.json()) as {
        attestations: Array<{
          jobId: string;
          chainId: number;
          outcome: string;
          reasonHash: string;
          durationMs: number;
        }>;
      };
      assert.equal(attListBody.attestations.length, 3);
      assert.ok(attListBody.attestations.every((a) => a.chainId === 84532));

      const job1 = attListBody.attestations.find((a) => a.jobId === "1");
      const job2 = attListBody.attestations.find((a) => a.jobId === "2");
      const job3 = attListBody.attestations.find((a) => a.jobId === "3");
      assert.ok(job1 && job1.outcome === "COMPLETE");
      assert.ok(job2 && job2.outcome === "REJECT");
      assert.ok(job3 && job3.outcome === "REJECT" && job3.durationMs === 0);

      // 3. Live Ed25519 signature + canonical reasonHash verification for Job #1 and Job #3.
      for (const target of [job1, job3]) {
        const verifyRes = await fetch(
          `${baseUrl}/api/erc8183/attestations/${target.reasonHash}`,
        );
        assert.equal(verifyRes.status, 200);
        const verifyText = await verifyRes.text();
        assert.equal(verifyText.includes("BEGIN PRIVATE KEY"), false);
        const verifyBody = JSON.parse(verifyText) as {
          attestation: { jobId: string; reasonHash: string };
          verification: {
            signatureValid: boolean;
            reasonHashMatches: boolean;
            verified: boolean;
            matchesServerKey: boolean;
          };
        };
        assert.equal(verifyBody.attestation.jobId, target.jobId);
        assert.equal(verifyBody.verification.signatureValid, true);
        assert.equal(verifyBody.verification.reasonHashMatches, true);
        assert.equal(verifyBody.verification.verified, true);
        assert.equal(verifyBody.verification.matchesServerKey, true);
      }

      // 4. Unknown reasonHash returns 404.
      const missingRes = await fetch(
        `${baseUrl}/api/erc8183/attestations/0x${"a".repeat(64)}`,
      );
      assert.equal(missingRes.status, 404);

      // 5. Mutating endpoints return 403.
      const demoRunRes = await fetch(`${baseUrl}/api/erc8183/demo-run`, {
        method: "POST",
      });
      assert.equal(demoRunRes.status, 403);
      assert.deepEqual(await demoRunRes.json(), {
        error: "Disabled in read-only public verifier mode",
      });

      const evidencePostRes = await fetch(`${baseUrl}/api/erc8183/evidence`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(evidencePostRes.status, 403);
      assert.deepEqual(await evidencePostRes.json(), {
        error: "Disabled in read-only public verifier mode",
      });

      const evidenceGetRes = await fetch(`${baseUrl}/api/erc8183/evidence`);
      assert.equal(evidenceGetRes.status, 403);

      // 6. Visiting / redirects to /erc8183.
      const rootRes = await fetch(`${baseUrl}/`, { redirect: "manual" });
      assert.ok(rootRes.status >= 300 && rootRes.status < 400);
      assert.match(rootRes.headers.get("location") ?? "", /\/erc8183$/);

      // 7. /erc8183 shows read-only badge, hides local demo button and non-ERC8183 nav links.
      const erc8183Res = await fetch(`${baseUrl}/erc8183`);
      assert.equal(erc8183Res.status, 200);
      const html = await erc8183Res.text();
      assert.match(html, /Public Read-Only Verifier/);
      assert.match(html, /Base Sepolia/);
      assert.equal(html.includes("Run Local EVM ERC-8183 Demo"), false);
      assert.equal(html.includes("Dev Panel"), false);
      assert.equal(html.includes("href=\"/escrow\""), false);
      assert.equal(html.includes("href=\"/agents\""), false);
      assert.match(html, /href="\/erc8183"/);
      assert.match(html, /sepolia\.basescan\.org\/tx\/0xac7cd28bd88128f2d2b5de899228a51e60577112098114010fa25bee00f9123a/);
      assert.equal(html.includes("BEGIN PRIVATE KEY"), false);

      // 8. Stateless Streamable HTTP MCP endpoint (/api/mcp).
      const mcpOptionsRes = await fetch(`${baseUrl}/api/mcp`, {
        method: "OPTIONS",
      });
      assert.equal(mcpOptionsRes.status, 204);
      assert.equal(
        mcpOptionsRes.headers.get("access-control-allow-origin"),
        "*",
      );
      assert.match(
        mcpOptionsRes.headers.get("access-control-allow-headers") ?? "",
        /MCP-Protocol-Version/,
      );

      const mcpGetRes = await fetch(`${baseUrl}/api/mcp`);
      assert.equal(mcpGetRes.status, 200);
      assert.equal(mcpGetRes.headers.get("access-control-allow-origin"), "*");
      const mcpMeta = (await mcpGetRes.json()) as {
        transport: string;
        readOnly: boolean;
        tools: Array<{ name: string }>;
      };
      assert.equal(mcpMeta.transport, "streamable-http");
      assert.equal(mcpMeta.readOnly, true);
      assert.equal(mcpMeta.tools.length, 4);

      const mcpInitRes = await fetch(`${baseUrl}/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test-client", version: "1.0.0" },
          },
        }),
      });
      assert.equal(mcpInitRes.status, 200);
      assert.equal(mcpInitRes.headers.get("access-control-allow-origin"), "*");
      const mcpInitBody = (await mcpInitRes.json()) as {
        jsonrpc: string;
        id: number;
        result: {
          protocolVersion: string;
          serverInfo: { name: string };
          capabilities: { tools: { listChanged: boolean } };
        };
      };
      assert.equal(mcpInitBody.jsonrpc, "2.0");
      assert.equal(mcpInitBody.id, 1);
      assert.equal(mcpInitBody.result.protocolVersion, "2025-03-26");
      assert.equal(
        mcpInitBody.result.serverInfo.name,
        "realmpacketai-erc8183-verifier",
      );

      const mcpNotifRes = await fetch(`${baseUrl}/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
      });
      assert.equal(mcpNotifRes.status, 202);

      const mcpListRes = await fetch(`${baseUrl}/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
        }),
      });
      assert.equal(mcpListRes.status, 200);
      const mcpListBody = (await mcpListRes.json()) as {
        jsonrpc: string;
        id: number;
        result: { tools: Array<{ name: string }> };
      };
      const toolNames = mcpListBody.result.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "get_evaluator_identity",
        "list_base_sepolia_attestations",
        "verify_reason_hash",
        "verify_signed_bundle",
      ]);

      const mcpCallListRes = await fetch(`${baseUrl}/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "list_base_sepolia_attestations",
            arguments: {},
          },
        }),
      });
      assert.equal(mcpCallListRes.status, 200);
      const mcpCallListBody = (await mcpCallListRes.json()) as {
        result: { content: Array<{ type: string; text: string }>; isError?: boolean };
      };
      assert.notEqual(mcpCallListBody.result.isError, true);
      const listedPayload = JSON.parse(
        mcpCallListBody.result.content[0]!.text,
      ) as {
        count: number;
        attestations: Array<{
          jobId: string;
          outcome: string;
          reasonHash: string;
          explorerTxUrl: string;
        }>;
      };
      assert.equal(listedPayload.count, 3);
      assert.equal(listedPayload.attestations[0]?.jobId, "1");
      assert.equal(listedPayload.attestations[0]?.outcome, "COMPLETE");
      assert.match(
        listedPayload.attestations[0]?.explorerTxUrl ?? "",
        /^https:\/\/sepolia\.basescan\.org\/tx\/0x/,
      );

      const mcpCallVerifyRes = await fetch(`${baseUrl}/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "verify_reason_hash",
            arguments: { reasonHash: job1.reasonHash },
          },
        }),
      });
      assert.equal(mcpCallVerifyRes.status, 200);
      const mcpVerifyRaw = await mcpCallVerifyRes.text();
      assert.equal(mcpVerifyRaw.includes("BEGIN PRIVATE KEY"), false);
      const mcpCallVerifyBody = JSON.parse(mcpVerifyRaw) as {
        result: { content: Array<{ type: string; text: string }>; isError?: boolean };
      };
      assert.notEqual(mcpCallVerifyBody.result.isError, true);
      const verifyPayload = JSON.parse(
        mcpCallVerifyBody.result.content[0]!.text,
      ) as {
        found: boolean;
        attestation: { jobId: string; outcome: string };
        bundle: Record<string, unknown>;
        verification: {
          signatureValid: boolean;
          reasonHashMatches: boolean;
          verified: boolean;
          matchesServerKey: boolean;
        };
      };
      assert.equal(verifyPayload.found, true);
      assert.equal(verifyPayload.attestation.jobId, "1");
      assert.equal(verifyPayload.attestation.outcome, "COMPLETE");
      assert.equal(verifyPayload.verification.signatureValid, true);
      assert.equal(verifyPayload.verification.reasonHashMatches, true);
      assert.equal(verifyPayload.verification.verified, true);
      assert.equal(verifyPayload.verification.matchesServerKey, true);

      const mcpCallBundleRes = await fetch(`${baseUrl}/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "verify_signed_bundle",
            arguments: { bundle: verifyPayload.bundle },
          },
        }),
      });
      assert.equal(mcpCallBundleRes.status, 200);
      const mcpCallBundleBody = (await mcpCallBundleRes.json()) as {
        result: { content: Array<{ type: string; text: string }>; isError?: boolean };
      };
      assert.notEqual(mcpCallBundleBody.result.isError, true);
      const bundleVerifyPayload = JSON.parse(
        mcpCallBundleBody.result.content[0]!.text,
      ) as {
        verified: boolean;
        usedDefaultPublicKey: boolean;
        verification: {
          signatureValid: boolean;
          reasonHashMatches: boolean;
          matchesRealmPacketBaseSepoliaKey: boolean;
        };
      };
      assert.equal(bundleVerifyPayload.verified, true);
      assert.equal(bundleVerifyPayload.usedDefaultPublicKey, true);
      assert.equal(bundleVerifyPayload.verification.signatureValid, true);
      assert.equal(bundleVerifyPayload.verification.reasonHashMatches, true);
      assert.equal(
        bundleVerifyPayload.verification.matchesRealmPacketBaseSepoliaKey,
        true,
      );
    } finally {
      await stopProcess(server);
      if (stderrLog.trim().length > 0) {
        process.stderr.write(stderrLog);
      }
    }
  });
});
