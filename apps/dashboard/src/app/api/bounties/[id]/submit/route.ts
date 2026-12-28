import {
  authenticate,
  evaluateAndSettle,
  submitFix,
} from "@realm/domain";
import { NextResponse } from "next/server";
import { z } from "zod";
import { extractApiKey, jsonError, readJsonBody } from "@/lib/http";
import { getEvaluator, getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

const submitFixSchema = z.object({
  fixPatch: z.string(),
  autoEvaluate: z.boolean().default(true),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params;
    const apiKey = extractApiKey(request);
    const prisma = getPrisma();
    const actor = await authenticate(prisma, apiKey);
    const body = submitFixSchema.parse(await readJsonBody(request));

    const submission = await submitFix(prisma, id, actor.agentId, body.fixPatch);
    if (!body.autoEvaluate) {
      return NextResponse.json({
        submissionId: submission.id,
        attempt: submission.attempt,
        state: "VERIFYING",
      });
    }

    const settled = await evaluateAndSettle(prisma, id, getEvaluator());
    return NextResponse.json({
      submissionId: settled.submission.id,
      attempt: settled.submission.attempt,
      state: settled.state,
      evaluation: settled.evaluation,
      receipt: settled.receipt
        ? {
            id: settled.receipt.id,
            kind: settled.receipt.kind,
            amount: settled.receipt.amount,
            sequence: settled.receipt.sequence,
            buyerId: settled.receipt.buyerId,
            sellerId: settled.receipt.sellerId,
            payload: settled.receipt.payload,
            signature: settled.receipt.signature,
          }
        : undefined,
    });
  } catch (err) {
    return jsonError(err);
  }
}
