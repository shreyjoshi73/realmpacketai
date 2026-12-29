import {
  getErc8183AttestationByReasonHash,
  getPublicVerificationKeyPem,
  verifyReceiptSignature,
  type PrismaClient,
} from "@realm/domain";
import {
  hashUtf8,
  verifyAttestationBundle,
  type AttestationBundle,
} from "@realm/erc8183-evaluator";

export interface AttestationVerificationDetail {
  signatureValid: boolean;
  reasonHashMatches: boolean;
  verified: boolean;
  matchesServerKey?: boolean;
}

export interface VerifiedAttestationResponse {
  attestation: {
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
    createdAt: Date;
  };
  bundle: AttestationBundle | null;
  verification: AttestationVerificationDetail;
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
 * Fetches an ERC-8183 attestation by `reasonHash` and performs live
 * cryptographic verification (Ed25519 signature + canonical encoding +
 * recomputed `reasonHash` equality check).
 */
export async function verifyStoredAttestationByReasonHash(
  prisma: PrismaClient,
  reasonHash: string,
): Promise<VerifiedAttestationResponse | null> {
  const attestation = await getErc8183AttestationByReasonHash(
    prisma,
    reasonHash,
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
      },
    };
  }

  const bundle = parsed;
  const signatureValid = verifyReceiptSignature(
    bundle.canonicalPayload,
    bundle.signature,
    bundle.publicKeyPem,
  );
  const recomputedReasonHash = hashUtf8(bundle.canonicalBundle);
  const reasonHashMatches =
    recomputedReasonHash.toLowerCase() === attestation.reasonHash.toLowerCase() &&
    bundle.reasonHash.toLowerCase() === attestation.reasonHash.toLowerCase();
  const bundleIntegrityValid = verifyAttestationBundle(bundle);
  const verified = bundleIntegrityValid && reasonHashMatches;

  let matchesServerKey: boolean | undefined;
  try {
    const serverKeyPem = getPublicVerificationKeyPem();
    matchesServerKey =
      bundle.publicKeyPem.trim() === serverKeyPem.trim();
  } catch {
    matchesServerKey = undefined;
  }

  return {
    attestation,
    bundle,
    verification: {
      signatureValid,
      reasonHashMatches,
      verified,
      ...(matchesServerKey !== undefined ? { matchesServerKey } : {}),
    },
  };
}
