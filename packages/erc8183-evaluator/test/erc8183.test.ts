import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { before, describe, it } from "node:test";
import { verifyReceiptSignature } from "@realm/domain";
import { LocalRunnerEvaluator } from "@realm/sandbox";
import { zeroAddress, type Address, type Hex } from "viem";
import {
  ERC8183Evaluator,
  ERC8183_ABI,
  JobStatus,
  MOCK_ERC20_ABI,
  buildAttestationBundle,
  canonicalizeJson,
  computeDeliverableHash,
  hashUtf8,
  verifyAttestationBundle,
  type JobEvidence,
} from "../src/index.js";
import { compileContracts, type CompiledContracts } from "./compile-contracts.js";
import { TEST_ACCOUNTS, createLocalEvm, type LocalEvm } from "./local-evm.js";

const HUNDRED_USDC = 100_000_000n; // 100 * 10^6

function makeBugFixEvidence(fixPatch: string): JobEvidence {
  return {
    repositorySnapshot: JSON.stringify({
      "package.json": JSON.stringify({ name: "erc8183-fixture", type: "module" }),
      "discount.js": [
        "export function applyDiscount(price, percent) {",
        "  // Bug: adds discount instead of subtracting it.",
        "  return price + (price * percent) / 100;",
        "}",
      ].join("\n"),
    }),
    testFiles: [
      JSON.stringify({
        path: "discount.test.js",
        content: [
          'import assert from "node:assert/strict";',
          'import { applyDiscount } from "./discount.js";',
          'assert.equal(applyDiscount(100, 20), 80, "20% off 100 should be 80");',
          'assert.equal(applyDiscount(50, 10), 45, "10% off 50 should be 45");',
          'console.log("all discount tests passed");',
        ].join("\n"),
      }),
    ],
    fixPatch,
    testCommand: "node discount.test.js",
    timeoutMs: 10_000,
  };
}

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
  assert.equal(usdcReceipt.status, "success");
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
  assert.equal(escrowReceipt.status, "success");
  assert.ok(escrowReceipt.contractAddress);

  return {
    usdcAddress: usdcReceipt.contractAddress,
    escrowAddress: escrowReceipt.contractAddress,
  };
}

async function createAndFundJob(
  evm: LocalEvm,
  usdcAddress: Address,
  escrowAddress: Address,
  budget: bigint,
  ttlSeconds = 3600n,
  evaluatorAddress: Address = TEST_ACCOUNTS.evaluator.address,
): Promise<bigint> {
  const clientWallet = evm.createWallet(TEST_ACCOUNTS.client);

  const mintHash = await clientWallet.writeContract({
    address: usdcAddress,
    abi: MOCK_ERC20_ABI,
    functionName: "mint",
    args: [TEST_ACCOUNTS.client.address, budget],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: mintHash });

  const expiredAt = evm.getTimestamp() + ttlSeconds;
  const createHash = await clientWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "createJob",
    args: [
      TEST_ACCOUNTS.provider.address,
      evaluatorAddress,
      expiredAt,
      "Fix applyDiscount rounding/sign bug",
      zeroAddress,
    ],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: createHash });

  const nextJobId = await evm.publicClient.readContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "nextJobId",
  });
  const jobId = nextJobId - 1n;

  const budgetHash = await clientWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "setBudget",
    args: [jobId, budget, "0x"],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: budgetHash });

  const approveHash = await clientWallet.writeContract({
    address: usdcAddress,
    abi: MOCK_ERC20_ABI,
    functionName: "approve",
    args: [escrowAddress, budget],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: approveHash });

  const fundHash = await clientWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "fund",
    args: [jobId, budget, "0x"],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: fundHash });

  return jobId;
}

async function submitJob(
  evm: LocalEvm,
  escrowAddress: Address,
  jobId: bigint,
  deliverableHash: Hex,
): Promise<Hex> {
  const providerWallet = evm.createWallet(TEST_ACCOUNTS.provider);
  const txHash = await providerWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "submit",
    args: [jobId, deliverableHash, "0x"],
    account: TEST_ACCOUNTS.provider,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: txHash });
  return txHash;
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

