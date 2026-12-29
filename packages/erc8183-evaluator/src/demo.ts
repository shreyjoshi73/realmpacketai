import type { KeyObject } from "node:crypto";
import { LocalRunnerEvaluator } from "@realm/sandbox";
import { zeroAddress, type Address, type Hex } from "viem";
import { ERC8183_ABI, MOCK_ERC20_ABI } from "./abi.js";
import { computeDeliverableHash } from "./attestation.js";
import { compileContracts } from "./compile-contracts.js";
import { ERC8183Evaluator } from "./evaluator.js";
import { TEST_ACCOUNTS, createLocalEvm, type LocalEvm } from "./local-evm.js";
import type { EvaluationDecision, JobEvidence } from "./types.js";

const DEMO_BUDGET_USDC = 100_000_000n; // 100 * 10^6

const DEMO_BASE_FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "erc8183-demo-fixture", type: "module" }),
  "discount.js": [
    "export function applyDiscount(price, percent) {",
    "  // Bug: adds discount instead of subtracting it.",
    "  return price + (price * percent) / 100;",
    "}",
  ].join("\n"),
};

const DEMO_TEST_FILES: string[] = [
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
];

const DEMO_TEST_COMMAND = "node discount.test.js";

const DEMO_GOOD_FIX_PATCH = JSON.stringify({
  "discount.js": [
    "export function applyDiscount(price, percent) {",
    "  return price - (price * percent) / 100;",
    "}",
  ].join("\n"),
});

const DEMO_BAD_FIX_PATCH = JSON.stringify({
  "discount.js": [
    "export function applyDiscount(price, percent) {",
    "  return price;",
    "}",
  ].join("\n"),
});

function buildDemoEvidence(fixPatch: string): JobEvidence {
  return {
    repositorySnapshot: JSON.stringify(DEMO_BASE_FILES),
    testFiles: DEMO_TEST_FILES,
    fixPatch,
    testCommand: DEMO_TEST_COMMAND,
    timeoutMs: 10_000,
  };
}

async function deployDemoContracts(evm: LocalEvm): Promise<{
  usdcAddress: Address;
  escrowAddress: Address;
}> {
  const compiled = compileContracts();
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
  if (usdcReceipt.status !== "success" || !usdcReceipt.contractAddress) {
    throw new Error("Failed to deploy MockUSDC on local EVM");
  }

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
  if (escrowReceipt.status !== "success" || !escrowReceipt.contractAddress) {
    throw new Error("Failed to deploy ERC8183Escrow on local EVM");
  }

  return {
    usdcAddress: usdcReceipt.contractAddress,
    escrowAddress: escrowReceipt.contractAddress,
  };
}

async function createFundAndSubmitJob(
  evm: LocalEvm,
  usdcAddress: Address,
  escrowAddress: Address,
  description: string,
  deliverableHash: Hex,
): Promise<bigint> {
  const clientWallet = evm.createWallet(TEST_ACCOUNTS.client);
  const providerWallet = evm.createWallet(TEST_ACCOUNTS.provider);

  const mintHash = await clientWallet.writeContract({
    address: usdcAddress,
    abi: MOCK_ERC20_ABI,
    functionName: "mint",
    args: [TEST_ACCOUNTS.client.address, DEMO_BUDGET_USDC],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: mintHash });

  const createHash = await clientWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "createJob",
    args: [
      TEST_ACCOUNTS.provider.address,
      TEST_ACCOUNTS.evaluator.address,
      evm.getTimestamp() + 3600n,
      description,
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
    args: [jobId, DEMO_BUDGET_USDC, "0x"],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: budgetHash });

  const approveHash = await clientWallet.writeContract({
    address: usdcAddress,
    abi: MOCK_ERC20_ABI,
    functionName: "approve",
    args: [escrowAddress, DEMO_BUDGET_USDC],
    account: TEST_ACCOUNTS.client,
    chain: evm.chain,
  });
  await evm.publicClient.waitForTransactionReceipt({ hash: approveHash });

  const fundHash = await clientWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "fund",
    args: [jobId, DEMO_BUDGET_USDC, "0x"],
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

