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
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PrismaClient, grantDevCredits, registerAgent } from "@realm/domain";
import {
  McpWorkerClient,
  createLlmClientFromEnv,
  loadSpecialistsFromEnv,
  resolveDefaultMcpEntrypoint,
  runWorkerLoop,
  type LlmFixRequest,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const DOMAIN_ROOT = path.join(REPO_ROOT, "packages", "domain");
const SCHEMA_PATH = path.join(DOMAIN_ROOT, "prisma", "schema.prisma");
const require = createRequire(import.meta.url);

function resolvePrismaCliEntrypoint(): string {
  const pkgJsonPath = require.resolve("prisma/package.json", {
    paths: [DOMAIN_ROOT],
  });
  return path.join(path.dirname(pkgJsonPath), "build", "index.js");
}

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") {
      result[k] = v;
    }
  }
  return result;
}

describe("end-to-end seller-worker over real MCP server (isolated SQLite)", () => {
  it("polls -> claims -> fails attempt #1 -> retries with stderr feedback -> passes attempt #2 -> PAID", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "realm-seller-worker-e2e-"));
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

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: databaseUrl,
      RECEIPT_SIGNING_PRIVATE_KEY: privateKeyPem,
      SANDBOX_DRIVER: "local",
      E2B_API_KEY: "",
      LLM_PROVIDER: "mock",
    };

    const prisma = new PrismaClient({
      datasources: { db: { url: databaseUrl } },
    });
    await prisma.$connect();

    const buyer = await registerAgent(prisma, "e2e-buyer", "BUYER", {
      spendCap: 500,
    });
    const nodeSeller = await registerAgent(prisma, "node-ts-fixer", "SELLER");
    const pythonSeller = await registerAgent(
      prisma,
      "python-pytest-fixer",
      "SELLER",
    );
    await grantDevCredits(prisma, buyer.agent.id, 500);

    // Post the bounty through the real MCP server stdio entrypoint too.
    const mcpEntrypoint = resolveDefaultMcpEntrypoint();
    const buyerTransport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpEntrypoint],
      env: toStringEnv(childEnv),
      stderr: "pipe",
    });
    const buyerClient = new Client({ name: "e2e-buyer-client", version: "1.0.0" });
    await buyerClient.connect(buyerTransport);

    let bountyId = "";
    try {
      const snapshot = JSON.stringify({
        "package.json": JSON.stringify({ name: "worker-e2e", type: "module" }),
        "src/math.js": "export function add(a, b) {\n  return a - b;\n}\n",
      });
      const testFile = JSON.stringify({
        path: "test/math.test.js",
        content: [
          'import assert from "node:assert/strict";',
          'import { add } from "../src/math.js";',
          "assert.equal(add(2, 3), 5, 'WORKER_E2E_ADD_MISMATCH: expected 5');",
          'console.log("passed");',
        ].join("\n"),
      });

      const postRes = await buyerClient.callTool({
        name: "post_bounty",
        arguments: {
          apiKey: buyer.apiKey,
          title: "Fix add subtraction bug",
          repositoryUrl: "https://example.com/worker-e2e",
          testCommand: "node test/math.test.js",
          testFiles: [testFile],
          patch: snapshot,
          reward: 200,
          maxAttempts: 3,
        },
      });
      assert.equal(postRes.isError ?? false, false);
      const postedText = (postRes.content as Array<{ text?: string }>)[0]?.text ?? "{}";
      const posted = JSON.parse(postedText) as { bountyId: string; state: string };
      assert.equal(posted.state, "OPEN");
      bountyId = posted.bountyId;
    } finally {
      await buyerClient.close();
    }

    const llmCalls: LlmFixRequest[] = [];
    const logs: string[] = [];

    const llm = createLlmClientFromEnv(childEnv, {
      mockHandler: (request) => {
        llmCalls.push(request);
        if (request.attempt === 1) {
          // Wrap in markdown fences to exercise defensive stripping too.
          return [
            "```json",
            JSON.stringify({
              "src/math.js": "export function add(a, b) {\n  return a * b;\n}\n",
            }),
            "```",
          ].join("\n");
        }
        // Attempt 2: return correct fix after receiving stderr feedback.
        return JSON.stringify({
          "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
        });
      },
    });

    const specialists = loadSpecialistsFromEnv({
      SELLER_NODE_API_KEY: nodeSeller.apiKey,
      SELLER_PYTHON_API_KEY: pythonSeller.apiKey,
    });

    const workerMcp = new McpWorkerClient({
      mcpEntrypoint,
      env: childEnv,
    });
    await workerMcp.connect();

    try {
      const summary = await runWorkerLoop(
        {
          mcp: workerMcp,
          specialists,
          llm,
          logger: (line) => logs.push(line),
        },
        { once: true, pollMs: 100 },
      );

      assert.equal(summary.polled, 1);
      assert.equal(summary.matched, 1);
      assert.equal(summary.results.length, 1);

      const outcome = summary.results[0];
      assert.ok(outcome);
      assert.equal(outcome.bountyId, bountyId);
      assert.equal(outcome.specialistId, "node-ts-fixer");
      assert.equal(outcome.outcome, "PAID");
      assert.equal(outcome.attempts, 2);
      assert.equal(outcome.receiptValid, true);
      assert.ok(outcome.receiptId);
      assert.equal(outcome.newBalance, 200);
      assert.equal(outcome.reputation, 1);

      // Verify LLM retry feedback loop carried captured sandbox failure output.
      assert.equal(llmCalls.length, 2);
      assert.equal(llmCalls[0]?.attempt, 1);
      assert.equal(llmCalls[0]?.previousFailure, undefined);
      assert.equal(llmCalls[1]?.attempt, 2);
      assert.ok(llmCalls[1]?.previousFailure);
      assert.match(
        llmCalls[1]?.previousFailure?.output ?? "",
        /WORKER_E2E_ADD_MISMATCH/,
      );

      // Verify structured logs contain key fields and NEVER leak API keys.
      const combinedLogs = logs.join("\n");
      assert.match(combinedLogs, /event=claimed/);
      assert.match(combinedLogs, /event=attempt_failed/);
      assert.match(combinedLogs, /event=settled/);
      assert.match(combinedLogs, /outcome=PAID/);
      assert.match(combinedLogs, /receiptValid=true/);
      assert.match(combinedLogs, /newBalance=200/);
      assert.equal(combinedLogs.includes(nodeSeller.apiKey), false);
      assert.equal(combinedLogs.includes(pythonSeller.apiKey), false);
      assert.equal(combinedLogs.includes(buyer.apiKey), false);

      // Verify via MCP that bounty is PAID and python specialist balance stayed 0.
      const finalStatus = await workerMcp.getBountyStatus(
        nodeSeller.apiKey,
        bountyId,
      );
      assert.equal(finalStatus.state, "PAID");
      assert.equal(finalStatus.submissionCount, 2);
      assert.equal(finalStatus.claimantId, nodeSeller.agent.id);

      const pyProfile = await workerMcp.getAgentProfile(pythonSeller.apiKey);
      assert.equal(pyProfile.balance, 0);
    } finally {
      await workerMcp.close();
      await prisma.$disconnect();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