describe("Canonical hashing & Ed25519 attestation helpers", () => {
  it("serializes keys deterministically and detects tampering", () => {
    const a = canonicalizeJson({ z: 1, a: { d: 4, c: 3 }, m: [2, { y: 1, x: 0 }] });
    const b = canonicalizeJson({ m: [2, { x: 0, y: 1 }], a: { c: 3, d: 4 }, z: 1 });
    assert.equal(a, b);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const deliverableHash = computeDeliverableHash(GOOD_FIX_PATCH);

    const bundle = buildAttestationBundle({
      chainId: 31337,
      contractAddress: TEST_ACCOUNTS.evaluator.address,
      jobId: 1n,
      deliverableHash,
      outcome: "COMPLETE",
      exitCode: 0,
      timedOut: false,
      durationMs: 42,
      stdout: "ok",
      stderr: "",
      evaluatedAt: "2026-01-01T00:00:00.000Z",
      signingPrivateKey: privateKey,
    });

    assert.equal(verifyAttestationBundle(bundle, publicKeyPem), true);
    assert.equal(
      verifyReceiptSignature(bundle.canonicalPayload, bundle.signature, publicKeyPem),
      true,
    );
    assert.equal(bundle.reasonHash, hashUtf8(bundle.canonicalBundle));

    const tampered = {
      ...bundle,
      payload: { ...bundle.payload, exitCode: 1 },
    };
    assert.equal(verifyAttestationBundle(tampered, publicKeyPem), false);
  });
});

