import { existsSync, readFileSync } from "node:fs";
import {
  PrismaClient,
  listErc8183Attestations,
  upsertErc8183Evidence,
} from "@realm/domain";
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  http,
  isAddress,
  parseEther,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { ERC8183_ABI, MOCK_ERC20_ABI } from "../src/abi.js";
import { computeDeliverableHash, hashUtf8 } from "../src/attestation.js";
import { deriveEvaluatorAddressFromEnv } from "../src/env.js";
import { JOB_STATUS_NAMES, JobStatus } from "../src/types.js";
import {
  BASESCAN_SEPOLIA_URL,
  BASE_SEPOLIA_CHAIN_ID,
  DEPLOYMENT_FILE_PATH,
  getBaseSepoliaRpcUrl,
  loadBaseSepoliaAddresses,
  loadPrivateKeyAccount,
  type BaseSepoliaDeployment,
} from "./base-sepolia-utils.js";

const JOB_BUDGET_USDC = 100_000_000n; // 100 MockUSDC (6 decimals)
const MIN_GAS_BALANCE = parseEther("0.0001");
const JOB_TTL_SECONDS = 3_600n;
const SETTLEMENT_TIMEOUT_MS = 90_000;
const SETTLEMENT_POLL_MS = 3_000;
const ZERO_BYTES32: Hex = `0x${"00".repeat(32)}`;

const DEMO_BASE_FILES: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "erc8183-sepolia-reject-fixture",
    type: "module",
  }),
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

const GOOD_FIX_PATCH = JSON.stringify({
  "discount.js": [
    "export function applyDiscount(price, percent) {",
    "  return price - (price * percent) / 100;",
    "}",
  ].join("\n"),
});

const BUGGY_FIX_PATCH = JSON.stringify({
  "discount.js": [
    "export function applyDiscount(price, percent) {",
    "  // Intentionally buggy patch: returns original price with no discount.",
    "  return price;",
    "}",
  ].join("\n"),
});

type BaseSepoliaPublicClient = PublicClient<Transport, typeof baseSepolia>;
type BaseSepoliaWalletClient = WalletClient<
  Transport,
  typeof baseSepolia,
  PrivateKeyAccount
>;

interface SubmittedScenario {
  label: string;
  jobId: bigint;
  evidenceDeliverableHash: Hex;
  submittedDeliverableHash: Hex;
  submitTxHash: Hex;
}

function resolveEvaluatorAddress(): Address {
  const fromEnv = deriveEvaluatorAddressFromEnv();
  if (fromEnv) {
    return fromEnv;
  }
  if (existsSync(DEPLOYMENT_FILE_PATH)) {
    const fileDeployment = JSON.parse(
      readFileSync(DEPLOYMENT_FILE_PATH, "utf8"),
    ) as Partial<BaseSepoliaDeployment>;
    if (
      fileDeployment.evaluatorAddress &&
      isAddress(fileDeployment.evaluatorAddress)
    ) {
      return fileDeployment.evaluatorAddress;
    }
  }
  throw new Error(
    "Could not determine evaluator address. Set ERC8183_EVALUATOR_PRIVATE_KEY or ensure deployments/base-sepolia.json contains evaluatorAddress.",
  );
}

function assertDistinctWallets(
  client: Address,
  provider: Address,
  evaluator: Address,
): void {
  const c = client.toLowerCase();
  const p = provider.toLowerCase();
  const e = evaluator.toLowerCase();

  if (c === p || c === e || p === e) {
    throw new Error(
      [
        "Client, Provider, and Evaluator wallets must all be distinct addresses",
        "(required so allowSelfEvaluation: false holds on Base Sepolia).",
        `  Client:    ${client}`,
        `  Provider:  ${provider}`,
        `  Evaluator: ${evaluator}`,
      ].join("\n"),
    );
  }
}

async function assertMinGasBalance(
  publicClient: BaseSepoliaPublicClient,
  label: string,
  address: Address,
): Promise<void> {
  const balance = await publicClient.getBalance({ address });
  console.log(`  ${label} balance: ${formatEther(balance)} ETH`);
  if (balance < MIN_GAS_BALANCE) {
    throw new Error(
      `${label} wallet ${address} has insufficient Base Sepolia ETH (${formatEther(balance)} ETH < required ${formatEther(MIN_GAS_BALANCE)} ETH).`,
    );
  }
}

async function waitForSuccess(
  publicClient: BaseSepoliaPublicClient,
  hash: Hex,
  label: string,
) {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`${label} transaction reverted: ${hash}`);
  }
  return receipt;
}

