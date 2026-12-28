import { grantDevCredits } from "@realm/domain";
import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError, readJsonBody } from "@/lib/http";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

const grantSchema = z.object({
  amount: z.number().int().positive("amount must be a positive integer"),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params;
    const body = grantSchema.parse(await readJsonBody(request));
    const agent = await grantDevCredits(getPrisma(), id, body.amount);
    return NextResponse.json({ agent });
  } catch (err) {
    return jsonError(err);
  }
}
