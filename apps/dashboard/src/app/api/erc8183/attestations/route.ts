import { listErc8183Attestations } from "@realm/domain";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/http";
import {
  isPublicVerifierMode,
  listPublicAttestations,
} from "@/lib/public-verifier";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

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
  try {
    const url = new URL(request.url);
    const chainId = parseOptionalPositiveInt(url.searchParams.get("chainId"));
    const limit = parseOptionalPositiveInt(url.searchParams.get("limit"));
    const contractAddress = url.searchParams.get("contractAddress") ?? undefined;
    const jobId = url.searchParams.get("jobId") ?? undefined;

    if (isPublicVerifierMode()) {
      const attestations = listPublicAttestations({
        ...(chainId !== undefined ? { chainId } : {}),
        ...(contractAddress ? { contractAddress } : {}),
        ...(jobId ? { jobId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return NextResponse.json({ attestations });
    }

    const attestations = await listErc8183Attestations(getPrisma(), {
      ...(chainId !== undefined ? { chainId } : {}),
      ...(contractAddress ? { contractAddress } : {}),
      ...(jobId ? { jobId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });

    return NextResponse.json({ attestations });
  } catch (err) {
    return jsonError(err);
  }
}
