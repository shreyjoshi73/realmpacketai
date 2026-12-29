import { NextResponse } from "next/server";
import { verifyStoredAttestationByReasonHash } from "@/lib/erc8183";
import { jsonError } from "@/lib/http";
import {
  isPublicVerifierMode,
  verifyPublicAttestationByReasonHash,
} from "@/lib/public-verifier";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ reasonHash: string }> },
) {
  try {
    const { reasonHash } = await context.params;
    const result = isPublicVerifierMode()
      ? verifyPublicAttestationByReasonHash(reasonHash)
      : await verifyStoredAttestationByReasonHash(getPrisma(), reasonHash);
    if (!result) {
      return NextResponse.json(
        {
          error: {
            code: "ATTESTATION_NOT_FOUND",
            message: `No ERC-8183 attestation found for reasonHash: ${reasonHash}`,
          },
        },
        { status: 404 },
      );
    }

    return NextResponse.json(result);
  } catch (err) {
    return jsonError(err);
  }
}
