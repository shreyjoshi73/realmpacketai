import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { before, describe, it } from "node:test";
import {
  PrismaClient,
  listErc8183Attestations,
  upsertErc8183Evidence,
} from "@realm/domain";
import { LocalRunnerEvaluator, type SandboxEvaluator } from "@realm/sandbox";
import { zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import {
  ERC8183Evaluator,
  ERC8183Worker,
  ERC8183_ABI,
  JobStatus,
  MAX_LOG_BLOCK_RANGE,
  MOCK_ERC20_ABI,
  TEST_ACCOUNTS,
  compileContracts,
  computeDeliverableHash,
  createLocalEvm,
  hashUtf8,
  runWorkerTick,
  verifyAttestationBundle,
  type AttestationBundle,
  type CompiledContracts,
  type ERC8183WorkerCursor,
  type LocalEvm,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// At runtime this file lives at packages/erc8183-evaluator/dist-test/test/worker.test.js.
const DOMAIN_ROOT = path.resolve(__dirname, "..", "..", "..", "domain");
const SCHEMA_PATH = path.join(DOMAIN_ROOT, "prisma", "schema.prisma");
const require = createRequire(import.meta.url);

const HUNDRED_USDC = 100_000_000n;

const BASE_FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "erc8183-worker-fixture", type: "module" }),
  "discount.js": [
    "export function applyDiscount(price, percent) {",
    "  return price + (price * percent) / 100;",
    "}",
  ].join("\n"),
};

const TEST_FILES: string[] = [
  JSON.stringify({
    path: "discount.test.js",
    content: [
      'import assert from "node:assert/strict";',
      'import { applyDiscount } from "./discount.js";',
      'assert.equal(applyDiscount(100, 20), 80);',
      'assert.equal(applyDiscount(50, 10), 45);',
      'console.log("all discount tests passed");',
    ].join("\n"),
  }),
];

const TEST_COMMAND = "node discount.test.js";

const GOOD_FIX_PATCH = JSON.stringify({
  "discount.js": [
    "export function applyDiscount(price, percent) {",
    "  return price - (price * percent) / 100;",
    "}",
  ].join("\n"),
});

const BAD_FIX_PATCH = JSON.stringify({
  "discount.js": [
    "export function applyDiscount(price, percent) {",
    "  return price;",
    "}",
  ].join("\n"),
});

function resolvePrismaCliEntrypoint(): string {
  const pkgJsonPath = require.resolve("prisma/package.json", {
    paths: [DOMAIN_ROOT],
  });
  return path.join(path.dirname(pkgJsonPath), "build", "index.js");
}

interface TempDb {
  prisma: PrismaClient;
  tempDir: string;
  cursorPath: string;
  cleanup: () => Promise<void>;
}

