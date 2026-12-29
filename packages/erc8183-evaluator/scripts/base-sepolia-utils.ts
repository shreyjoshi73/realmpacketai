import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const DEFAULT_BASE_SEPOLIA_RPC_URL = "https://sepolia.base.org";
export const BASESCAN_SEPOLIA_URL = "https://sepolia.basescan.org";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
export const DEPLOYMENT_FILE_PATH = path.join(
  REPO_ROOT,
  "deployments",
  "base-sepolia.json",
);

export interface BaseSepoliaDeployment {
  chainId: number;
  deployedAt: string;
  deployerAddress: Address;
  evaluatorAddress: Address | null;
  mockUsdcAddress: Address;
  escrowAddress: Address;
  mockUsdcTxHash: Hex;
  escrowTxHash: Hex;
}

export function getBaseSepoliaRpcUrl(): string {
  const configured = process.env.BASE_SEPOLIA_RPC_URL?.trim();
  return configured && configured.length > 0
    ? configured
    : DEFAULT_BASE_SEPOLIA_RPC_URL;
}

/**
 * Loads a viem `PrivateKeyAccount` from the named environment variable without
 * ever including the key value in returned objects or error messages.
 */
export function loadPrivateKeyAccount(envVarName: string): PrivateKeyAccount {
  const raw = process.env[envVarName];
  if (!raw || raw.trim().length === 0) {
    throw new Error(
      `Missing required environment variable ${envVarName}. Set it in .env or your shell environment.`,
    );
  }
  const trimmed = raw.trim();
  const normalized = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(normalized)) {
    throw new Error(
      `Invalid private key format in ${envVarName}: expected a 32-byte hex string.`,
    );
  }
  return privateKeyToAccount(normalized as Hex);
}

/**
 * Writes public, secret-free deployment metadata to `deployments/base-sepolia.json`.
 */
export function saveBaseSepoliaDeployment(
  deployment: BaseSepoliaDeployment,
): void {
  mkdirSync(path.dirname(DEPLOYMENT_FILE_PATH), { recursive: true });
  writeFileSync(
    DEPLOYMENT_FILE_PATH,
    `${JSON.stringify(deployment, null, 2)}\n`,
    "utf8",
  );
}

/**
 * Resolves `mockUsdcAddress` and `escrowAddress` from
 * `deployments/base-sepolia.json` with optional env var overrides/fallbacks
 * (`ERC8183_MOCK_USDC_ADDRESS`, `ERC8183_ESCROW_ADDRESS`).
 */
export function loadBaseSepoliaAddresses(): {
  mockUsdcAddress: Address;
  escrowAddress: Address;
  source: string;
} {
  let fileDeployment: Partial<BaseSepoliaDeployment> | null = null;
  if (existsSync(DEPLOYMENT_FILE_PATH)) {
    fileDeployment = JSON.parse(
      readFileSync(DEPLOYMENT_FILE_PATH, "utf8"),
    ) as Partial<BaseSepoliaDeployment>;
  }

  const envUsdc = process.env.ERC8183_MOCK_USDC_ADDRESS?.trim();
  const envEscrow = process.env.ERC8183_ESCROW_ADDRESS?.trim();

  const mockUsdcAddress =
    envUsdc && envUsdc.length > 0 ? envUsdc : fileDeployment?.mockUsdcAddress;
  const escrowAddress =
    envEscrow && envEscrow.length > 0
      ? envEscrow
      : fileDeployment?.escrowAddress;

  if (!mockUsdcAddress || !isAddress(mockUsdcAddress)) {
    throw new Error(
      `Missing or invalid MockUSDC address. Run pnpm run erc8183:deploy:sepolia or set ERC8183_MOCK_USDC_ADDRESS.`,
    );
  }
  if (!escrowAddress || !isAddress(escrowAddress)) {
    throw new Error(
      `Missing or invalid ERC8183Escrow address. Run pnpm run erc8183:deploy:sepolia or set ERC8183_ESCROW_ADDRESS.`,
    );
  }

  const source =
    envUsdc || envEscrow
      ? "environment variables"
      : path.relative(REPO_ROOT, DEPLOYMENT_FILE_PATH);

  return {
    mockUsdcAddress,
    escrowAddress,
    source,
  };
}
