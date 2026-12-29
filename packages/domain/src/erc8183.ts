import type {
  Erc8183Attestation,
  Erc8183Evidence,
  PrismaClient,
} from "@prisma/client";
import { ValidationError } from "./errors.js";

export const ERC8183_ATTESTATION_OUTCOMES = ["COMPLETE", "REJECT"] as const;

export type Erc8183AttestationOutcome =
  (typeof ERC8183_ATTESTATION_OUTCOMES)[number];

export interface UpsertErc8183EvidenceInput {
  chainId: number;
  contractAddress: string;
  jobId: string;
  deliverableHash: string;
  testCommand: string;
  baseFilesJson: string;
  testFilesJson: string;
  fixPatchJson: string;
}

export interface Erc8183EvidenceLookup {
  chainId: number;
  contractAddress: string;
  jobId: string;
}

export interface ListErc8183EvidenceOptions {
  chainId?: number;
  contractAddress?: string;
  jobId?: string;
  limit?: number;
}

export interface RecordErc8183AttestationInput {
  reasonHash: string;
  chainId: number;
  contractAddress: string;
  jobId: string;
  deliverableHash: string;
  outcome: Erc8183AttestationOutcome;
  txHash: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  bundleJson: string;
}

export interface ListErc8183AttestationsOptions {
  chainId?: number;
  contractAddress?: string;
  jobId?: string;
  limit?: number;
}

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

function assertPositiveInt(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    throw new ValidationError(`${field} must be a positive integer`, {
      details: { field },
    });
  }
  return value;
}

function assertSafeInt(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    !Number.isSafeInteger(value)
  ) {
    throw new ValidationError(`${field} must be an integer`, {
      details: { field },
    });
  }
  return value;
}

function assertNonNegativeInt(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new ValidationError(`${field} must be a non-negative integer`, {
      details: { field },
    });
  }
  return value;
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`${field} must be a non-empty string`, {
      details: { field },
    });
  }
  return value.trim();
}