async function createTempDb(): Promise<TempDb> {
  const tempDir = mkdtempSync(path.join(tmpdir(), "realmpacketai-erc8183-worker-"));
  const dbPath = path.join(tempDir, "test.db");
  const cursorPath = path.join(tempDir, "worker-cursor.json");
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

  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });
  await prisma.$connect();

  return {
    prisma,
    tempDir,
    cursorPath,
    async cleanup() {
      await prisma.$disconnect();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

async function deployContracts(
  evm: LocalEvm,
  compiled: CompiledContracts,
): Promise<{ usdcAddress: Address; escrowAddress: Address }> {
  const deployerWallet = evm.createWallet(TEST_ACCOUNTS.client);

  const usdcTxHash = await deployerWallet.deployContract({
    abi: compiled.MockUSDC.abi,
    bytecode: compiled.MockUSDC.bytecode,
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  const usdcReceipt = await evm.publicClient.waitForTransactionReceipt({
    hash: usdcTxHash,
  });
  assert.ok(usdcReceipt.contractAddress);

  const escrowTxHash = await deployerWallet.deployContract({
    abi: compiled.ERC8183Escrow.abi,
    bytecode: compiled.ERC8183Escrow.bytecode,
    args: [usdcReceipt.contractAddress],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  const escrowReceipt = await evm.publicClient.waitForTransactionReceipt({
    hash: escrowTxHash,
  });
  assert.ok(escrowReceipt.contractAddress);

  return {
    usdcAddress: usdcReceipt.contractAddress,
    escrowAddress: escrowReceipt.contractAddress,
  };
}

async function createFundAndSubmitJob(
  evm: LocalEvm,
  usdcAddress: Address,
  escrowAddress: Address,
  deliverableHash: Hex,
  options?: { evaluatorAddress?: Address; ttlSeconds?: bigint },
): Promise<bigint> {
  const clientWallet = evm.createWallet(TEST_ACCOUNTS.client);
  const providerWallet = evm.createWallet(TEST_ACCOUNTS.provider);

  const mintHash = await clientWallet.writeContract({
    address: usdcAddress,
    abi: MOCK_ERC20_ABI,
    functionName: "mint",
    args: [TEST_ACCOUNTS.client.address, HUNDRED_USDC],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: mintHash });

  const expiredAt = evm.getTimestamp() + (options?.ttlSeconds ?? 3600n);
  const createHash = await clientWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "createJob",
    args: [
      TEST_ACCOUNTS.provider.address,
      options?.evaluatorAddress ?? TEST_ACCOUNTS.evaluator.address,
      expiredAt,
      "Worker integration test job",
      zeroAddress,
    ],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: createHash });

  const jobId =
    (await evm.publicClient.readContract({
      address: escrowAddress,
      abi: ERC8183_ABI,
      functionName: "nextJobId",
    })) - 1n;

  const budgetHash = await clientWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "setBudget",
    args: [jobId, HUNDRED_USDC, "0x"],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: budgetHash });

  const approveHash = await clientWallet.writeContract({
    address: usdcAddress,
    abi: MOCK_ERC20_ABI,
    functionName: "approve",
    args: [escrowAddress, HUNDRED_USDC],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: approveHash });

  const fundHash = await clientWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "fund",
    args: [jobId, HUNDRED_USDC, "0x"],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: fundHash });

  const submitHash = await providerWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "submit",
    args: [jobId, deliverableHash, "0x"],
    account: TEST_ACCOUNTS.provider,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: submitHash });

  return jobId;
}

async function getUsdcBalance(
  evm: LocalEvm,
  usdcAddress: Address,
  account: Address,
): Promise<bigint> {
  return evm.publicClient.readContract({
    address: usdcAddress,
    abi: MOCK_ERC20_ABI,
    functionName: "balanceOf",
    args: [account],
  });
}

async function saveEvidence(
  prisma: PrismaClient,
  chainId: number,
  escrowAddress: Address,
  jobId: bigint,
  fixPatch: string,
): Promise<Hex> {
  const deliverableHash = computeDeliverableHash(fixPatch);
  await upsertErc8183Evidence(prisma, {
    chainId,
    contractAddress: escrowAddress,
    jobId: jobId.toString(),
    deliverableHash,
    testCommand: TEST_COMMAND,
    baseFilesJson: JSON.stringify(BASE_FILES),
    testFilesJson: JSON.stringify(TEST_FILES),
    fixPatchJson: fixPatch,
  });
  return deliverableHash;
}

