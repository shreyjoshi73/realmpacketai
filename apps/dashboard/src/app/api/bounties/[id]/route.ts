import { getBountyStatus } from "@realm/domain";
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
    const status = await getBountyStatus(getPrisma(), id);
    return NextResponse.json(status);
  } catch (err) {
    return jsonError(err);
  }
}
