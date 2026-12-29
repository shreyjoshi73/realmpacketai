import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  PrismaClient,
  getPublicVerificationKeyPem,
  listErc8183Attestations,
} from "@realm/domain";
import { isAddress } from "viem";
import { hashUtf8, verifyAttestationBundle } from "../src/attestation.js";
import { SUPPORTED_ERC8183_NETWORKS } from "../src/env.js";
import type { AttestationBundle } from "../src/types.js";
import {
  BASESCAN_SEPOLIA_URL,
  BASE_SEPOLIA_CHAIN_ID,
  DEPLOYMENT_FILE_PATH,
  REPO_ROOT,
  type BaseSepoliaDeployment,
} from "./base-sepolia-utils.js";

const OUTPUT_FILE_PATH = path.join(
  REPO_ROOT,
  "apps",
  "dashboard",
  "src",
  "data",
  "base-sepolia-attestations.json",
);

const SECRET_ENV_VARS = [
  "RECEIPT_SIGNING_PRIVATE_KEY",
  "ERC8183_EVALUATOR_PRIVATE_KEY",
  "BASE_SEPOLIA_DEPLOYER_PRIVATE_KEY",
  "BASE_SEPOLIA_PROVIDER_PRIVATE_KEY",
  "E2B_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AGENT_API_KEY",
] as const;

function assertNoSecretsInJson(serialized: string): void {
  const forbiddenMarkers = [
    "BEGIN PRIVATE KEY",
    "BEGIN ENCRYPTED PRIVATE KEY",
    "BEGIN RSA PRIVATE KEY",
    "BEGIN EC PRIVATE KEY",
  ];
  for (const marker of forbiddenMarkers) {
    if (serialized.includes(marker)) {
      throw new Error(
        `Refusing to export snapshot: detected forbidden marker "${marker}" in serialized JSON.`,
      );
    }
  }

  for (const envVar of SECRET_ENV_VARS) {
    const raw = process.env[envVar];
    if (!raw) {
      continue;
    }
    const trimmed = raw.trim();
    // Only check realistic secret values so trivial placeholders cannot false-positive.
    if (trimmed.length >= 12 && serialized.includes(trimmed)) {
      throw new Error(
        `Refusing to export snapshot: detected value of environment variable ${envVar} in serialized JSON.`,
      );
    }
    const withoutPrefix = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
    if (withoutPrefix.length >= 16 && serialized.includes(withoutPrefix)) {
      throw new Error(
        `Refusing to export snapshot: detected hex material from ${envVar} in serialized JSON.`,
      );
    }
    const escapedNewlines = trimmed.replaceAll("\n", "\\n");
    if (escapedNewlines.length >= 16 && serialized.includes(escapedNewlines)) {
      throw new Error(
        `Refusing to export snapshot: detected escaped value from ${envVar} in serialized JSON.`,
      );
    }
  }

  // Also guard against common provider API key prefixes.
  if (/(?:e2b_|sk-ant-|sk-proj-|AIza)[A-Za-z0-9_-]{12,}/.test(serialized)) {
    throw new Error(
      "Refusing to export snapshot: detected string matching an API key pattern.",
    );
  }
}

function loadDeployment(): BaseSepoliaDeployment {
  if (!existsSync(DEPLOYMENT_FILE_PATH)) {
    throw new Error(
      `Missing deployment file: ${DEPLOYMENT_FILE_PATH}. Deploy to Base Sepolia first.`,
    );
  }
  const parsed = JSON.parse(
    readFileSync(DEPLOYMENT_FILE_PATH, "utf8"),
  ) as Partial<BaseSepoliaDeployment>;

  if (
    parsed.chainId !== BASE_SEPOLIA_CHAIN_ID ||
    !parsed.deployedAt ||
    !parsed.deployerAddress ||
    !isAddress(parsed.deployerAddress) ||
    !parsed.evaluatorAddress ||
    !isAddress(parsed.evaluatorAddress) ||
    !parsed.mockUsdcAddress ||
    !isAddress(parsed.mockUsdcAddress) ||
    !parsed.escrowAddress ||
    !isAddress(parsed.escrowAddress) ||
    !parsed.mockUsdcTxHash ||
    !parsed.escrowTxHash
  ) {
    throw new Error(
      `Invalid or incomplete deployment metadata in ${DEPLOYMENT_FILE_PATH}.`,
    );
  }

  return parsed as BaseSepoliaDeployment;
}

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

