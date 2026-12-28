import { getPublicVerificationKeyPem, verifyReceipt } from "@realm/domain";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/http";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params;
    const verification = await verifyReceipt(getPrisma(), id);
    let publicKeyPem: string | undefined;
    try {
      publicKeyPem = getPublicVerificationKeyPem();
    } catch {
      publicKeyPem = undefined;
    }

    return NextResponse.json({
      ...verification,
      ...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
    });
  } catch (err) {
    return jsonError(err);
  }
}
