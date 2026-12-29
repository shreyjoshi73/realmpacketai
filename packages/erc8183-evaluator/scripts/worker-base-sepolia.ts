import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { PrismaClient, getPublicVerificationKeyPem } from "@realm/domain";
import {
  createPublicClient,
  createWalletClient,
  http,
  isAddress,
  type Address,
  type PublicClient,
  type WalletClient,
} from "viem";
import { baseSepolia } from "viem/chains";
import { ERC8183Evaluator } from "../src/evaluator.js";
import {
  DEFAULT_WORKER_POLL_INTERVAL_MS,
  ERC8183Worker,
  MAX_LOG_BLOCK_RANGE,
} from "../src/worker.js";
import {
  BASE_SEPOLIA_CHAIN_ID,
  DEPLOYMENT_FILE_PATH,
  REPO_ROOT,
  getBaseSepoliaRpcUrl,
  loadPrivateKeyAccount,
  type BaseSepoliaDeployment,
} from "./base-sepolia-utils.js";

const DEFAULT_CURSOR_PATH = path.join(REPO_ROOT, ".erc8183-worker-cursor.json");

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

function parsePollIntervalMs(raw: string | undefined): number {
  if (!raw || raw.trim().length === 0) {
    return DEFAULT_WORKER_POLL_INTERVAL_MS;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `ERC8183_POLL_INTERVAL_MS must be a positive integer (got "${raw}")`,
    );
  }
  return parsed;
}

function resolveEscrowAddress(): { escrowAddress: Address; source: string } {
  const envEscrow = process.env.ERC8183_ESCROW_ADDRESS?.trim();
  if (envEscrow && envEscrow.length > 0) {
    if (!isAddress(envEscrow)) {
      throw new Error(
        `Invalid ERC8183_ESCROW_ADDRESS: expected a 20-byte hex address.`,
      );
    }
    return { escrowAddress: envEscrow, source: "ERC8183_ESCROW_ADDRESS" };
  }

  if (existsSync(DEPLOYMENT_FILE_PATH)) {
    const fileDeployment = JSON.parse(
      readFileSync(DEPLOYMENT_FILE_PATH, "utf8"),
    ) as Partial<BaseSepoliaDeployment>;
    if (fileDeployment.escrowAddress && isAddress(fileDeployment.escrowAddress)) {
      return {
        escrowAddress: fileDeployment.escrowAddress,
        source: path.relative(REPO_ROOT, DEPLOYMENT_FILE_PATH),
      };
    }
  }

  throw new Error(
    "Missing ERC-8183 escrow address. Run pnpm run erc8183:deploy:sepolia or set ERC8183_ESCROW_ADDRESS.",
  );
}

async function main(): Promise<void> {
  const once = process.argv.includes("--once");
  const rpcUrl = getBaseSepoliaRpcUrl();
  const { escrowAddress, source } = resolveEscrowAddress();
  const evaluatorAccount = loadPrivateKeyAccount("ERC8183_EVALUATOR_PRIVATE_KEY");
  const pollIntervalMs = parsePollIntervalMs(process.env.ERC8183_POLL_INTERVAL_MS);
  const sandboxDriver = detectSandboxDriver();

  // Preflight check for Ed25519 attestation signing key before starting loop.
  getPublicVerificationKeyPem();

  const publicClient = createPublicClient({
    chain: baseSepolia,
    transport: http(rpcUrl),
  });
  const evaluatorWallet = createWalletClient({
    account: evaluatorAccount,
    chain: baseSepolia,
    transport: http(rpcUrl),
  });

  const evaluator = new ERC8183Evaluator({
    publicClient: publicClient as unknown as PublicClient,
    walletClient: evaluatorWallet as unknown as WalletClient,
    contractAddress: escrowAddress,
    chain: baseSepolia,
    allowSelfEvaluation: false,
  });

  const prisma = new PrismaClient();
  const controller = new AbortController();
  const handleSignal = (signal: NodeJS.Signals): void => {
    process.stdout.write(
      `[erc8183-worker] event=shutdown signal=${signal}\n`,
    );
    controller.abort();
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  console.log("=== ERC-8183 Evaluator Worker ===");
  console.log(`Network:        Base Sepolia (chainId ${BASE_SEPOLIA_CHAIN_ID})`);
  console.log(`RPC URL:        ${rpcUrl}`);
  console.log(`Escrow:         ${escrowAddress} (${source})`);
  console.log(`Evaluator:      ${evaluatorAccount.address}`);
  console.log(`Sandbox driver: ${sandboxDriver}`);
  console.log(`Poll interval:  ${pollIntervalMs} ms`);
  console.log(`Max log range:  ${MAX_LOG_BLOCK_RANGE.toString()} blocks`);
  console.log(`Cursor file:    ${DEFAULT_CURSOR_PATH}`);
  console.log(`Mode:           ${once ? "once" : "daemon"}`);
  console.log("=================================\n");

  try {
    const worker = new ERC8183Worker({
      evaluator,
      prisma,
      chainId: BASE_SEPOLIA_CHAIN_ID,
      pollIntervalMs,
      maxBlockRange: MAX_LOG_BLOCK_RANGE,
      cursorPath: DEFAULT_CURSOR_PATH,
      evaluationTimeoutMs: 30_000,
    });

    const summary = await worker.runLoop({ once, signal: controller.signal });
    if (once) {
      console.log(
        `[erc8183-worker] event=once_complete latestBlock=${summary.latestBlock.toString()} windowsScanned=${summary.windowsScanned} eventsSeen=${summary.eventsSeen} settled=${summary.settled.length} waiting=${summary.waitingForEvidence.length} errors=${summary.errors.length}`,
      );
    }
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[erc8183-worker] ERROR: ${message}\n`);
  process.exitCode = 1;
});