function assertString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a string`, {
      details: { field },
    });
  }
  return value;
}

function normalizeHexAddress(value: unknown, field: string): string {
  const trimmed = assertNonEmptyString(value, field).toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(trimmed)) {
    throw new ValidationError(`${field} must be a 20-byte 0x-prefixed hex address`, {
      details: { field },
    });
  }
  return trimmed;
}

function normalizeBytes32Hex(value: unknown, field: string): string {
  const trimmed = assertNonEmptyString(value, field).toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(trimmed)) {
    throw new ValidationError(`${field} must be a 32-byte 0x-prefixed hex string`, {
      details: { field },
    });
  }
  return trimmed;
}

function normalizeOutcome(value: unknown): Erc8183AttestationOutcome {
  if (
    typeof value === "string" &&
    (ERC8183_ATTESTATION_OUTCOMES as readonly string[]).includes(value)
  ) {
    return value as Erc8183AttestationOutcome;
  }
  throw new ValidationError('outcome must be "COMPLETE" or "REJECT"', {
    details: { field: "outcome" },
  });
}

function clampLimit(limit?: number): number {
  if (limit === undefined) {
    return DEFAULT_LIST_LIMIT;
  }
  const valid = assertPositiveInt(limit, "limit");
  return Math.min(valid, MAX_LIST_LIMIT);
}

/**
 * Inserts or updates off-chain ERC-8183 job evidence keyed by
 * `(chainId, contractAddress, jobId)`.
 */
export async function upsertErc8183Evidence(
  prisma: PrismaClient,
  input: UpsertErc8183EvidenceInput,
): Promise<Erc8183Evidence> {
  const chainId = assertPositiveInt(input.chainId, "chainId");
  const contractAddress = normalizeHexAddress(
    input.contractAddress,
    "contractAddress",
  );
  const jobId = assertNonEmptyString(input.jobId, "jobId");
  const deliverableHash = normalizeBytes32Hex(
    input.deliverableHash,
    "deliverableHash",
  );
  const testCommand = assertNonEmptyString(input.testCommand, "testCommand");
  const baseFilesJson = assertString(input.baseFilesJson, "baseFilesJson");
  const testFilesJson = assertString(input.testFilesJson, "testFilesJson");
  const fixPatchJson = assertString(input.fixPatchJson, "fixPatchJson");

  return prisma.erc8183Evidence.upsert({
    where: {
      chainId_contractAddress_jobId: {
        chainId,
        contractAddress,
        jobId,
      },
    },
    create: {
      chainId,
      contractAddress,
      jobId,
      deliverableHash,
      testCommand,
      baseFilesJson,
      testFilesJson,
      fixPatchJson,
    },
    update: {
      deliverableHash,
      testCommand,
      baseFilesJson,
      testFilesJson,
      fixPatchJson,
    },
  });
}

/**
 * Retrieves off-chain ERC-8183 evidence by its unique composite key.
 */
export async function getErc8183Evidence(
  prisma: PrismaClient,
  lookup: Erc8183EvidenceLookup,
): Promise<Erc8183Evidence | null> {
  const chainId = assertPositiveInt(lookup.chainId, "chainId");
  const contractAddress = normalizeHexAddress(
    lookup.contractAddress,
    "contractAddress",
  );
  const jobId = assertNonEmptyString(lookup.jobId, "jobId");

  return prisma.erc8183Evidence.findUnique({
    where: {
      chainId_contractAddress_jobId: {
        chainId,
        contractAddress,
        jobId,
      },
    },
  });
}

/**
 * Lists stored ERC-8183 evidence records, newest first.
 */
export async function listErc8183Evidence(
  prisma: PrismaClient,
  options?: ListErc8183EvidenceOptions,
): Promise<Erc8183Evidence[]> {
  const where: {
    chainId?: number;
    contractAddress?: string;
    jobId?: string;
  } = {};

  if (options?.chainId !== undefined) {
    where.chainId = assertPositiveInt(options.chainId, "chainId");
  }
  if (options?.contractAddress !== undefined) {
    where.contractAddress = normalizeHexAddress(
      options.contractAddress,
      "contractAddress",
    );
  }
  if (options?.jobId !== undefined) {
    where.jobId = assertNonEmptyString(options.jobId, "jobId");
  }

  return prisma.erc8183Evidence.findMany({
    where,
    orderBy: { updatedAt: "desc" },
    take: clampLimit(options?.limit),
  });
}

/**
 * Persists a settled ERC-8183 attestation keyed by its unique `reasonHash`.
 * Uses `upsert` with an empty `update` so recorded attestations remain
 * immutable while staying idempotent on duplicate retries.
 */
export async function recordErc8183Attestation(
  prisma: PrismaClient,
  input: RecordErc8183AttestationInput,
): Promise<Erc8183Attestation> {
  const reasonHash = normalizeBytes32Hex(input.reasonHash, "reasonHash");
  const chainId = assertPositiveInt(input.chainId, "chainId");
  const contractAddress = normalizeHexAddress(
    input.contractAddress,
    "contractAddress",
  );
  const jobId = assertNonEmptyString(input.jobId, "jobId");
  const deliverableHash = normalizeBytes32Hex(
    input.deliverableHash,
    "deliverableHash",
  );
  const outcome = normalizeOutcome(input.outcome);
  const txHash = normalizeBytes32Hex(input.txHash, "txHash");
  const exitCode = assertSafeInt(input.exitCode, "exitCode");
  if (typeof input.timedOut !== "boolean") {
    throw new ValidationError("timedOut must be a boolean", {
      details: { field: "timedOut" },
    });
  }
  const durationMs = assertNonNegativeInt(input.durationMs, "durationMs");
  const bundleJson = assertNonEmptyString(input.bundleJson, "bundleJson");

  return prisma.erc8183Attestation.upsert({
    where: { reasonHash },
    create: {
      reasonHash,
      chainId,
      contractAddress,
      jobId,
      deliverableHash,
      outcome,
      txHash,
      exitCode,
      timedOut: input.timedOut,
      durationMs,
      bundleJson,
    },
    update: {},
  });
}

/**
 * Fetches an ERC-8183 attestation by its unique `reasonHash` (case-insensitive).
 */
export async function getErc8183AttestationByReasonHash(
  prisma: PrismaClient,
  reasonHash: string,
): Promise<Erc8183Attestation | null> {
  const normalized = normalizeBytes32Hex(reasonHash, "reasonHash");
  return prisma.erc8183Attestation.findUnique({
    where: { reasonHash: normalized },
  });
}

/**
 * Lists persisted ERC-8183 attestations ordered newest first.
 */
export async function listErc8183Attestations(
  prisma: PrismaClient,
  options?: ListErc8183AttestationsOptions,
): Promise<Erc8183Attestation[]> {
  const where: {
    chainId?: number;
    contractAddress?: string;
    jobId?: string;
  } = {};

  if (options?.chainId !== undefined) {
    where.chainId = assertPositiveInt(options.chainId, "chainId");
  }
  if (options?.contractAddress !== undefined) {
    where.contractAddress = normalizeHexAddress(
      options.contractAddress,
      "contractAddress",
    );
  }
  if (options?.jobId !== undefined) {
    where.jobId = assertNonEmptyString(options.jobId, "jobId");
  }

  return prisma.erc8183Attestation.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: clampLimit(options?.limit),
  });
}
