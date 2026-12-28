import {
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import type { Prisma, PrismaClient, Receipt } from "@prisma/client";
import {
  BountyNotFoundError,
  InvalidBountyStateError,
  ReceiptNotFoundError,
  SigningKeyError,
} from "./errors.js";
import {
  DEFAULT_REPUTATION_INCREMENT,
  RECEIPT_KINDS,
  type ReceiptKind,
  type ReceiptPayload,
  type VerifyReceiptResult,
} from "./types.js";

const ED25519_SIGNATURE_BYTES = 64;
const SIGNING_KEY_ENV_VAR = "RECEIPT_SIGNING_PRIVATE_KEY";

function parsePrivateKey(raw: string): KeyObject {
  const normalized = raw.trim().replaceAll("\\n", "\n");
  if (normalized.length === 0) {
    throw new SigningKeyError(
      `Environment variable ${SIGNING_KEY_ENV_VAR} is not set`,
    );
  }

  let keyObject: KeyObject;
  try {
    if (normalized.includes("BEGIN PRIVATE KEY")) {
      keyObject = createPrivateKey({ key: normalized, format: "pem" });
    } else {
      const der = Buffer.from(normalized, "base64");
      keyObject = createPrivateKey({
        key: der,
        format: "der",
        type: "pkcs8",
      });
    }
  } catch {
    // Deliberately omit cause/key contents to avoid ever leaking secret material.
    throw new SigningKeyError(
      `Failed to parse Ed25519 private key from ${SIGNING_KEY_ENV_VAR}`,
    );
  }

  if (keyObject.type !== "private" || keyObject.asymmetricKeyType !== "ed25519") {
    throw new SigningKeyError(
      `${SIGNING_KEY_ENV_VAR} must be an Ed25519 private key`,
    );
  }

  return keyObject;
}

function loadSigningPrivateKey(): KeyObject {
  const raw = process.env[SIGNING_KEY_ENV_VAR];
  if (raw === undefined || raw.trim().length === 0) {
    throw new SigningKeyError(
      `Environment variable ${SIGNING_KEY_ENV_VAR} is not set`,
    );
  }
  return parsePrivateKey(raw);
}

function parsePublicKey(rawOrKey: string | KeyObject): KeyObject {
  if (typeof rawOrKey !== "string") {
    if (rawOrKey.type !== "public" || rawOrKey.asymmetricKeyType !== "ed25519") {
      throw new SigningKeyError("Verification key must be an Ed25519 public key");
    }
    return rawOrKey;
  }

  const normalized = rawOrKey.trim().replaceAll("\\n", "\n");
  if (normalized.length === 0) {
    throw new SigningKeyError("Public verification key is empty");
  }

  let keyObject: KeyObject;
  try {
    if (normalized.includes("BEGIN PUBLIC KEY")) {
      keyObject = createPublicKey({ key: normalized, format: "pem" });
    } else {
      const der = Buffer.from(normalized, "base64");
      keyObject = createPublicKey({
        key: der,
        format: "der",
        type: "spki",
      });
    }
  } catch {
    throw new SigningKeyError("Failed to parse Ed25519 public verification key");
  }

  if (keyObject.type !== "public" || keyObject.asymmetricKeyType !== "ed25519") {
    throw new SigningKeyError("Verification key must be an Ed25519 public key");
  }

  return keyObject;
}

/**
 * Returns the Ed25519 SPKI PEM public verification key derived from the
 * configured environment signing key. Never exposes the private key.
 */
export function getPublicVerificationKeyPem(): string {
  const privateKey = loadSigningPrivateKey();
  const publicKey = createPublicKey(privateKey);
  return publicKey.export({ type: "spki", format: "pem" }).toString();
}

/**
 * Deterministically serializes a receipt payload with fixed, alphabetically
 * sorted keys so identical payloads always sign identically.
 */
export function serializeReceiptPayload(payload: ReceiptPayload): string {
  return JSON.stringify({
    amount: payload.amount,
    bountyId: payload.bountyId,
    buyerId: payload.buyerId,
    kind: payload.kind,
    sellerId: payload.sellerId,
    sequence: payload.sequence,
  });
}

export function signReceiptPayload(canonicalPayload: string): string {
  const privateKey = loadSigningPrivateKey();
  const signature = sign(
    null,
    Buffer.from(canonicalPayload, "utf8"),
    privateKey,
  );
  return signature.toString("base64");
}

export function verifyReceiptSignature(
  canonicalPayload: string,
  signatureBase64: string,
  publicKey?: string | KeyObject,
): boolean {
  if (typeof canonicalPayload !== "string" || typeof signatureBase64 !== "string") {
    return false;
  }

  // Reject malformed base64 strings strictly.
  if (signatureBase64.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(signatureBase64)) {
    return false;
  }

  let signatureBuffer: Buffer;
  try {
    signatureBuffer = Buffer.from(signatureBase64, "base64");
  } catch {
    return false;
  }

  if (signatureBuffer.length !== ED25519_SIGNATURE_BYTES) {
    return false;
  }

  // Ensure canonical base64 encoding (prevents non-canonical trailing padding bits).
  if (signatureBuffer.toString("base64") !== signatureBase64) {
    return false;
  }

  const keyObject =
    publicKey !== undefined
      ? parsePublicKey(publicKey)
      : createPublicKey(loadSigningPrivateKey());

  try {
    return verify(
      null,
      Buffer.from(canonicalPayload, "utf8"),
      keyObject,
      signatureBuffer,
    );
  } catch {
    return false;
  }
}

export async function nextLedgerSequence(
  tx: Prisma.TransactionClient,
): Promise<number> {
  const agg = await tx.ledgerEntry.aggregate({
    _max: { sequence: true },
  });
  return (agg._max.sequence ?? 0) + 1;
}

function toReceiptKind(kind: string): ReceiptKind {
  if ((RECEIPT_KINDS as readonly string[]).includes(kind)) {
    return kind as ReceiptKind;
  }
  throw new InvalidBountyStateError(`Invalid receipt kind: ${kind}`);
}

function payloadMatchesRow(parsed: unknown, receipt: Receipt): boolean {
  if (typeof parsed !== "object" || parsed === null) {
    return false;
  }
  const obj = parsed as Record<string, unknown>;
  return (
    obj.amount === receipt.amount &&
    obj.bountyId === receipt.bountyId &&
    obj.buyerId === receipt.buyerId &&
    obj.kind === receipt.kind &&
    obj.sellerId === receipt.sellerId &&
    obj.sequence === receipt.sequence
  );
}

/**
 * Releases an active escrow hold to the claiming seller, increments the
 * seller's balance and reputation, records ESCROW_RELEASE, and creates a
 * signed PAID receipt. Must be invoked inside an interactive Prisma transaction.
 */
export async function releaseEscrow(
  tx: Prisma.TransactionClient,
  bountyId: string,
  options?: { reputationIncrement?: number },
): Promise<Receipt> {
  const reputationIncrement =
    options?.reputationIncrement ?? DEFAULT_REPUTATION_INCREMENT;

  if (
    !Number.isInteger(reputationIncrement) ||
    !Number.isSafeInteger(reputationIncrement) ||
    reputationIncrement < 0
  ) {
    throw new InvalidBountyStateError(
      "reputationIncrement must be a non-negative integer",
    );
  }

  const bounty = await tx.bounty.findUnique({
    where: { id: bountyId },
    include: { escrowHold: true, claim: true },
  });

  if (!bounty) {
    throw new BountyNotFoundError(bountyId);
  }
  if (!bounty.escrowHold || bounty.escrowHold.status !== "ACTIVE") {
    throw new InvalidBountyStateError(
      `Bounty ${bountyId} does not have an ACTIVE escrow hold`,
    );
  }
  if (!bounty.claim) {
    throw new InvalidBountyStateError(
      `Bounty ${bountyId} has no claiming seller for escrow release`,
    );
  }

  const hold = bounty.escrowHold;
  const sellerId = bounty.claim.sellerId;

  const holdUpdated = await tx.escrowHold.updateMany({
    where: { id: hold.id, status: "ACTIVE" },
    data: { status: "RELEASED" },
  });
  if (holdUpdated.count !== 1) {
    throw new InvalidBountyStateError(
      `Escrow hold for bounty ${bountyId} is no longer ACTIVE`,
    );
  }

  const buyerUpdated = await tx.agent.updateMany({
    where: {
      id: bounty.buyerId,
      escrowedTotal: { gte: hold.amount },
    },
    data: {
      escrowedTotal: { decrement: hold.amount },
    },
  });
  if (buyerUpdated.count !== 1) {
    throw new InvalidBountyStateError(
      `Buyer escrow accounting inconsistency for bounty ${bountyId}`,
    );
  }

  await tx.agent.update({
    where: { id: sellerId },
    data: {
      balance: { increment: hold.amount },
      reputation: { increment: reputationIncrement },
    },
  });

  const sequence = await nextLedgerSequence(tx);
  await tx.ledgerEntry.create({
    data: {
      kind: "ESCROW_RELEASE",
      agentId: sellerId,
      bountyId,
      amount: hold.amount,
      sequence,
    },
  });

  const payload = serializeReceiptPayload({
    amount: hold.amount,
    bountyId,
    buyerId: bounty.buyerId,
    kind: "PAID",
    sellerId,
    sequence,
  });
  const signature = signReceiptPayload(payload);

  return tx.receipt.create({
    data: {
      bountyId,
      kind: "PAID",
      amount: hold.amount,
      buyerId: bounty.buyerId,
      sellerId,
      sequence,
      payload,
      signature,
    },
  });
}

/**
 * Refunds an active escrow hold back to the buyer, records ESCROW_REFUND, and
 * creates a signed REFUNDED receipt. Must be invoked inside an interactive
 * Prisma transaction.
 */
export async function refundEscrow(
  tx: Prisma.TransactionClient,
  bountyId: string,
): Promise<Receipt> {
  const bounty = await tx.bounty.findUnique({
    where: { id: bountyId },
    include: { escrowHold: true },
  });

  if (!bounty) {
    throw new BountyNotFoundError(bountyId);
  }
  if (!bounty.escrowHold || bounty.escrowHold.status !== "ACTIVE") {
    throw new InvalidBountyStateError(
      `Bounty ${bountyId} does not have an ACTIVE escrow hold`,
    );
  }

  const hold = bounty.escrowHold;

  const holdUpdated = await tx.escrowHold.updateMany({
    where: { id: hold.id, status: "ACTIVE" },
    data: { status: "REFUNDED" },
  });
  if (holdUpdated.count !== 1) {
    throw new InvalidBountyStateError(
      `Escrow hold for bounty ${bountyId} is no longer ACTIVE`,
    );
  }

  const buyerUpdated = await tx.agent.updateMany({
    where: {
      id: bounty.buyerId,
      escrowedTotal: { gte: hold.amount },
    },
    data: {
      balance: { increment: hold.amount },
      escrowedTotal: { decrement: hold.amount },
    },
  });
  if (buyerUpdated.count !== 1) {
    throw new InvalidBountyStateError(
      `Buyer escrow accounting inconsistency for bounty ${bountyId}`,
    );
  }

  const sequence = await nextLedgerSequence(tx);
  await tx.ledgerEntry.create({
    data: {
      kind: "ESCROW_REFUND",
      agentId: bounty.buyerId,
      bountyId,
      amount: hold.amount,
      sequence,
    },
  });

  const payload = serializeReceiptPayload({
    amount: hold.amount,
    bountyId,
    buyerId: bounty.buyerId,
    kind: "REFUNDED",
    sellerId: null,
    sequence,
  });
  const signature = signReceiptPayload(payload);

  return tx.receipt.create({
    data: {
      bountyId,
      kind: "REFUNDED",
      amount: hold.amount,
      buyerId: bounty.buyerId,
      sellerId: null,
      sequence,
      payload,
      signature,
    },
  });
}

/**
 * Verifies a stored receipt's Ed25519 signature, canonical payload encoding,
 * and consistency with stored receipt columns.
 */
export async function verifyReceipt(
  prisma: PrismaClient,
  receiptId: string,
  publicKey?: string | KeyObject,
): Promise<VerifyReceiptResult> {
  const receipt = await prisma.receipt.findUnique({
    where: { id: receiptId },
  });

  if (!receipt) {
    throw new ReceiptNotFoundError(receiptId);
  }

  const kind = toReceiptKind(receipt.kind);
  let valid = verifyReceiptSignature(receipt.payload, receipt.signature, publicKey);

  if (valid) {
    try {
      const parsed: unknown = JSON.parse(receipt.payload);
      valid =
        payloadMatchesRow(parsed, receipt) &&
        serializeReceiptPayload({
          amount: receipt.amount,
          bountyId: receipt.bountyId,
          buyerId: receipt.buyerId,
          kind,
          sellerId: receipt.sellerId,
          sequence: receipt.sequence,
        }) === receipt.payload;
    } catch {
      valid = false;
    }
  }

  return {
    valid,
    receiptId: receipt.id,
    kind,
    sequence: receipt.sequence,
    amount: receipt.amount,
    buyerId: receipt.buyerId,
    sellerId: receipt.sellerId,
  };
}
