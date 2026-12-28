import {
  createPrivateKey,
  createPublicKey,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  getPublicVerificationKeyPem,
  signReceiptPayload,
  verifyReceiptSignature,
} from "@realm/domain";
import { keccak256, toBytes, type Address, type Hex } from "viem";
import type {
  AttestationBundle,
  AttestationPayload,
  BuildAttestationInput,
} from "./types.js";

function normalizeForCanonicalJson(value: unknown): unknown {
  if (value === null) {
    return null;
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Canonical JSON does not support NaN or Infinity");
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item === undefined) {
        return null;
      }
      return normalizeForCanonicalJson(item);
    });
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const entry = obj[key];
      if (entry !== undefined) {
        sorted[key] = normalizeForCanonicalJson(entry);
      }
    }
    return sorted;
  }
  throw new Error(`Unsupported value type for canonical JSON: ${typeof value}`);
}

/**
 * Deterministic canonical JSON serialization with recursively sorted object
 * keys and no insignificant whitespace.
 */
export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(normalizeForCanonicalJson(value));
}

/**
 * Computes `keccak256` over the UTF-8 bytes of a string.
 */
export function hashUtf8(text: string): Hex {
  return keccak256(toBytes(text));
}

/**
 * Computes `keccak256` over the canonical JSON encoding of a value.
 */
export function hashCanonicalJson(value: unknown): Hex {
  return hashUtf8(canonicalizeJson(value));
}

/**
 * Computes the canonical `bytes32` deliverable commitment for a Provider's
 * off-chain `fixPatch`. Matches the exact hash submitted on-chain via
 * `submit(jobId, deliverable, optParams)` and checked before sandbox execution.
 */
export function computeDeliverableHash(fixPatch: string): Hex {
  if (typeof fixPatch !== "string") {
    throw new Error("fixPatch must be a string");
  }
  return hashCanonicalJson({ fixPatch });
}

function parseOptionalPrivateKey(key: string | KeyObject): KeyObject {
  if (typeof key !== "string") {
    if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") {
      throw new Error("signingPrivateKey must be an Ed25519 private key");
    }
    return key;
  }
  const normalized = key.trim().replaceAll("\\n", "\n");
  if (normalized.length === 0) {
    throw new Error("signingPrivateKey is empty");
  }
  const keyObject = normalized.includes("BEGIN PRIVATE KEY")
    ? createPrivateKey({ key: normalized, format: "pem" })
    : createPrivateKey({
        key: Buffer.from(normalized, "base64"),
        format: "der",
        type: "pkcs8",
      });
  if (keyObject.type !== "private" || keyObject.asymmetricKeyType !== "ed25519") {
    throw new Error("signingPrivateKey must be an Ed25519 private key");
  }
  return keyObject;
}

function signCanonicalPayload(
  canonicalPayload: string,
  overrideKey?: string | KeyObject,
): { signature: string; publicKeyPem: string } {
  if (overrideKey === undefined) {
    // Reuse @realm/domain's Ed25519 signing helpers & RECEIPT_SIGNING_PRIVATE_KEY directly.
    const signature = signReceiptPayload(canonicalPayload);
    const publicKeyPem = getPublicVerificationKeyPem();
    return { signature, publicKeyPem };
  }

  const privateKey = parseOptionalPrivateKey(overrideKey);
  const signature = sign(
    null,
    Buffer.from(canonicalPayload, "utf8"),
    privateKey,
  ).toString("base64");
  const publicKeyPem = createPublicKey(privateKey)
    .export({ type: "spki", format: "pem" })
    .toString();

  return { signature, publicKeyPem };
}

function serializeAttestationBundleBody(
  payload: AttestationPayload,
  publicKeyPem: string,
  signature: string,
): string {
  return canonicalizeJson({
    payload,
    publicKeyPem,
    signature,
  });
}

/**
 * Packages evaluation evidence into a canonical, Ed25519-signed attestation
 * bundle and derives `reasonHash = keccak256(canonicalBundle)` for ERC-8183's
 * on-chain `reason` parameter.
 */
export function buildAttestationBundle(
  input: BuildAttestationInput,
): AttestationBundle {
  const payload: AttestationPayload = {
    chainId: input.chainId,
    contractAddress: input.contractAddress.toLowerCase() as Address,
    deliverableHash: input.deliverableHash.toLowerCase() as Hex,
    durationMs: input.durationMs,
    evaluatedAt: input.evaluatedAt ?? new Date().toISOString(),
    exitCode: input.exitCode,
    jobId: typeof input.jobId === "bigint" ? input.jobId.toString() : input.jobId,
    outcome: input.outcome,
    stderrHash: hashUtf8(input.stderr),
    stdoutHash: hashUtf8(input.stdout),
    timedOut: input.timedOut,
  };

  const canonicalPayload = canonicalizeJson(payload);
  const { signature, publicKeyPem } = signCanonicalPayload(
    canonicalPayload,
    input.signingPrivateKey,
  );
  const canonicalBundle = serializeAttestationBundleBody(
    payload,
    publicKeyPem,
    signature,
  );
  const reasonHash = hashUtf8(canonicalBundle);

  return {
    payload,
    canonicalPayload,
    signature,
    publicKeyPem,
    canonicalBundle,
    reasonHash,
  };
}

/**
 * Verifies an attestation bundle's canonical encoding, Ed25519 signature
 * (via `@realm/domain`'s `verifyReceiptSignature`), and `reasonHash`.
 */
export function verifyAttestationBundle(
  bundle: AttestationBundle,
  expectedPublicKey?: string | KeyObject,
): boolean {
  const expectedCanonicalPayload = canonicalizeJson(bundle.payload);
  if (bundle.canonicalPayload !== expectedCanonicalPayload) {
    return false;
  }

  const keyToCheck = expectedPublicKey ?? bundle.publicKeyPem;
  if (!verifyReceiptSignature(bundle.canonicalPayload, bundle.signature, keyToCheck)) {
    return false;
  }

  const expectedCanonicalBundle = serializeAttestationBundleBody(
    bundle.payload,
    bundle.publicKeyPem,
    bundle.signature,
  );
  if (bundle.canonicalBundle !== expectedCanonicalBundle) {
    return false;
  }

  return hashUtf8(bundle.canonicalBundle) === bundle.reasonHash;
}
