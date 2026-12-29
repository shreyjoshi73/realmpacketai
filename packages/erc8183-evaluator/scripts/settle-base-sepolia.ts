import {
  PrismaClient,
  getPublicVerificationKeyPem,
  recordErc8183Attestation,
  upsertErc8183Evidence,
} from "@realm/domain";
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  http,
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
import { computeDeliverableHash } from "../src/attestation.js";
import { ERC8183Evaluator } from "../src/evaluator.js";
import type { JobEvidence } from "../src/types.js";
import {
  BASESCAN_SEPOLIA_URL,
  BASE_SEPOLIA_CHAIN_ID,
  getBaseSepoliaRpcUrl,
  loadBaseSepoliaAddresses,
  loadPrivateKeyAccount,
} from "./base-sepolia-utils.js";

const JOB_BUDGET_USDC = 100_000_000n; // 100 MockUSDC (6 decimals)
const GAS_TOP_UP_THRESHOLD = parseEther("0.0005");
const GAS_TOP_UP_AMOUNT = parseEther("0.001");
const JOB_TTL_SECONDS = 3_600n;

const DEMO_DESCRIPTION =
  "Fix applyDiscount sign bug (live Base Sepolia ERC-8183 verification)";

const DEMO_BASE_FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "erc8183-sepolia-fixture", type: "module" }),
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

const DEMO_FIX_PATCH = JSON.stringify({
  "discount.js": [
    "export function applyDiscount(price, percent) {",
    "  return price - (price * percent) / 100;",
    "}",
  ].join("\n"),
});