describe("ERC-8183 Evaluator end-to-end on local JS EVM", () => {
  let compiled: CompiledContracts;
  let evaluatorPublicKeyPem: string;
  let evaluatorPrivateKeyPem: string;

  before(() => {
    compiled = compileContracts();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    evaluatorPrivateKeyPem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    evaluatorPublicKeyPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
  });

  async function setupScenario() {
    const evm = await createLocalEvm({
      initialAccounts: [
        TEST_ACCOUNTS.client.address,
        TEST_ACCOUNTS.provider.address,
        TEST_ACCOUNTS.evaluator.address,
        TEST_ACCOUNTS.bystander.address,
      ],
    });
    const { usdcAddress, escrowAddress } = await deployContracts(evm, compiled);

    const evaluator = new ERC8183Evaluator({
      publicClient: evm.publicClient,
      walletClient: evm.createWallet(TEST_ACCOUNTS.evaluator),
      contractAddress: escrowAddress,
      chain: evm.chain,
      sandboxEvaluator: new LocalRunnerEvaluator(),
      signingPrivateKey: evaluatorPrivateKeyPem,
    });

    return { evm, usdcAddress, escrowAddress, evaluator };
  }

  it("happy path: real passing Node.js bug fix completes job, pays 100e6 MockUSDC, and commits verified attestation hash", async () => {
    const { evm, usdcAddress, escrowAddress, evaluator } = await setupScenario();
    const jobId = await createAndFundJob(evm, usdcAddress, escrowAddress, HUNDRED_USDC);

    assert.equal(await getUsdcBalance(evm, usdcAddress, escrowAddress), HUNDRED_USDC);
    assert.equal(
      await getUsdcBalance(evm, usdcAddress, TEST_ACCOUNTS.client.address),
      0n,
    );

    const deliverableHash = computeDeliverableHash(GOOD_FIX_PATCH);
    await submitJob(evm, escrowAddress, jobId, deliverableHash);

    // Exercise the event-polling watcher (`watchSubmittedJobs` / `pollOnce`).
    const handle = evaluator.watchSubmittedJobs({
      fromBlock: 0n,
      pollIntervalMs: 60_000,
      resolveEvidence: (event) => {
        assert.equal(event.jobId, jobId);
        assert.equal(event.deliverable.toLowerCase(), deliverableHash.toLowerCase());
        return makeBugFixEvidence(GOOD_FIX_PATCH);
      },
    });
    const decisions = await handle.pollOnce();
    handle.stop();

    assert.equal(decisions.length, 1);
    const decision = decisions[0]!;
    assert.equal(decision.outcome, "COMPLETE");
    assert.equal(decision.hashMismatch, false);
    assert.equal(decision.sandboxResult?.exitCode, 0);
    assert.match(decision.sandboxResult?.output ?? "", /all discount tests passed/);

    const job = await evaluator.getJob(jobId);
    assert.equal(job.status, JobStatus.Completed);
    assert.equal(job.reason.toLowerCase(), decision.reasonHash.toLowerCase());
    assert.equal(
      job.reason.toLowerCase(),
      hashUtf8(decision.attestation.canonicalBundle).toLowerCase(),
    );

    assert.equal(
      await getUsdcBalance(evm, usdcAddress, TEST_ACCOUNTS.provider.address),
      HUNDRED_USDC,
    );
    assert.equal(await getUsdcBalance(evm, usdcAddress, escrowAddress), 0n);
    assert.equal(
      verifyAttestationBundle(decision.attestation, evaluatorPublicKeyPem),
      true,
    );
  });

  it("failing fix path: bad patch fails tests, rejects job with non-zero reasonHash, and refunds 100e6 MockUSDC to client", async () => {
    const { evm, usdcAddress, escrowAddress, evaluator } = await setupScenario();
    const jobId = await createAndFundJob(evm, usdcAddress, escrowAddress, HUNDRED_USDC);

    const deliverableHash = computeDeliverableHash(BAD_FIX_PATCH);
    await submitJob(evm, escrowAddress, jobId, deliverableHash);

    const decision = await evaluator.evaluateSubmittedJob(
      jobId,
      makeBugFixEvidence(BAD_FIX_PATCH),
    );

    assert.equal(decision.outcome, "REJECT");
    assert.equal(decision.hashMismatch, false);
    assert.notEqual(decision.sandboxResult?.exitCode, 0);
    assert.notEqual(decision.reasonHash, `0x${"00".repeat(32)}`);

    const job = await evaluator.getJob(jobId);
    assert.equal(job.status, JobStatus.Rejected);
    assert.equal(job.reason.toLowerCase(), decision.reasonHash.toLowerCase());

    assert.equal(
      await getUsdcBalance(evm, usdcAddress, TEST_ACCOUNTS.client.address),
      HUNDRED_USDC,
    );
    assert.equal(
      await getUsdcBalance(evm, usdcAddress, TEST_ACCOUNTS.provider.address),
      0n,
    );
    assert.equal(
      verifyAttestationBundle(decision.attestation, evaluatorPublicKeyPem),
      true,
    );
  });

  it("tamper / hash-mismatch guard: mismatched patch is rejected without executing sandbox code and refunds client", async () => {
    const { evm, usdcAddress, escrowAddress } = await setupScenario();

    let sandboxCalled = false;
    const spyEvaluator = new ERC8183Evaluator({
      publicClient: evm.publicClient,
      walletClient: evm.createWallet(TEST_ACCOUNTS.evaluator),
      contractAddress: escrowAddress,
      chain: evm.chain,
      signingPrivateKey: evaluatorPrivateKeyPem,
      sandboxEvaluator: {
        async evaluate() {
          sandboxCalled = true;
          throw new Error("Sandbox must not execute on deliverable hash mismatch");
        },
      },
    });

    const jobId = await createAndFundJob(evm, usdcAddress, escrowAddress, HUNDRED_USDC);
    // Provider commits hash of GOOD_FIX_PATCH on-chain, then supplies tampered BAD_FIX_PATCH off-chain.
    const committedHash = computeDeliverableHash(GOOD_FIX_PATCH);
    await submitJob(evm, escrowAddress, jobId, committedHash);

    const decision = await spyEvaluator.evaluateSubmittedJob(
      jobId,
      makeBugFixEvidence(BAD_FIX_PATCH),
    );

    assert.equal(sandboxCalled, false);
    assert.equal(decision.hashMismatch, true);
    assert.equal(decision.outcome, "REJECT");
    assert.notEqual(decision.reasonHash, `0x${"00".repeat(32)}`);

    const job = await spyEvaluator.getJob(jobId);
    assert.equal(job.status, JobStatus.Rejected);
    assert.equal(job.reason.toLowerCase(), decision.reasonHash.toLowerCase());
    assert.equal(
      await getUsdcBalance(evm, usdcAddress, TEST_ACCOUNTS.client.address),
      HUNDRED_USDC,
    );
    assert.equal(
      await getUsdcBalance(evm, usdcAddress, TEST_ACCOUNTS.provider.address),
      0n,
    );
    assert.equal(
      verifyAttestationBundle(decision.attestation, evaluatorPublicKeyPem),
      true,
    );
  });

  it("unauthorized caller guard: neither client nor provider can call complete() directly", async () => {
    const { evm, usdcAddress, escrowAddress } = await setupScenario();
    const jobId = await createAndFundJob(evm, usdcAddress, escrowAddress, HUNDRED_USDC);
    const deliverableHash = computeDeliverableHash(GOOD_FIX_PATCH);
    await submitJob(evm, escrowAddress, jobId, deliverableHash);

    const fakeReason = hashUtf8("self-approved");
    const clientWallet = evm.createWallet(TEST_ACCOUNTS.client);
    const providerWallet = evm.createWallet(TEST_ACCOUNTS.provider);

    await assert.rejects(
      clientWallet.writeContract({
        address: escrowAddress,
        abi: ERC8183_ABI,
        functionName: "complete",
        args: [jobId, fakeReason, "0x"],
        account: TEST_ACCOUNTS.client,
        chain: evm.chain,
      }),
    );

    await assert.rejects(
      providerWallet.writeContract({
        address: escrowAddress,
        abi: ERC8183_ABI,
        functionName: "complete",
        args: [jobId, fakeReason, "0x"],
        account: TEST_ACCOUNTS.provider,
        chain: evm.chain,
      }),
    );

    // Also verify client cannot unilaterally reject after submission.
    await assert.rejects(
      clientWallet.writeContract({
        address: escrowAddress,
        abi: ERC8183_ABI,
        functionName: "reject",
        args: [jobId, fakeReason, "0x"],
        account: TEST_ACCOUNTS.client,
        chain: evm.chain,
      }),
    );

    // Confirm escrow remains locked and status is still Submitted.
    const job = await evm.publicClient.readContract({
      address: escrowAddress,
      abi: ERC8183_ABI,
      functionName: "getJob",
      args: [jobId],
    });
    assert.equal(job.status, JobStatus.Submitted);
    assert.equal(await getUsdcBalance(evm, usdcAddress, escrowAddress), HUNDRED_USDC);
  });

  it("refuses self-grading by default, enforces expectedBudget front-running check, and allows permissionless claimRefund after expiry", async () => {
    const { evm, usdcAddress, escrowAddress } = await setupScenario();

    // 1. Self-evaluation refusal.
    const selfJobId = await createAndFundJob(
      evm,
      usdcAddress,
      escrowAddress,
      HUNDRED_USDC,
      3600n,
      TEST_ACCOUNTS.client.address,
    );
    await submitJob(evm, escrowAddress, selfJobId, computeDeliverableHash(GOOD_FIX_PATCH));

    const selfEvaluator = new ERC8183Evaluator({
      publicClient: evm.publicClient,
      walletClient: evm.createWallet(TEST_ACCOUNTS.client),
      contractAddress: escrowAddress,
      chain: evm.chain,
      signingPrivateKey: evaluatorPrivateKeyPem,
    });
    await assert.rejects(
      selfEvaluator.evaluateSubmittedJob(
        selfJobId,
        makeBugFixEvidence(GOOD_FIX_PATCH),
      ),
      /self-evaluation/i,
    );

    // 2. Front-running check on expectedBudget.
    const clientWallet = evm.createWallet(TEST_ACCOUNTS.client);
    const createHash = await clientWallet.writeContract({
      address: escrowAddress,
      abi: ERC8183_ABI,
      functionName: "createJob",
      args: [
        TEST_ACCOUNTS.provider.address,
        TEST_ACCOUNTS.evaluator.address,
        evm.getTimestamp() + 100n,
        "Front-run check",
        zeroAddress,
      ],
      account: TEST_ACCOUNTS.client,
      chain: evm.chain,
    });
    await evm.publicClient.waitForTransactionReceipt({ hash: createHash });
    const jobId2 =
      (await evm.publicClient.readContract({
        address: escrowAddress,
        abi: ERC8183_ABI,
        functionName: "nextJobId",
      })) - 1n;

    await clientWallet.writeContract({
      address: escrowAddress,
      abi: ERC8183_ABI,
      functionName: "setBudget",
      args: [jobId2, HUNDRED_USDC, "0x"],
      account: TEST_ACCOUNTS.client,
      chain: evm.chain,
    });
    await assert.rejects(
      clientWallet.writeContract({
        address: escrowAddress,
        abi: ERC8183_ABI,
        functionName: "fund",
        args: [jobId2, HUNDRED_USDC - 1n, "0x"],
        account: TEST_ACCOUNTS.client,
        chain: evm.chain,
      }),
    );

    // 3. Permissionless claimRefund after expiredAt.
    evm.advanceTime(4000);
    const bystanderWallet = evm.createWallet(TEST_ACCOUNTS.bystander);
    const refundHash = await bystanderWallet.writeContract({
      address: escrowAddress,
      abi: ERC8183_ABI,
      functionName: "claimRefund",
      args: [selfJobId],
      account: TEST_ACCOUNTS.bystander,
      chain: evm.chain,
    });
    await evm.publicClient.waitForTransactionReceipt({ hash: refundHash });

    const expiredJob = await selfEvaluator.getJob(selfJobId);
    assert.equal(expiredJob.status, JobStatus.Expired);
    assert.equal(
      await getUsdcBalance(evm, usdcAddress, TEST_ACCOUNTS.client.address),
      HUNDRED_USDC,
    );
  });
});