async function createFundAndSubmitJob(params: {
  publicClient: BaseSepoliaPublicClient;
  clientWallet: BaseSepoliaWalletClient;
  clientAccount: PrivateKeyAccount;
  providerWallet: BaseSepoliaWalletClient;
  providerAccount: PrivateKeyAccount;
  evaluatorAddress: Address;
  escrowAddress: Address;
  mockUsdcAddress: Address;
  prisma: PrismaClient;
  label: string;
  description: string;
  fixPatch: string;
  submittedDeliverableHash: Hex;
}): Promise<SubmittedScenario> {
  const {
    publicClient,
    clientWallet,
    clientAccount,
    providerWallet,
    providerAccount,
    evaluatorAddress,
    escrowAddress,
    mockUsdcAddress,
    prisma,
    label,
    description,
    fixPatch,
    submittedDeliverableHash,
  } = params;

  const latestBlock = await publicClient.getBlock({ blockTag: "latest" });
  const expiredAt = latestBlock.timestamp + JOB_TTL_SECONDS;

  const createHash = await clientWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "createJob",
    args: [
      providerAccount.address,
      evaluatorAddress,
      expiredAt,
      description,
      zeroAddress,
    ],
    account: clientAccount,
    chain: baseSepolia,
  });
  const createReceipt = await waitForSuccess(
    publicClient,
    createHash,
    `${label}: createJob`,
  );

  const createdLogs = parseEventLogs({
    abi: ERC8183_ABI,
    eventName: "JobCreated",
    logs: createReceipt.logs,
  });
  const jobId = createdLogs[0]?.args.jobId;
  if (jobId === undefined) {
    throw new Error(
      `Could not extract jobId from JobCreated event in tx ${createHash}`,
    );
  }

  const budgetHash = await clientWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "setBudget",
    args: [jobId, JOB_BUDGET_USDC, "0x"],
    account: clientAccount,
    chain: baseSepolia,
  });
  await waitForSuccess(publicClient, budgetHash, `${label}: setBudget`);

  const approveHash = await clientWallet.writeContract({
    address: mockUsdcAddress,
    abi: MOCK_ERC20_ABI,
    functionName: "approve",
    args: [escrowAddress, JOB_BUDGET_USDC],
    account: clientAccount,
    chain: baseSepolia,
  });
  await waitForSuccess(publicClient, approveHash, `${label}: MockUSDC.approve`);

  const fundHash = await clientWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "fund",
    args: [jobId, JOB_BUDGET_USDC, "0x"],
    account: clientAccount,
    chain: baseSepolia,
  });
  await waitForSuccess(publicClient, fundHash, `${label}: fund`);

  // Persist off-chain evidence in Prisma before submitting so the running
  // evaluator worker finds it immediately upon discovering JobSubmitted.
  const evidenceDeliverableHash = computeDeliverableHash(fixPatch);
  await upsertErc8183Evidence(prisma, {
    chainId: BASE_SEPOLIA_CHAIN_ID,
    contractAddress: escrowAddress,
    jobId: jobId.toString(),
    deliverableHash: evidenceDeliverableHash,
    testCommand: DEMO_TEST_COMMAND,
    baseFilesJson: JSON.stringify(DEMO_BASE_FILES),
    testFilesJson: JSON.stringify(DEMO_TEST_FILES),
    fixPatchJson: fixPatch,
  });

  const submitTxHash = await providerWallet.writeContract({
    address: escrowAddress,
    abi: ERC8183_ABI,
    functionName: "submit",
    args: [jobId, submittedDeliverableHash, "0x"],
    account: providerAccount,
    chain: baseSepolia,
  });
  await waitForSuccess(publicClient, submitTxHash, `${label}: submit`);

  console.log(`  [${label}] jobId=#${jobId.toString()}`);
  console.log(`    evidence hash:  ${evidenceDeliverableHash}`);
  console.log(`    submitted hash: ${submittedDeliverableHash}`);
  console.log(`    submit() tx:    ${BASESCAN_SEPOLIA_URL}/tx/${submitTxHash}`);

  return {
    label,
    jobId,
    evidenceDeliverableHash,
    submittedDeliverableHash,
    submitTxHash,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const rpcUrl = getBaseSepoliaRpcUrl();
  const { mockUsdcAddress, escrowAddress, source } = loadBaseSepoliaAddresses();

  // Strictly Client + Provider signers — never signs complete() or reject().
  const clientAccount = loadPrivateKeyAccount("BASE_SEPOLIA_DEPLOYER_PRIVATE_KEY");
  const providerAccount = loadPrivateKeyAccount("BASE_SEPOLIA_PROVIDER_PRIVATE_KEY");
  const evaluatorAddress = resolveEvaluatorAddress();

  assertDistinctWallets(
    clientAccount.address,
    providerAccount.address,
    evaluatorAddress,
  );

  const publicClient = createPublicClient({
    chain: baseSepolia,
    transport: http(rpcUrl),
  });
  const clientWallet = createWalletClient({
    account: clientAccount,
    chain: baseSepolia,
    transport: http(rpcUrl),
  });
  const providerWallet = createWalletClient({
    account: providerAccount,
    chain: baseSepolia,
    transport: http(rpcUrl),
  });

  console.log("=== ERC-8183 Base Sepolia Adversarial REJECT Demo ===");
  console.log(`Network:        Base Sepolia (chainId ${BASE_SEPOLIA_CHAIN_ID})`);
  console.log(`RPC URL:        ${rpcUrl}`);
  console.log(`Contracts from: ${source}`);
  console.log(`MockUSDC:       ${mockUsdcAddress}`);
  console.log(`ERC8183Escrow:  ${escrowAddress}`);
  console.log(`Client:         ${clientAccount.address}`);
  console.log(`Provider:       ${providerAccount.address}`);
  console.log(`Evaluator:      ${evaluatorAddress} (autonomous worker daemon)`);
  console.log("===================================================\n");

  console.log("Checking minimum gas balances (>= 0.0001 ETH, no top-up)...");
  await assertMinGasBalance(publicClient, "Client", clientAccount.address);
  await assertMinGasBalance(publicClient, "Provider", providerAccount.address);
  await assertMinGasBalance(publicClient, "Evaluator", evaluatorAddress);

  const prisma = new PrismaClient();
  try {
    // Mint 200 MockUSDC (100 per adversarial scenario) to Client.
    console.log("\n1. Minting 200 MockUSDC (100 per job) to Client...");
    const totalBudget = JOB_BUDGET_USDC * 2n;
    const mintHash = await clientWallet.writeContract({
      address: mockUsdcAddress,
      abi: MOCK_ERC20_ABI,
      functionName: "mint",
      args: [clientAccount.address, totalBudget],
      account: clientAccount,
      chain: baseSepolia,
    });
    await waitForSuccess(publicClient, mintHash, "MockUSDC.mint");

    const clientUsdcAfterMint = await publicClient.readContract({
      address: mockUsdcAddress,
      abi: MOCK_ERC20_ABI,
      functionName: "balanceOf",
      args: [clientAccount.address],
    });

    // 2. Submit both adversarial jobs.
    console.log("\n2. Submitting two adversarial jobs (leaving settlement to worker)...");
    const buggyDeliverableHash = computeDeliverableHash(BUGGY_FIX_PATCH);
    const scenario1 = await createFundAndSubmitJob({
      publicClient,
      clientWallet,
      clientAccount,
      providerWallet,
      providerAccount,
      evaluatorAddress,
      escrowAddress,
      mockUsdcAddress,
      prisma,
      label: "Scenario 1 (Failing Fix)",
      description:
        "Adversarial ERC-8183 test #1: failing patch caught by sandbox",
      fixPatch: BUGGY_FIX_PATCH,
      submittedDeliverableHash: buggyDeliverableHash,
    });

    const tamperedDeliverableHash = hashUtf8("tampered-deliverable");
    const scenario2 = await createFundAndSubmitJob({
      publicClient,
      clientWallet,
      clientAccount,
      providerWallet,
      providerAccount,
      evaluatorAddress,
      escrowAddress,
      mockUsdcAddress,
      prisma,
      label: "Scenario 2 (Tampered Deliverable)",
      description:
        "Adversarial ERC-8183 test #2: tampered deliverable hash blocked pre-sandbox",
      fixPatch: GOOD_FIX_PATCH,
      submittedDeliverableHash: tamperedDeliverableHash,
    });

    const clientUsdcAfterFunding = await publicClient.readContract({
      address: mockUsdcAddress,
      abi: MOCK_ERC20_ABI,
      functionName: "balanceOf",
      args: [clientAccount.address],
    });
    console.log(
      `\n   Client MockUSDC delta after setup: ${(clientUsdcAfterFunding - clientUsdcAfterMint).toString()} (may reflect early worker refund)`,
    );

    // 3. Poll Base Sepolia up to 90s until the running worker rejects both jobs.
    const scenarios = [scenario1, scenario2];
    const deadline = Date.now() + SETTLEMENT_TIMEOUT_MS;
    console.log(
      `\n3. Polling Base Sepolia (up to ${SETTLEMENT_TIMEOUT_MS / 1000}s) for autonomous worker reject() settlements...`,
    );

    const finalJobs = new Map<string, { status: JobStatus; reason: Hex }>();

    while (Date.now() < deadline) {
      let allRejected = true;
      for (const s of scenarios) {
        const job = await publicClient.readContract({
          address: escrowAddress,
          abi: ERC8183_ABI,
          functionName: "getJob",
          args: [s.jobId],
        });
        const status = job.status as JobStatus;
        finalJobs.set(s.jobId.toString(), { status, reason: job.reason });
        if (status !== JobStatus.Rejected) {
          allRejected = false;
        }
      }

      if (allRejected) {
        break;
      }

      const summary = scenarios
        .map((s) => {
          const st = finalJobs.get(s.jobId.toString())?.status;
          const label = st !== undefined ? (JOB_STATUS_NAMES[st] ?? String(st)) : "?";
          return `#${s.jobId.toString()}=${label}`;
        })
        .join(", ");
      console.log(`   waiting... (${summary})`);
      await sleep(SETTLEMENT_POLL_MS);
    }

    for (const s of scenarios) {
      const state = finalJobs.get(s.jobId.toString());
      if (!state || state.status !== JobStatus.Rejected) {
        const label =
          state !== undefined
            ? (JOB_STATUS_NAMES[state.status] ?? String(state.status))
            : "unknown";
        throw new Error(
          `Timed out waiting for autonomous worker to reject ${s.label} (jobId=#${s.jobId.toString()}, current status: ${label}). Ensure "pnpm run erc8183:worker:sepolia" is running.`,
        );
      }
      if (state.reason.toLowerCase() === ZERO_BYTES32) {
        throw new Error(
          `Job #${s.jobId.toString()} was rejected with a zero reasonHash.`,
        );
      }
    }

    // 4. Verify full MockUSDC refund (0 net loss across both 100 MockUSDC jobs).
    // Compare against clientUsdcAfterMint because the autonomous worker may reject
    // and refund Job #1 before Job #2 finishes submitting.
    const clientUsdcAfterRefund = await publicClient.readContract({
      address: mockUsdcAddress,
      abi: MOCK_ERC20_ABI,
      functionName: "balanceOf",
      args: [clientAccount.address],
    });
    const netDelta = clientUsdcAfterRefund - clientUsdcAfterMint;
    if (clientUsdcAfterRefund !== clientUsdcAfterMint) {
      throw new Error(
        `Expected final Client MockUSDC balance to equal post-mint balance (${clientUsdcAfterMint.toString()}, 0 net loss across both 100 MockUSDC jobs), observed ${clientUsdcAfterRefund.toString()} (net delta ${netDelta.toString()})`,
      );
    }

    // 5. Verify both Erc8183Attestation rows exist in Prisma.
    console.log("\nAdversarial REJECT verification complete on Base Sepolia!");
    console.log(
      `  Client MockUSDC net delta vs post-mint: ${netDelta.toString()} (0 net loss across both 100 MockUSDC jobs)`,
    );

    for (const s of scenarios) {
      const jobState = finalJobs.get(s.jobId.toString())!;
      const attestations = await listErc8183Attestations(prisma, {
        chainId: BASE_SEPOLIA_CHAIN_ID,
        contractAddress: escrowAddress,
        jobId: s.jobId.toString(),
        limit: 5,
      });
      const attestation = attestations.find(
        (a) => a.reasonHash.toLowerCase() === jobState.reason.toLowerCase(),
      );
      if (!attestation) {
        throw new Error(
          `Missing Erc8183Attestation row in Prisma for ${s.label} (jobId=#${s.jobId.toString()}, reasonHash=${jobState.reason}).`,
        );
      }
      if (attestation.outcome !== "REJECT") {
        throw new Error(
          `Expected Prisma attestation outcome "REJECT" for jobId=#${s.jobId.toString()}, got "${attestation.outcome}".`,
        );
      }

      console.log(`\n  ${s.label}:`);
      console.log(`    jobId:        ${s.jobId.toString()}`);
      console.log(`    outcome:      ${attestation.outcome} (exitCode=${attestation.exitCode}, durationMs=${attestation.durationMs})`);
      console.log(`    reasonHash:   ${attestation.reasonHash}`);
      console.log(`    reject() tx:  ${BASESCAN_SEPOLIA_URL}/tx/${attestation.txHash}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(message);
  process.exitCode = 1;
});