function detectSandboxDriver(): "e2b" | "local" {
  const configured = process.env.SANDBOX_DRIVER?.trim().toLowerCase();
  if (configured === "local") {
    return "local";
  }
  if (configured === "e2b") {
    return "e2b";
  }
  return process.env.E2B_API_KEY?.trim() ? "e2b" : "local";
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

type BaseSepoliaPublicClient = PublicClient<Transport, typeof baseSepolia>;
type BaseSepoliaWalletClient = WalletClient<
  Transport,
  typeof baseSepolia,
  PrivateKeyAccount
>;

async function ensureGasBalance(
  publicClient: BaseSepoliaPublicClient,
  funderWallet: BaseSepoliaWalletClient,
  funderAccount: PrivateKeyAccount,
  label: string,
  recipient: Address,
): Promise<void> {
  const balance = await publicClient.getBalance({ address: recipient });
  console.log(`  ${label} balance: ${formatEther(balance)} ETH`);
  if (balance >= GAS_TOP_UP_THRESHOLD) {
    return;
  }

  const funderBalance = await publicClient.getBalance({
    address: funderAccount.address,
  });
  if (funderBalance <= GAS_TOP_UP_AMOUNT) {
    throw new Error(
      `Client/Deployer wallet ${funderAccount.address} has insufficient Base Sepolia ETH (${formatEther(funderBalance)} ETH) to top up ${label} (${recipient}) with ${formatEther(GAS_TOP_UP_AMOUNT)} ETH.`,
    );
  }

  console.log(
    `  Topping up ${label} (${recipient}) with ${formatEther(GAS_TOP_UP_AMOUNT)} ETH...`,
  );
  const txHash = await funderWallet.sendTransaction({
    account: funderAccount,
    chain: baseSepolia,
    to: recipient,
    value: GAS_TOP_UP_AMOUNT,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") {
    throw new Error(`Gas top-up transaction reverted for ${label}: ${txHash}`);
  }
  console.log(`  Top-up confirmed: ${BASESCAN_SEPOLIA_URL}/tx/${txHash}`);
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

async function main(): Promise<void> {
  const rpcUrl = getBaseSepoliaRpcUrl();
  const { mockUsdcAddress, escrowAddress, source } = loadBaseSepoliaAddresses();

  const clientAccount = loadPrivateKeyAccount("BASE_SEPOLIA_DEPLOYER_PRIVATE_KEY");
  const providerAccount = loadPrivateKeyAccount("BASE_SEPOLIA_PROVIDER_PRIVATE_KEY");
  const evaluatorAccount = loadPrivateKeyAccount("ERC8183_EVALUATOR_PRIVATE_KEY");

  assertDistinctWallets(
    clientAccount.address,
    providerAccount.address,
    evaluatorAccount.address,
  );

  // Preflight check for Ed25519 signing key before spending live testnet gas.
  getPublicVerificationKeyPem();

  const sandboxDriver = detectSandboxDriver();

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
  const evaluatorWallet = createWalletClient({
    account: evaluatorAccount,
    chain: baseSepolia,
    transport: http(rpcUrl),
  });

  console.log(`Network:        Base Sepolia (chainId ${BASE_SEPOLIA_CHAIN_ID})`);
  console.log(`RPC URL:        ${rpcUrl}`);
  console.log(`Contracts from: ${source}`);
  console.log(`MockUSDC:       ${mockUsdcAddress}`);
  console.log(`ERC8183Escrow:  ${escrowAddress}`);
  console.log(`Client:         ${clientAccount.address}`);
  console.log(`Provider:       ${providerAccount.address}`);
  console.log(`Evaluator:      ${evaluatorAccount.address}`);
  console.log(`Sandbox driver: ${sandboxDriver}`);

  console.log("\nChecking gas balances...");
  const clientBalance = await publicClient.getBalance({
    address: clientAccount.address,
  });
  console.log(`  Client balance:   ${formatEther(clientBalance)} ETH`);
  if (clientBalance === 0n) {
    throw new Error(
      `Client/Deployer wallet ${clientAccount.address} has 0 Base Sepolia ETH. Fund it before running settlement.`,
    );
  }

  await ensureGasBalance(
    publicClient,
    clientWallet,
    clientAccount,
    "Provider",
    providerAccount.address,
  );
  await ensureGasBalance(
    publicClient,
    clientWallet,
    clientAccount,
    "Evaluator",
    evaluatorAccount.address,
  );

  const prisma = new PrismaClient();
  try {
    // 1. Client mints 100 MockUSDC, creates job, sets budget, approves, and funds escrow.
    console.log("\n1. Minting 100 MockUSDC and funding ERC-8183 escrow...");
    const mintHash = await clientWallet.writeContract({
      address: mockUsdcAddress,
      abi: MOCK_ERC20_ABI,
      functionName: "mint",
      args: [clientAccount.address, JOB_BUDGET_USDC],
      account: clientAccount,
      chain: baseSepolia,
    });
    await waitForSuccess(publicClient, mintHash, "MockUSDC.mint");

    const latestBlock = await publicClient.getBlock({ blockTag: "latest" });
    const expiredAt = latestBlock.timestamp + JOB_TTL_SECONDS;

    const createHash = await clientWallet.writeContract({
      address: escrowAddress,
      abi: ERC8183_ABI,
      functionName: "createJob",
      args: [
        providerAccount.address,
        evaluatorAccount.address,
        expiredAt,
        DEMO_DESCRIPTION,
        zeroAddress,
      ],
      account: clientAccount,
      chain: baseSepolia,
    });
    const createReceipt = await waitForSuccess(
      publicClient,
      createHash,
      "ERC8183Escrow.createJob",
    );

    const createdLogs = parseEventLogs({
      abi: ERC8183_ABI,
      eventName: "JobCreated",
      logs: createReceipt.logs,
    });
    const createdJobId = createdLogs[0]?.args.jobId;
    if (createdJobId === undefined) {
      throw new Error(
        `Could not extract jobId from JobCreated event in tx ${createHash}`,
      );
    }
    const jobId = createdJobId;
    console.log(`   Created jobId #${jobId.toString()}`);

    const budgetHash = await clientWallet.writeContract({
      address: escrowAddress,
      abi: ERC8183_ABI,
      functionName: "setBudget",
      args: [jobId, JOB_BUDGET_USDC, "0x"],
      account: clientAccount,
      chain: baseSepolia,
    });
    await waitForSuccess(publicClient, budgetHash, "ERC8183Escrow.setBudget");

    const approveHash = await clientWallet.writeContract({
      address: mockUsdcAddress,
      abi: MOCK_ERC20_ABI,
      functionName: "approve",
      args: [escrowAddress, JOB_BUDGET_USDC],
      account: clientAccount,
      chain: baseSepolia,
    });
    await waitForSuccess(publicClient, approveHash, "MockUSDC.approve");

    const fundHash = await clientWallet.writeContract({
      address: escrowAddress,
      abi: ERC8183_ABI,
      functionName: "fund",
      args: [jobId, JOB_BUDGET_USDC, "0x"],
      account: clientAccount,
      chain: baseSepolia,
    });
    await waitForSuccess(publicClient, fundHash, "ERC8183Escrow.fund");
    console.log(`   Funded job #${jobId.toString()} with 100 MockUSDC`);

    // 2. Persist off-chain evidence in Prisma and submit deliverableHash as Provider.
    console.log("\n2. Persisting evidence in Prisma and submitting deliverable...");
    const baseFilesJson = JSON.stringify(DEMO_BASE_FILES);
    const testFilesJson = JSON.stringify(DEMO_TEST_FILES);
    const deliverableHash = computeDeliverableHash(DEMO_FIX_PATCH);

    await upsertErc8183Evidence(prisma, {
      chainId: BASE_SEPOLIA_CHAIN_ID,
      contractAddress: escrowAddress,
      jobId: jobId.toString(),
      deliverableHash,
      testCommand: DEMO_TEST_COMMAND,
      baseFilesJson,
      testFilesJson,
      fixPatchJson: DEMO_FIX_PATCH,
    });

    const submitHash = await providerWallet.writeContract({
      address: escrowAddress,
      abi: ERC8183_ABI,
      functionName: "submit",
      args: [jobId, deliverableHash, "0x"],
      account: providerAccount,
      chain: baseSepolia,
    });
    await waitForSuccess(publicClient, submitHash, "ERC8183Escrow.submit");
    console.log(`   Submitted deliverableHash: ${deliverableHash}`);

    const providerBalanceBefore = await publicClient.readContract({
      address: mockUsdcAddress,
      abi: MOCK_ERC20_ABI,
      functionName: "balanceOf",
      args: [providerAccount.address],
    });

    // 3. Evaluate with default @realm/sandbox driver (E2B when E2B_API_KEY is set)
    //    and settle on Base Sepolia via complete(jobId, reasonHash, "0x").
    console.log(
      `\n3. Evaluating job #${jobId.toString()} via ${sandboxDriver.toUpperCase()} sandbox and settling on-chain...`,
    );
    const evaluator = new ERC8183Evaluator({
      publicClient: publicClient as unknown as PublicClient,
      walletClient: evaluatorWallet as unknown as WalletClient,
      contractAddress: escrowAddress,
      chain: baseSepolia,
      allowSelfEvaluation: false,
    });

    const evidence: JobEvidence = {
      repositorySnapshot: baseFilesJson,
      testFiles: DEMO_TEST_FILES,
      fixPatch: DEMO_FIX_PATCH,
      testCommand: DEMO_TEST_COMMAND,
      timeoutMs: 30_000,
    };

    const decision = await evaluator.evaluateSubmittedJob(jobId, evidence);
    const exitCode = decision.sandboxResult?.exitCode ?? decision.attestation.payload.exitCode;
    const durationMs = decision.attestation.payload.durationMs;

    if (exitCode !== 0 || decision.outcome !== "COMPLETE") {
      throw new Error(
        `Expected passing evaluation (exitCode=0, outcome=COMPLETE), got exitCode=${exitCode}, outcome=${decision.outcome}, tx=${decision.txHash}`,
      );
    }

    const providerBalanceAfter = await publicClient.readContract({
      address: mockUsdcAddress,
      abi: MOCK_ERC20_ABI,
      functionName: "balanceOf",
      args: [providerAccount.address],
    });
    const payoutDelta = providerBalanceAfter - providerBalanceBefore;
    if (payoutDelta !== JOB_BUDGET_USDC) {
      throw new Error(
        `Expected Provider MockUSDC balance to increase by ${JOB_BUDGET_USDC.toString()}, observed delta ${payoutDelta.toString()}`,
      );
    }

    await recordErc8183Attestation(prisma, {
      reasonHash: decision.reasonHash,
      chainId: BASE_SEPOLIA_CHAIN_ID,
      contractAddress: escrowAddress,
      jobId: jobId.toString(),
      deliverableHash,
      outcome: decision.outcome,
      txHash: decision.txHash,
      exitCode: decision.attestation.payload.exitCode,
      timedOut: decision.attestation.payload.timedOut,
      durationMs,
      bundleJson: JSON.stringify(decision.attestation),
    });

    console.log("\nSettlement complete on Base Sepolia!");
    console.log(`  jobId:           ${jobId.toString()}`);
    console.log(`  outcome:         ${decision.outcome} (exitCode ${exitCode})`);
    console.log(`  sandbox driver:  ${sandboxDriver}`);
    console.log(`  sandbox time:    ${durationMs} ms`);
    console.log(`  deliverableHash: ${deliverableHash}`);
    console.log(`  reasonHash:      ${decision.reasonHash}`);
    console.log(`  payout delta:    +${payoutDelta.toString()} (100 MockUSDC)`);
    console.log(`  complete() tx:   ${BASESCAN_SEPOLIA_URL}/tx/${decision.txHash}`);
    console.log("  dashboard:       http://localhost:3000/erc8183");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
