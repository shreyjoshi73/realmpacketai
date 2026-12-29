import { verifyReceiptSignature } from "@realm/domain";
import {
  hashUtf8,
  verifyAttestationBundle,
  type AttestationBundle,
  type Erc8183EvaluatorInfo,
  type SupportedErc8183Network,
} from "@realm/erc8183-evaluator";
import { NextResponse } from "next/server";
import snapshotData from "@/data/base-sepolia-attestations.json";

export const PUBLIC_VERIFIER_DISABLED_ERROR =
  "Disabled in read-only public verifier mode";

export interface PublicAttestationRecord {
  id: string;
  reasonHash: string;
  chainId: number;
  contractAddress: string;
  jobId: string;
  deliverableHash: string;
  outcome: string;
  txHash: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  bundleJson: string;
  createdAt: string;
}

export interface PublicAttestationListItem {
  id: string;
  reasonHash: string;
  chainId: number;
  contractAddress: string;
  jobId: string;
  deliverableHash: string;
  outcome: string;
  txHash: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  createdAt: string;
}

export interface PublicVerifiedAttestationResponse {
  attestation: PublicAttestationRecord;
  bundle: AttestationBundle | null;
  verification: {
    signatureValid: boolean;
    reasonHashMatches: boolean;
    verified: boolean;
    matchesServerKey: boolean;
  };
}

export interface ListPublicAttestationsOptions {
  chainId?: number;
  contractAddress?: string;
  jobId?: string;
  limit?: number;
}

export interface PublicDeploymentInfo {
  chainId: number;
  networkName: string;
  explorerBaseUrl: string;
  exportedAt: string;
  deployment: {
    deployedAt: string;
    deployerAddress: string;
    evaluatorAddress: string;
    mockUsdcAddress: string;
    escrowAddress: string;
    mockUsdcTxHash: string;
    escrowTxHash: string;
  };
}

/**
 * Returns deployment and network metadata from the bundled public Base Sepolia snapshot.
 */
export function getPublicDeploymentInfo(): PublicDeploymentInfo {
  return {
    chainId: snapshotData.chainId,
    networkName: snapshotData.networkName,
    explorerBaseUrl: snapshotData.explorerBaseUrl,
    exportedAt: snapshotData.exportedAt,
    deployment: { ...snapshotData.deployment },
  };
}

/**
 * Returns true when running as the zero-cost, read-only public Vercel verifier.
 */
export function isPublicVerifierMode(): boolean {
  return process.env.PUBLIC_VERIFIER_MODE === "true";
}

/**
 * Standard 403 JSON response returned by mutating endpoints in public verifier mode.
 */
export function publicVerifierDisabledResponse(): NextResponse {
  return NextResponse.json(
    { error: PUBLIC_VERIFIER_DISABLED_ERROR },
    { status: 403 },
  );
}

/**
 * Returns the statically bundled public ERC-8183 evaluator identity metadata
 * derived from `deployments/base-sepolia.json` and the public Ed25519 SPKI key.
 */
export function getPublicEvaluatorInfo(): Erc8183EvaluatorInfo {
  const supportedNetworks: SupportedErc8183Network[] =
    snapshotData.evaluator.supportedNetworks.map((net) => ({
      chainId: net.chainId,
      name: net.name,
      kind: net.kind === "testnet" ? "testnet" : "local",
      ...(net.rpcEnvVar ? { rpcEnvVar: net.rpcEnvVar } : {}),
    }));

  return {
    evaluatorAddress: snapshotData.evaluator
      .evaluatorAddress as Erc8183EvaluatorInfo["evaluatorAddress"],
    ed25519PublicKeyPem: snapshotData.evaluator.ed25519PublicKeyPem,
    allowSelfEvaluation: false,
    sandboxDriver:
      snapshotData.evaluator.sandboxDriver === "e2b" ? "e2b" : "local",
    supportedNetworks,
  };
}

/**
 * Lists attestations from the statically bundled public Base Sepolia snapshot
 * with zero Prisma/SQLite access.
 */
export function listPublicAttestations(
  options?: ListPublicAttestationsOptions,
): PublicAttestationRecord[] {
  let rows: PublicAttestationRecord[] = snapshotData.attestations.map(
    (row) => ({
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
      createdAt: row.createdAt,
    }),
  );

  if (options?.chainId !== undefined) {
    if (!Number.isInteger(options.chainId) || options.chainId <= 0) {
      return [];
    }
    rows = rows.filter((row) => row.chainId === options.chainId);
  }
  if (options?.contractAddress) {
    const normalized = options.contractAddress.trim().toLowerCase();
    rows = rows.filter(
      (row) => row.contractAddress.toLowerCase() === normalized,
    );
  }
  if (options?.jobId) {
    const targetJobId = options.jobId.trim();
    rows = rows.filter((row) => row.jobId === targetJobId);
  }
  if (options?.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit <= 0) {
      return [];
    }
    rows = rows.slice(0, Math.min(options.limit, 200));
  }

  return rows;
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

/**
 * Looks up a Base Sepolia attestation in the bundled public snapshot and runs
 * live cryptographic verification (Ed25519 signature + canonical bundle encoding
 * + recomputed `reasonHash` check) with zero Prisma/SQLite access.
 */
export function verifyPublicAttestationByReasonHash(
  reasonHash: string,
): PublicVerifiedAttestationResponse | null {
  const normalized = reasonHash.trim().toLowerCase();
  const attestation = listPublicAttestations().find(
    (row) => row.reasonHash.toLowerCase() === normalized,
  );
  if (!attestation) {
    return null;
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(attestation.bundleJson);
  } catch {
    return {
      attestation,
      bundle: null,
      verification: {
        signatureValid: false,
        reasonHashMatches: false,
        verified: false,
        matchesServerKey: false,
      },
    };
  }

  if (!isAttestationBundle(parsed)) {
    return {
      attestation,
      bundle: null,
      verification: {
        signatureValid: false,
        reasonHashMatches: false,
        verified: false,
        matchesServerKey: false,
      },
    };
  }

  const bundle = parsed;
  const expectedKeyPem = snapshotData.evaluator.ed25519PublicKeyPem;
  const signatureValid = verifyReceiptSignature(
    bundle.canonicalPayload,
    bundle.signature,
    bundle.publicKeyPem,
  );
  const recomputedReasonHash = hashUtf8(bundle.canonicalBundle);
  const reasonHashMatches =
    recomputedReasonHash.toLowerCase() ===
      attestation.reasonHash.toLowerCase() &&
    bundle.reasonHash.toLowerCase() === attestation.reasonHash.toLowerCase();
  const bundleIntegrityValid = verifyAttestationBundle(bundle, expectedKeyPem);
  const matchesServerKey =
    bundle.publicKeyPem.trim() === expectedKeyPem.trim();
  const verified = bundleIntegrityValid && reasonHashMatches && matchesServerKey;

  return {
    attestation,
    bundle,
    verification: {
      signatureValid,
      reasonHashMatches,
      verified,
      matchesServerKey,
    },
  };
}
