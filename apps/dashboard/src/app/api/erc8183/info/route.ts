import { getErc8183EvaluatorInfo } from "@realm/erc8183-evaluator";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json(getErc8183EvaluatorInfo());
  } catch (err) {
    return jsonError(err);
  }
}
