import { NextResponse } from "next/server";
import { jsonError } from "@/lib/http";
import { getEvalLogs } from "@/lib/queries";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const logs = await getEvalLogs(getPrisma());
    return NextResponse.json({ logs });
  } catch (err) {
    return jsonError(err);
  }
}