describe("ERC8183Worker autonomous settlement daemon", () => {
  let compiled: CompiledContracts;
  let privateKeyPem: string;
  let publicKeyPem: string;

  before(() => {
    compiled = compileContracts();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  });

  async function setupEnv(sandboxEvaluator: SandboxEvaluator = new LocalRunnerEvaluator()) {
    const db = await createTempDb();
    const evm = await createLocalEvm({
      initialAccounts: [
        TEST_ACCOUNTS.client.address,
        TEST_ACCOUNTS.provider.address,
        TEST_ACCOUNTS.evaluator.address,
        TEST_ACCOUNTS.bystander.address,
      ],
    });
    const { usdcAddress, escrowAddress } = await deployContracts(evm, compiled);
    const logs: string[] = [];

    const evaluator = new ERC8183Evaluator({
      publicClient: evm.publicClient,
      walletClient: evm.createWallet(TEST_ACCOUNTS.evaluator),
      contractAddress: escrowAddress,
      chain: evm.chain,
      sandboxEvaluator,
      signingPrivateKey: privateKeyPem,
      allowSelfEvaluation: false,
    });

    const worker = new ERC8183Worker({
      evaluator,
      prisma: db.prisma,
      chainId: evm.chain.id,
      cursorPath: db.cursorPath,
      logger: (line) => logs.push(line),
    });

    return { db, evm, usdcAddress, escrowAddress, evaluator, worker, logs };
  }

  it("retries jobs waiting for missing evidence and settles COMPLETE autonomously once evidence arrives", async () => {
    const { db, evm, usdcAddress, escrowAddress, evaluator, worker, logs } =
      await setupEnv();
    try {
      const deliverableHash = computeDeliverableHash(GOOD_FIX_PATCH);
      const jobId = await createFundAndSubmitJob(
        evm,
        usdcAddress,
        escrowAddress,
        deliverableHash,
      );

      // Tick 1: evidence is not in Prisma yet.
      const tick1 = await runWorkerTick(worker);
      assert.equal(tick1.settled.length, 0);
      assert.deepEqual(tick1.waitingForEvidence, [jobId.toString()]);
      assert.ok(
        logs.some(
          (line) =>
            line.includes("event=waiting_for_evidence") &&
            line.includes(`jobId=${jobId.toString()}`),
        ),
      );

      // Pending jobId should be persisted in the cursor file so restarts also retry it.
      const persisted = JSON.parse(
        readFileSync(db.cursorPath, "utf8"),
      ) as ERC8183WorkerCursor;
      assert.deepEqual(persisted.pendingJobIds, [jobId.toString()]);

      // Now persist matching off-chain evidence.
      await saveEvidence(
        db.prisma,
        evm.chain.id,
        escrowAddress,
        jobId,
        GOOD_FIX_PATCH,
      );

      // Tick 2: worker retries pending job and completes it on-chain.
      const tick2 = await runWorkerTick(worker);
      assert.equal(tick2.settled.length, 1);
      assert.equal(tick2.settled[0]?.outcome, "COMPLETE");
      assert.equal(tick2.pendingCount, 0);
      assert.ok(
        logs.some(
          (line) =>
            line.includes("[erc8183-worker] event=settled") &&
            line.includes(`jobId=${jobId.toString()}`) &&
            line.includes("outcome=COMPLETE") &&
            line.includes("txHash=0x") &&
            line.includes("reasonHash=0x") &&
            line.includes("durationMs="),
        ),
      );

      const job = await evaluator.getJob(jobId);
      assert.equal(job.status, JobStatus.Completed);
      assert.equal(
        await getUsdcBalance(evm, usdcAddress, TEST_ACCOUNTS.provider.address),
        HUNDRED_USDC,
      );

      const attestations = await listErc8183Attestations(db.prisma, {
        chainId: evm.chain.id,
        contractAddress: escrowAddress,
        jobId: jobId.toString(),
      });
      assert.equal(attestations.length, 1);
      assert.equal(attestations[0]?.outcome, "COMPLETE");
      const bundle = JSON.parse(attestations[0]!.bundleJson) as AttestationBundle;
      assert.equal(verifyAttestationBundle(bundle, publicKeyPem), true);
    } finally {
      await db.cleanup();
    }
  });

  it("autonomously rejects a failing fix patch, refunds 100 MockUSDC to client, and records REJECT attestation", async () => {
    const { db, evm, usdcAddress, escrowAddress, evaluator, worker, logs } =
      await setupEnv();
    try {
      const deliverableHash = computeDeliverableHash(BAD_FIX_PATCH);
      const jobId = await createFundAndSubmitJob(
        evm,
        usdcAddress,
        escrowAddress,
        deliverableHash,
      );
      await saveEvidence(
        db.prisma,
        evm.chain.id,
        escrowAddress,
        jobId,
        BAD_FIX_PATCH,
      );

      const tick = await runWorkerTick(worker);
      assert.equal(tick.settled.length, 1);
      assert.equal(tick.settled[0]?.outcome, "REJECT");
      assert.equal(tick.settled[0]?.hashMismatch, false);

      const job = await evaluator.getJob(jobId);
      assert.equal(job.status, JobStatus.Rejected);
      assert.equal(
        await getUsdcBalance(evm, usdcAddress, TEST_ACCOUNTS.client.address),
        HUNDRED_USDC,
      );
      assert.equal(
        await getUsdcBalance(evm, usdcAddress, TEST_ACCOUNTS.provider.address),
        0n,
      );

      const attestations = await listErc8183Attestations(db.prisma, {
        chainId: evm.chain.id,
        contractAddress: escrowAddress,
        jobId: jobId.toString(),
      });
      assert.equal(attestations.length, 1);
      assert.equal(attestations[0]?.outcome, "REJECT");
      assert.notEqual(attestations[0]?.exitCode, 0);
      assert.ok(
        logs.some(
          (line) =>
            line.includes("[erc8183-worker] event=settled") &&
            line.includes("outcome=REJECT"),
        ),
      );
    } finally {
      await db.cleanup();
    }
  });

  it("rejects tampered deliverable hash mismatch without invoking sandbox and refunds client", async () => {
    let sandboxCalls = 0;
    const spySandbox: SandboxEvaluator = {
      async evaluate() {
        sandboxCalls += 1;
        throw new Error("Sandbox must never run on hash mismatch");
      },
    };

    const { db, evm, usdcAddress, escrowAddress, evaluator, worker } =
      await setupEnv(spySandbox);
    try {
      const tamperedHash = hashUtf8("tampered-deliverable");
      const jobId = await createFundAndSubmitJob(
        evm,
        usdcAddress,
        escrowAddress,
        tamperedHash,
      );
      await saveEvidence(
        db.prisma,
        evm.chain.id,
        escrowAddress,
        jobId,
        GOOD_FIX_PATCH,
      );

      const tick = await runWorkerTick(worker);
      assert.equal(sandboxCalls, 0);
      assert.equal(tick.settled.length, 1);
      assert.equal(tick.settled[0]?.outcome, "REJECT");
      assert.equal(tick.settled[0]?.hashMismatch, true);

      const job = await evaluator.getJob(jobId);
      assert.equal(job.status, JobStatus.Rejected);
      assert.equal(
        await getUsdcBalance(evm, usdcAddress, TEST_ACCOUNTS.client.address),
        HUNDRED_USDC,
      );

      const attestations = await listErc8183Attestations(db.prisma, {
        chainId: evm.chain.id,
        contractAddress: escrowAddress,
        jobId: jobId.toString(),
      });
      assert.equal(attestations.length, 1);
      assert.equal(attestations[0]?.outcome, "REJECT");
      assert.equal(attestations[0]?.exitCode, -1);
    } finally {
      await db.cleanup();
    }
  });

  it("is idempotent across repeated ticks and fresh worker restarts", async () => {
    let sandboxCalls = 0;
    const inner = new LocalRunnerEvaluator();
    const countingSandbox: SandboxEvaluator = {
      async evaluate(input) {
        sandboxCalls += 1;
        return inner.evaluate(input);
      },
    };

    const { db, evm, usdcAddress, escrowAddress, evaluator, worker } =
      await setupEnv(countingSandbox);
    try {
      const deliverableHash = computeDeliverableHash(GOOD_FIX_PATCH);
      const jobId = await createFundAndSubmitJob(
        evm,
        usdcAddress,
        escrowAddress,
        deliverableHash,
      );
      await saveEvidence(
        db.prisma,
        evm.chain.id,
        escrowAddress,
        jobId,
        GOOD_FIX_PATCH,
      );

      const tick1 = await runWorkerTick(worker);
      assert.equal(tick1.settled.length, 1);
      assert.equal(sandboxCalls, 1);

      // Second tick on the same worker does nothing.
      const tick2 = await runWorkerTick(worker);
      assert.equal(tick2.settled.length, 0);
      assert.equal(sandboxCalls, 1);

      // Fresh worker forced to rescan from block 0 skips already-attested job.
      const restartedWorker = new ERC8183Worker({
        evaluator,
        prisma: db.prisma,
        chainId: evm.chain.id,
        fromBlock: 0n,
        logger: () => undefined,
      });
      const tick3 = await runWorkerTick(restartedWorker);
      assert.equal(tick3.settled.length, 0);
      assert.equal(sandboxCalls, 1);
      assert.ok(
        tick3.skipped.some(
          (entry) =>
            entry.jobId === jobId.toString() &&
            entry.reason === "already_attested",
        ),
      );
    } finally {
      await db.cleanup();
    }
  });

  it("bounds getLogs block ranges (<= 500 blocks), skips other evaluators, and survives transient RPC errors", async () => {
    const { db, evm, usdcAddress, escrowAddress } = await setupEnv();
    try {
      // Submit a job assigned to a different evaluator (bystander).
      const otherJobId = await createFundAndSubmitJob(
        evm,
        usdcAddress,
        escrowAddress,
        computeDeliverableHash(GOOD_FIX_PATCH),
        { evaluatorAddress: TEST_ACCOUNTS.bystander.address },
      );

      const ranges: Array<{ from: bigint; to: bigint }> = [];
      let failOnce = true;
      const wrappedPublicClient = new Proxy(evm.publicClient, {
        get(target, prop, receiver) {
          if (prop === "getLogs") {
            return async (args: { fromBlock?: bigint; toBlock?: bigint }) => {
              if (failOnce) {
                failOnce = false;
                throw new Error("Simulated transient RPC timeout");
              }
              if (args.fromBlock !== undefined && args.toBlock !== undefined) {
                ranges.push({ from: args.fromBlock, to: args.toBlock });
              }
              return target.getLogs(args as Parameters<typeof target.getLogs>[0]);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as unknown as PublicClient;

      const logs: string[] = [];
      const evaluator = new ERC8183Evaluator({
        publicClient: wrappedPublicClient,
        walletClient: evm.createWallet(TEST_ACCOUNTS.evaluator),
        contractAddress: escrowAddress,
        chain: evm.chain,
        sandboxEvaluator: new LocalRunnerEvaluator(),
        signingPrivateKey: privateKeyPem,
      });

      const worker = new ERC8183Worker({
        evaluator,
        prisma: db.prisma,
        chainId: evm.chain.id,
        fromBlock: 0n,
        maxBlockRange: 3n,
        cursorPath: db.cursorPath,
        logger: (line) => logs.push(line),
      });
      assert.ok(worker.maxBlockRange <= MAX_LOG_BLOCK_RANGE);

      // Tick 1 hits simulated RPC error and recovers without throwing.
      const tick1 = await runWorkerTick(worker);
      assert.equal(tick1.errors.length, 1);
      assert.ok(logs.some((l) => l.includes("event=rpc_error")));

      // Tick 2 succeeds, queries bounded windows, and skips mismatched evaluator job.
      const tick2 = await runWorkerTick(worker);
      assert.equal(tick2.errors.length, 0);
      assert.ok(ranges.length > 1);
      for (const r of ranges) {
        assert.ok(r.to - r.from + 1n <= 3n);
      }
      assert.ok(
        tick2.skipped.some(
          (entry) =>
            entry.jobId === otherJobId.toString() &&
            entry.reason === "evaluator_mismatch",
        ),
      );
      assert.equal(tick2.settled.length, 0);

      // Confirm requested maxBlockRange > 500 is clamped down to 500.
      const clampedWorker = new ERC8183Worker({
        evaluator,
        prisma: db.prisma,
        chainId: evm.chain.id,
        maxBlockRange: 10_000n,
        logger: () => undefined,
      });
      assert.equal(clampedWorker.maxBlockRange, 500n);
    } finally {
      await db.cleanup();
    }
  });
});
