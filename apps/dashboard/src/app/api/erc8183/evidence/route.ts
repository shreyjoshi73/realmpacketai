import {
  listErc8183Evidence,
  upsertErc8183Evidence,
} from "@realm/domain";
import { computeDeliverableHash } from "@realm/erc8183-evaluator";
import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError, readJsonBody } from "@/lib/http";
import {
  isPublicVerifierMode,
  publicVerifierDisabledResponse,
} from "@/lib/public-verifier";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

const registerEvidenceSchema = z.object({
  chainId: z.number().int().positive("chainId must be a positive integer"),
  contractAddress: z
    .string()
    .trim()
    .regex(/^0x[0-9a-fA-F]{40}$/, "contractAddress must be a 0x-prefixed 20-byte address"),
  jobId: z
    .union([z.string().trim().min(1), z.number().int().nonnegative()])
    .transform((v) => String(v)),
  testCommand: z.string().trim().min(1, "testCommand is required"),
  baseFiles: z.union([z.string(), z.record(z.string(), z.string())]),
  testFiles: z.union([
    z.string(),
    z.array(
      z.union([
        z.string(),
        z.object({ path: z.string().min(1), content: z.string() }),
      ]),
    ),
  ]),
  fixPatch: z.string(),
});

function parseOptionalPositiveInt(value: string | null): number | undefined {
  if (value === null || value.trim().length === 0) {
    return undefined;
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    return Number.NaN;
  }
  return num;
}

export async function GET(request: Request) {
  if (isPublicVerifierMode()) {
    return publicVerifierDisabledResponse();
  }
  try {
    const url = new URL(request.url);
    const chainId = parseOptionalPositiveInt(url.searchParams.get("chainId"));
    const limit = parseOptionalPositiveInt(url.searchParams.get("limit"));
    const contractAddress = url.searchParams.get("contractAddress") ?? undefined;
    const jobId = url.searchParams.get("jobId") ?? undefined;

    const evidence = await listErc8183Evidence(getPrisma(), {
      ...(chainId !== undefined ? { chainId } : {}),
      ...(contractAddress ? { contractAddress } : {}),
      ...(jobId ? { jobId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });

    return NextResponse.json({ evidence });
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(request: Request) {
  if (isPublicVerifierMode()) {
    return publicVerifierDisabledResponse();
  }
  try {
    const body = registerEvidenceSchema.parse(await readJsonBody(request));
    const deliverableHash = computeDeliverableHash(body.fixPatch);
    const baseFilesJson =
      typeof body.baseFiles === "string"
        ? body.baseFiles
        : JSON.stringify(body.baseFiles);
    const testFilesJson =
      typeof body.testFiles === "string"
        ? body.testFiles
        : JSON.stringify(body.testFiles);

    const evidence = await upsertErc8183Evidence(getPrisma(), {
      chainId: body.chainId,
      contractAddress: body.contractAddress,
      jobId: body.jobId,
      deliverableHash,
      testCommand: body.testCommand,
      baseFilesJson,
      testFilesJson,
      fixPatchJson: body.fixPatch,
    });

    return NextResponse.json(
      {
        evidence,
        deliverableHash,
      },
      { status: 201 },
    );
  } catch (err) {
    return jsonError(err);
  }
}
