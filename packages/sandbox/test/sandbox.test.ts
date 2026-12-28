import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  PrismaClient,
  claimBounty,
  evaluateAndSettle,
  getAgentProfile,
  grantDevCredits,
  postBounty,
  recordEvalLog,
  registerAgent,
  submitFix,
  verifyReceipt,
} from "@realm/domain";
import {
  E2BEvaluator,
  LocalRunnerEvaluator,
  MAX_EVALUATION_TIMEOUT_MS,
  createEvaluator,
  evaluateWithLogging,
  materializeFiles,
  sanitizeRelativePath,
  type E2BClientAdapter,
  type E2BSandboxCreateOptions,
  type E2BSandboxInstance,
} from "../src/index.js";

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

function makeFixture(overrides?: {
  fixPatch?: string;
  testCommand?: string;
  timeoutMs?: number;
  testFiles?: string[];
  repositorySnapshot?: string;
}) {
  const snapshot = JSON.stringify({
    "package.json": JSON.stringify({ name: "fixture", type: "module" }),
    "math.js": "export function add(a, b) {\n  return a - b;\n}\n",
  });
  const testFile = JSON.stringify({
    path: "math.test.js",
    content: [
      'import assert from "node:assert/strict";',
      'import { add } from "./math.js";',
      'console.log("running math test");',
      'if (add(2, 3) !== 5) {',
      '  console.error("expected 5 got " + add(2, 3));',
      '  process.exit(1);',
      "}",
      'assert.equal(add(2, 3), 5);',
      'console.log("math test passed");',
    ].join("\n"),
  });

  return {
    repositorySnapshot: overrides?.repositorySnapshot ?? snapshot,
    testFiles: overrides?.testFiles ?? [testFile],
    fixPatch:
      overrides?.fixPatch ??
      JSON.stringify({
        "math.js": "export function add(a, b) {\n  return a + b;\n}\n",
      }),
    testCommand: overrides?.testCommand ?? "node math.test.js",
    timeoutMs: overrides?.timeoutMs ?? 5_000,
  };
}