function isAttestationBundle(value: unknown): value is AttestationBundle {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v.payload === "object" &&
    v.payload !== null &&
    typeof v.canonicalPayload === "string" &&
    typeof v.signature === "string" &&
    typeof v.publicKeyPem === "string" &&
    typeof v.canonicalBundle === "string" &&
    typeof v.reasonHash === "string"
  );
}

async function main(): Promise<void> {
  const deployment = loadDeployment();
  const ed25519PublicKeyPem = getPublicVerificationKeyPem();
  if (!ed25519PublicKeyPem.includes("BEGIN PUBLIC KEY")) {
    throw new Error("Derived verification key is not a valid SPKI public key PEM.");
  }

  const prisma = new PrismaClient();
  try {
    const rows = await listErc8183Attestations(prisma, {
      chainId: BASE_SEPOLIA_CHAIN_ID,
      limit: 200,
    });

    if (rows.length === 0) {
      throw new Error(
        `No Erc8183Attestation rows found for chainId=${BASE_SEPOLIA_CHAIN_ID} in the database.`,
      );
    }

    const attestations = rows.map((row) => {
      const parsedBundle: unknown = JSON.parse(row.bundleJson);
      if (!isAttestationBundle(parsedBundle)) {
        throw new Error(
          `Attestation jobId=${row.jobId} (${row.reasonHash}) has malformed bundleJson.`,
        );
      }
      const recomputedHash = hashUtf8(parsedBundle.canonicalBundle);
      if (recomputedHash.toLowerCase() !== row.reasonHash.toLowerCase()) {
        throw new Error(
          `Attestation jobId=${row.jobId} failed canonical reasonHash check.`,
        );
      }
      if (!verifyAttestationBundle(parsedBundle, ed25519PublicKeyPem)) {
        throw new Error(
          `Attestation jobId=${row.jobId} failed Ed25519 signature verification against derived public key.`,
        );
      }

      return {
        id: row.id,
        reasonHash: row.reasonHash,
        chainId: row.chainId,
        contractAddress: row.contractAddress,
        jobId: row.jobId,
        deliverableHash: row.deliverableHash,
        outcome: row.outcome,
        txHash: row.txHash,
        exitCode: row.exitCode,
        timedOut: row.timedOut,
        durationMs: row.durationMs,
        bundleJson: row.bundleJson,
        createdAt: row.createdAt.toISOString(),
      };
    });

    const snapshot = {
      schemaVersion: 1 as const,
      exportedAt: new Date().toISOString(),
      chainId: BASE_SEPOLIA_CHAIN_ID,
      networkName: "Base Sepolia",
      explorerBaseUrl: BASESCAN_SEPOLIA_URL,
      deployment: {
        deployedAt: deployment.deployedAt,
        deployerAddress: deployment.deployerAddress,
        evaluatorAddress: deployment.evaluatorAddress,
        mockUsdcAddress: deployment.mockUsdcAddress,
        escrowAddress: deployment.escrowAddress,
        mockUsdcTxHash: deployment.mockUsdcTxHash,
        escrowTxHash: deployment.escrowTxHash,
      },
      evaluator: {
        evaluatorAddress: deployment.evaluatorAddress,
        ed25519PublicKeyPem,
        allowSelfEvaluation: false as const,
        sandboxDriver: detectSandboxDriver(),
        supportedNetworks: SUPPORTED_ERC8183_NETWORKS,
      },
      attestations,
    };

    const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
    assertNoSecretsInJson(serialized);

    mkdirSync(path.dirname(OUTPUT_FILE_PATH), { recursive: true });
    writeFileSync(OUTPUT_FILE_PATH, serialized, "utf8");

    console.log(
      `Exported ${attestations.length} verified Base Sepolia attestation(s) to ${path.relative(REPO_ROOT, OUTPUT_FILE_PATH)}`,
    );
    for (const row of attestations) {
      console.log(
        `  jobId=#${row.jobId} outcome=${row.outcome} exitCode=${row.exitCode} durationMs=${row.durationMs} reasonHash=${row.reasonHash} txHash=${row.txHash}`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[export-public-proofs] ERROR: ${message}\n`);
  process.exitCode = 1;
});
