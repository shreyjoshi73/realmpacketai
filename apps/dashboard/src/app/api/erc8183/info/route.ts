import { getErc8183EvaluatorInfo } from "@realm/erc8183-evaluator";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/http";
import {
  getPublicEvaluatorInfo,
  isPublicVerifierMode,
} from "@/lib/public-verifier";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    if (isPublicVerifierMode()) {
      return NextResponse.json(getPublicEvaluatorInfo());
    }
    return NextResponse.json(getErc8183EvaluatorInfo());
  } catch (err) {
    return jsonError(err);
  }
}