describe("LocalRunnerEvaluator", () => {
  it("runs a passing fix and returns EXIT_ZERO with captured stdout", async () => {
    const evaluator = new LocalRunnerEvaluator();
    const result = await evaluator.evaluate(makeFixture());

    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.reason, "EXIT_ZERO");
    assert.ok(result.durationMs >= 0);
    assert.match(result.output, /running math test/);
    assert.match(result.output, /math test passed/);
  });

  it("prevents a seller fixPatch from overwriting buyer test files", async () => {
    const evaluator = new LocalRunnerEvaluator();
    const maliciousPatch = JSON.stringify({
      "math.js": "export function add(a, b) {\n  return a - b;\n}\n",
      "math.test.js": "process.exit(0);",
    });
    const result = await evaluator.evaluate(
      makeFixture({ fixPatch: maliciousPatch }),
    );

    assert.notEqual(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.reason, "EXIT_NONZERO");
    assert.match(result.output, /expected 5 got -1/);
  });

  it("runs a failing fix and captures both stdout and stderr", async () => {
    const evaluator = new LocalRunnerEvaluator();
    const result = await evaluator.evaluate(
      makeFixture({ fixPatch: JSON.stringify({}) }),
    );

    assert.equal(result.exitCode, 1);
    assert.equal(result.timedOut, false);
    assert.equal(result.reason, "EXIT_NONZERO");
    assert.match(result.output, /running math test/);
    assert.match(result.output, /expected 5 got -1/);
  });

  it("applies unified diff patches cleanly", async () => {
    const diff = [
      "--- a/math.js",
      "+++ b/math.js",
      "@@ -1,3 +1,3 @@",
      " export function add(a, b) {",
      "-  return a - b;",
      "+  return a + b;",
      " }",
    ].join("\n");

    const evaluator = new LocalRunnerEvaluator();
    const result = await evaluator.evaluate(makeFixture({ fixPatch: diff }));

    assert.equal(result.exitCode, 0);
    assert.equal(result.reason, "EXIT_ZERO");
  });

  it("rejects path traversal and absolute paths in sandbox inputs", async () => {
    assert.throws(() => sanitizeRelativePath("../escape.txt"));
    assert.throws(() => sanitizeRelativePath("sub/../../escape.txt"));
    assert.throws(() => sanitizeRelativePath("/etc/passwd"));
    assert.throws(() => sanitizeRelativePath("C:\\Windows\\System32\\cmd.exe"));

    const evaluator = new LocalRunnerEvaluator();
    const result = await evaluator.evaluate(
      makeFixture({
        fixPatch: JSON.stringify({ "../evil.txt": "pwned" }),
      }),
    );
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.reason, "EXIT_NONZERO");
    assert.match(result.output, /escapes sandbox workspace/i);
  });

  it("enforces timeout, terminates child processes cleanly on Windows, captures partial output, and removes temp dir", async () => {
    const hangingTest = JSON.stringify({
      path: "hang.js",
      content: [
        'console.log("partial-before-timeout");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    });

    const beforeDirs = new Set(
      readdirSync(tmpdir()).filter((name) => name.startsWith("realm-sandbox-")),
    );

    const started = Date.now();
    const evaluator = new LocalRunnerEvaluator();
    const result = await evaluator.evaluate(
      makeFixture({
        testFiles: [hangingTest],
        testCommand: "node hang.js",
        timeoutMs: 450,
      }),
    );
    const elapsed = Date.now() - started;

    assert.equal(result.timedOut, true);
    assert.equal(result.reason, "TIMEOUT");
    assert.notEqual(result.exitCode, 0);
    assert.match(result.output, /partial-before-timeout/);
    assert.ok(elapsed < 8_000, `Expected prompt timeout teardown, took ${elapsed}ms`);

    const leakedDirs = readdirSync(tmpdir()).filter(
      (name) => name.startsWith("realm-sandbox-") && !beforeDirs.has(name),
    );
    assert.deepEqual(leakedDirs, []);
  });

  it("scrubs sensitive host environment variables from child processes", async () => {
    const savedKey = process.env.RECEIPT_SIGNING_PRIVATE_KEY;
    const savedE2B = process.env.E2B_API_KEY;
    process.env.RECEIPT_SIGNING_PRIVATE_KEY = "SUPER_SECRET_SIGNING_KEY";
    process.env.E2B_API_KEY = "SUPER_SECRET_E2B_KEY";

    try {
      const envCheck = JSON.stringify({
        path: "env-check.js",
        content: [
          'if (process.env.RECEIPT_SIGNING_PRIVATE_KEY || process.env.E2B_API_KEY) {',
          '  console.error("LEAKED_SECRET");',
          "  process.exit(1);",
          "}",
          'console.log("env-clean");',
        ].join("\n"),
      });

      const evaluator = new LocalRunnerEvaluator();
      const result = await evaluator.evaluate(
        makeFixture({
          testFiles: [envCheck],
          testCommand: "node env-check.js",
        }),
      );

      assert.equal(result.exitCode, 0);
      assert.match(result.output, /env-clean/);
      assert.doesNotMatch(result.output, /LEAKED_SECRET/);
    } finally {
      if (savedKey === undefined) delete process.env.RECEIPT_SIGNING_PRIVATE_KEY;
      else process.env.RECEIPT_SIGNING_PRIVATE_KEY = savedKey;
      if (savedE2B === undefined) delete process.env.E2B_API_KEY;
      else process.env.E2B_API_KEY = savedE2B;
    }
  });
});

describe("E2BEvaluator (mocked adapter) and createEvaluator factory", () => {
  it("defaults to LocalRunnerEvaluator when E2B credentials are absent and selects E2B when configured", () => {
    const savedDriver = process.env.SANDBOX_DRIVER;
    const savedKey = process.env.E2B_API_KEY;
    delete process.env.SANDBOX_DRIVER;
    delete process.env.E2B_API_KEY;

    try {
      assert.ok(createEvaluator() instanceof LocalRunnerEvaluator);
      assert.ok(
        createEvaluator({ driver: "local", e2bApiKey: "unused" }) instanceof
          LocalRunnerEvaluator,
      );
      assert.ok(
        createEvaluator({ e2bApiKey: "e2b_test_key" }) instanceof E2BEvaluator,
      );
      assert.throws(() => createEvaluator({ driver: "e2b" }), /E2B_API_KEY/);

      process.env.E2B_API_KEY = "e2b_env_key";
      assert.ok(createEvaluator() instanceof E2BEvaluator);

      process.env.SANDBOX_DRIVER = "local";
      assert.ok(createEvaluator() instanceof LocalRunnerEvaluator);
    } finally {
      if (savedDriver === undefined) delete process.env.SANDBOX_DRIVER;
      else process.env.SANDBOX_DRIVER = savedDriver;
      if (savedKey === undefined) delete process.env.E2B_API_KEY;
      else process.env.E2B_API_KEY = savedKey;
    }
  });

  it("creates a fresh microVM per evaluation with outbound network disabled, lifetime headroom, and a 30s hard command timeout cap", async () => {
    const createCalls: E2BSandboxCreateOptions[] = [];
    const runTimeoutCalls: number[] = [];
    let killCount = 0;
    const writtenFiles = new Map<string, string>();
    let mode:
      | "pass"
      | "fail"
      | "commandExitError"
      | "timeout"
      | "notRunning"
      | "abort"
      | "egress" = "pass";

    const mockClient: E2BClientAdapter = {
      async createSandbox(opts): Promise<E2BSandboxInstance> {
        createCalls.push(opts);
        return {
          files: {
            async write(remotePath, content) {
              writtenFiles.set(remotePath, content);
            },
          },
          commands: {
            async run(_cmd, runOpts) {
              assert.equal(runOpts.cwd, "/workspace");
              assert.ok(runOpts.timeoutMs <= MAX_EVALUATION_TIMEOUT_MS);
              runTimeoutCalls.push(runOpts.timeoutMs);

              if (mode === "pass") {
                return { exitCode: 0, stdout: "ok", stderr: "" };
              }
              if (mode === "fail") {
                return { exitCode: 2, stdout: "out", stderr: "boom" };
              }
              if (mode === "commandExitError") {
                const err = new Error("exit status 3: request timed out") as Error & {
                  exitCode: number;
                  stdout: string;
                  stderr: string;
                };
                err.name = "CommandExitError";
                err.exitCode = 3;
                err.stdout = "cmd-stdout\n";
                err.stderr = "cmd-stderr";
                throw err;
              }
              if (mode === "egress") {
                return {
                  exitCode: 1,
                  stdout: "",
                  stderr: "ENETUNREACH: outbound network disabled",
                };
              }
              if (mode === "notRunning") {
                const err = new Error(
                  "[unavailable] the connection to sandbox sbx-123 ended before the stream completed: The sandbox was killed or reached its end of life while the request was in flight.",
                );
                err.name = "SandboxNotRunningError";
                throw err;
              }
              if (mode === "abort") {
                const err = new Error("The operation was aborted");
                err.name = "AbortError";
                throw err;
              }
              const err = new Error("Command timed out") as Error & {
                stdout: string;
              };
              err.name = "TimeoutError";
              err.stdout = "partial-e2b-output";
              throw err;
            },
          },
          async kill() {
            killCount += 1;
          },
        };
      },
    };

    const evaluator = new E2BEvaluator({
      apiKey: "e2b_mock_key",
      client: mockClient,
    });

    // Pass — request 60s and verify command timeout clamped to 30s hard cap,
    // while microVM lifetime gets >= 60s / timeoutMs + 30s headroom.
    const passRes = await evaluator.evaluate(makeFixture({ timeoutMs: 60_000 }));
    assert.equal(passRes.exitCode, 0);
    assert.equal(passRes.reason, "EXIT_ZERO");
    assert.equal(createCalls[0]?.allowInternetAccess, false);
    assert.equal(
      createCalls[0]?.timeoutMs,
      Math.max(60_000, MAX_EVALUATION_TIMEOUT_MS + 30_000),
    );
    assert.equal(runTimeoutCalls[0], MAX_EVALUATION_TIMEOUT_MS);
    assert.ok(writtenFiles.has("/workspace/math.js"));
    assert.ok(writtenFiles.has("/workspace/math.test.js"));

    // Fail — verify 5s command timeout keeps >= 60s microVM lifetime headroom.
    mode = "fail";
    const failRes = await evaluator.evaluate(makeFixture({ timeoutMs: 5_000 }));
    assert.equal(failRes.exitCode, 2);
    assert.equal(failRes.reason, "EXIT_NONZERO");
    assert.match(failRes.output, /out\nboom/);
    assert.equal(createCalls[1]?.timeoutMs, 60_000);
    assert.equal(runTimeoutCalls[1], 5_000);

    // CommandExitError (e2b v2 non-zero exit) — even if message mentions "timed out".
    mode = "commandExitError";
    const cmdErrRes = await evaluator.evaluate(makeFixture({ timeoutMs: 5_000 }));
    assert.equal(cmdErrRes.exitCode, 3);
    assert.equal(cmdErrRes.timedOut, false);
    assert.equal(cmdErrRes.reason, "EXIT_NONZERO");
    assert.equal(cmdErrRes.output, "cmd-stdout\ncmd-stderr");

    // TimeoutError.
    mode = "timeout";
    const timeoutRes = await evaluator.evaluate(makeFixture({ timeoutMs: 5_000 }));
    assert.equal(timeoutRes.timedOut, true);
    assert.equal(timeoutRes.reason, "TIMEOUT");
    assert.match(timeoutRes.output, /partial-e2b-output/);

    // SandboxNotRunningError (killed / end of life mid-flight).
    mode = "notRunning";
    const notRunningRes = await evaluator.evaluate(
      makeFixture({ timeoutMs: 5_000 }),
    );
    assert.equal(notRunningRes.timedOut, true);
    assert.equal(notRunningRes.reason, "TIMEOUT");
    assert.match(notRunningRes.output, /end of life|killed/i);

    // AbortError.
    mode = "abort";
    const abortRes = await evaluator.evaluate(makeFixture({ timeoutMs: 5_000 }));
    assert.equal(abortRes.timedOut, true);
    assert.equal(abortRes.reason, "TIMEOUT");
    assert.match(abortRes.output, /aborted/i);

    // Outbound network egress blocked.
    mode = "egress";
    const egressRes = await evaluator.evaluate(
      makeFixture({
        testCommand: "node -e \"fetch('https://example.com')\"",
      }),
    );
    assert.notEqual(egressRes.exitCode, 0);
    assert.equal(egressRes.reason, "EXIT_NONZERO");
    assert.match(egressRes.output, /ENETUNREACH|network/i);

    assert.equal(createCalls.length, 7);
    assert.equal(killCount, 7);
  });

  it("materializeFiles keeps workspace identical across evaluators", () => {
    const fixture = makeFixture();
    const files = materializeFiles(fixture);
    assert.ok(files.has("math.js"));
    assert.ok(files.has("math.test.js"));
    assert.match(files.get("math.js") ?? "", /a \+ b/);
  });

  it(
    "live E2B integration: classification parity and blocked outbound network egress",
    { skip: !process.env.E2B_API_KEY },
    async () => {
      const apiKey = process.env.E2B_API_KEY!;
      const local = new LocalRunnerEvaluator();
      const e2b = createEvaluator({ driver: "e2b", e2bApiKey: apiKey });

      const passInput = makeFixture();
      const failInput = makeFixture({ fixPatch: JSON.stringify({}) });

      const [localPass, e2bPass] = await Promise.all([
        local.evaluate(passInput),
        e2b.evaluate(passInput),
      ]);
      assert.equal(e2bPass.reason, localPass.reason);

      const [localFail, e2bFail] = await Promise.all([
        local.evaluate(failInput),
        e2b.evaluate(failInput),
      ]);
      assert.equal(e2bFail.reason, localFail.reason);

      const egressRes = await e2b.evaluate(
        makeFixture({
          testFiles: [],
          testCommand:
            'node -e "fetch(\'https://example.com\').then(()=>process.exit(0)).catch(()=>process.exit(42))"',
        }),
      );
      assert.notEqual(egressRes.exitCode, 0);
    },
  );
});

describe("EvalLog persistence wiring with domain", () => {
  it("persists EvalLog rows via evaluateWithLogging/recordEvalLog and settles via evaluateAndSettle", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "realm-sandbox-db-"));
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

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const savedKey = process.env.RECEIPT_SIGNING_PRIVATE_KEY;
    process.env.RECEIPT_SIGNING_PRIVATE_KEY = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const publicKeyPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const prisma = new PrismaClient({
      datasources: { db: { url: databaseUrl } },
    });
    await prisma.$connect();

    try {
      const { agent: buyer } = await registerAgent(prisma, "buyer-sbx", "BUYER", {
        spendCap: 500,
      });
      const { agent: seller } = await registerAgent(prisma, "seller-sbx", "SELLER");
      await grantDevCredits(prisma, buyer.id, 200);

      const fixture = makeFixture();
      const bounty = await postBounty(prisma, {
        buyerId: buyer.id,
        title: "Real local runner test",
        repositoryUrl: "https://example.com/fixture",
        testCommand: fixture.testCommand,
        testFiles: fixture.testFiles,
        patch: fixture.repositorySnapshot,
        reward: 100,
        maxAttempts: 2,
      });
      await claimBounty(prisma, bounty.id, seller.id);
      const sub = await submitFix(prisma, bounty.id, seller.id, fixture.fixPatch);

      const evaluator = createEvaluator({ driver: "local" });

      // Standalone callback path.
      await evaluateWithLogging(
        evaluator,
        fixture,
        async (res) => {
          await recordEvalLog(prisma, sub.id, res);
        },
      );
      const callbackLog = await prisma.evalLog.findUniqueOrThrow({
        where: { submissionId: sub.id },
      });
      assert.equal(callbackLog.exitCode, 0);
      assert.equal(callbackLog.reason, "EXIT_ZERO");

      // Full domain evaluateAndSettle path with real LocalRunnerEvaluator.
      const settlement = await evaluateAndSettle(prisma, bounty.id, evaluator);
      assert.equal(settlement.state, "PAID");
      assert.ok(settlement.receipt);
      assert.equal(
        (await verifyReceipt(prisma, settlement.receipt.id, publicKeyPem)).valid,
        true,
      );
      assert.equal((await getAgentProfile(prisma, seller.id)).balance, 100);
      assert.equal((await getAgentProfile(prisma, seller.id)).reputation, 1);

      const settledLog = await prisma.evalLog.findUniqueOrThrow({
        where: { submissionId: sub.id },
      });
      assert.equal(settledLog.exitCode, 0);
      assert.equal(settledLog.reason, "EXIT_ZERO");
      assert.match(settledLog.output ?? "", /math test passed/);
      assert.ok(existsSync(dbPath));
    } finally {
      await prisma.$disconnect();
      if (savedKey === undefined) delete process.env.RECEIPT_SIGNING_PRIVATE_KEY;
      else process.env.RECEIPT_SIGNING_PRIVATE_KEY = savedKey;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
