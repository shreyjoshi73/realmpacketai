import { getPublicVerificationKeyPem } from "@realm/domain";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export interface SupportedErc8183Network {
  chainId: number;
  name: string;
  kind: "testnet" | "local";
  rpcEnvVar?: string;
}

export interface Erc8183EvaluatorInfo {
  evaluatorAddress: Address | null;
  ed25519PublicKeyPem: string | null;
  allowSelfEvaluation: false;
  sandboxDriver: "e2b" | "local";
  supportedNetworks: SupportedErc8183Network[];
}

export const SUPPORTED_ERC8183_NETWORKS: SupportedErc8183Network[] = [
  {
    chainId: 84532,
    name: "Base Sepolia",
    kind: "testnet",
    rpcEnvVar: "BASE_SEPOLIA_RPC_URL",
  },
  {
    chainId: 31337,
    name: "Local JS EVM (Demo)",
    kind: "local",
  },
];

/**
 * Safely derives the public EVM evaluator address from
 * `ERC8183_EVALUATOR_PRIVATE_KEY` (or an explicit override) without ever
 * returning or leaking the private key.
 */
export function deriveEvaluatorAddressFromEnv(
  rawKey: string | undefined = process.env.ERC8183_EVALUATOR_PRIVATE_KEY,
): Address | null {
  if (!rawKey) {
    return null;
  }
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const normalized = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(normalized)) {
    return null;
  }
  try {
    return privateKeyToAccount(normalized as Hex).address;
  } catch {
    return null;
  }
}

/**
 * Builds public, secret-free metadata describing the configured ERC-8183
 * evaluator instance.
 */
export function getErc8183EvaluatorInfo(): Erc8183EvaluatorInfo {
  let ed25519PublicKeyPem: string | null = null;
  try {
    ed25519PublicKeyPem = getPublicVerificationKeyPem();
  } catch {
    ed25519PublicKeyPem = null;
  }

  const sandboxDriver: "e2b" | "local" =
    typeof process.env.E2B_API_KEY === "string" &&
    process.env.E2B_API_KEY.trim().length > 0
      ? "e2b"
      : "local";

  return {
    evaluatorAddress: deriveEvaluatorAddressFromEnv(),
    ed25519PublicKeyPem,
    allowSelfEvaluation: false,
    sandboxDriver,
    supportedNetworks: SUPPORTED_ERC8183_NETWORKS,
  };
}
