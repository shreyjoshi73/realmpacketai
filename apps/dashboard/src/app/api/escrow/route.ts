import { NextResponse } from "next/server";
import { jsonError } from "@/lib/http";
import { getEscrowFeed } from "@/lib/queries";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const feed = await getEscrowFeed(getPrisma());
    return NextResponse.json(feed);
  } catch (err) {
    return jsonError(err);
  }
}