export interface LocalEvmDemoJobResult {
  label: "happy-path" | "failing-fix";
  description: string;
  jobId: string;
  deliverableHash: Hex;
  testCommand: string;
  baseFilesJson: string;
  testFilesJson: string;
  fixPatchJson: string;
  decision: EvaluationDecision;
}

export interface LocalEvmDemoResult {
  chainId: number;
  usdcAddress: Address;
  escrowAddress: Address;
  evaluatorAddress: Address;
  clientAddress: Address;
  providerAddress: Address;
  jobs: LocalEvmDemoJobResult[];
}

export interface RunLocalEvmDemoOptions {
  chainId?: number;
  signingPrivateKey?: string | KeyObject;
}

/**
 * Runs one happy-path (`COMPLETE`) ERC-8183 job and one failing-fix (`REJECT`)
 * ERC-8183 job on an isolated in-process JS EVM using `LocalRunnerEvaluator`.
 */
export async function runLocalEvmDemo(
  options?: RunLocalEvmDemoOptions,
): Promise<LocalEvmDemoResult> {
  const chainId = options?.chainId ?? 31337;
  const evm = await createLocalEvm({
    chainId,
    initialAccounts: [
      TEST_ACCOUNTS.client.address,
      TEST_ACCOUNTS.provider.address,
      TEST_ACCOUNTS.evaluator.address,
    ],
  });

  const { usdcAddress, escrowAddress } = await deployDemoContracts(evm);

  const evaluator = new ERC8183Evaluator({
    publicClient: evm.publicClient,
    walletClient: evm.createWallet(TEST_ACCOUNTS.evaluator),
    contractAddress: escrowAddress,
    chain: evm.chain,
    sandboxEvaluator: new LocalRunnerEvaluator(),
    signingPrivateKey: options?.signingPrivateKey,
  });

  const baseFilesJson = JSON.stringify(DEMO_BASE_FILES);
  const testFilesJson = JSON.stringify(DEMO_TEST_FILES);

  // 1. Happy-path job (passing fix -> COMPLETE, pays provider).
  const goodDeliverableHash = computeDeliverableHash(DEMO_GOOD_FIX_PATCH);
  const goodJobId = await createFundAndSubmitJob(
    evm,
    usdcAddress,
    escrowAddress,
    "Fix applyDiscount sign bug (passing patch)",
    goodDeliverableHash,
  );
  const goodDecision = await evaluator.evaluateSubmittedJob(
    goodJobId,
    buildDemoEvidence(DEMO_GOOD_FIX_PATCH),
  );

  // 2. Failing-fix job (failing fix -> REJECT, refunds client).
  const badDeliverableHash = computeDeliverableHash(DEMO_BAD_FIX_PATCH);
  const badJobId = await createFundAndSubmitJob(
    evm,
    usdcAddress,
    escrowAddress,
    "Fix applyDiscount sign bug (failing patch)",
    badDeliverableHash,
  );
  const badDecision = await evaluator.evaluateSubmittedJob(
    badJobId,
    buildDemoEvidence(DEMO_BAD_FIX_PATCH),
  );

  return {
    chainId,
    usdcAddress,
    escrowAddress,
    evaluatorAddress: TEST_ACCOUNTS.evaluator.address,
    clientAddress: TEST_ACCOUNTS.client.address,
    providerAddress: TEST_ACCOUNTS.provider.address,
    jobs: [
      {
        label: "happy-path",
        description: "Fix applyDiscount sign bug (passing patch)",
        jobId: goodJobId.toString(),
        deliverableHash: goodDeliverableHash,
        testCommand: DEMO_TEST_COMMAND,
        baseFilesJson,
        testFilesJson,
        fixPatchJson: DEMO_GOOD_FIX_PATCH,
        decision: goodDecision,
      },
      {
        label: "failing-fix",
        description: "Fix applyDiscount sign bug (failing patch)",
        jobId: badJobId.toString(),
        deliverableHash: badDeliverableHash,
        testCommand: DEMO_TEST_COMMAND,
        baseFilesJson,
        testFilesJson,
        fixPatchJson: DEMO_BAD_FIX_PATCH,
        decision: badDecision,
      },
    ],
  };
}
