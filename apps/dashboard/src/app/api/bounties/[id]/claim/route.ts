import { authenticate, claimBounty } from "@realm/domain";
import { NextResponse } from "next/server";
import { extractApiKey, jsonError } from "@/lib/http";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params;
    const apiKey = extractApiKey(request);
    const prisma = getPrisma();
    const actor = await authenticate(prisma, apiKey);
    const bounty = await claimBounty(prisma, id, actor.agentId);

    return NextResponse.json({
      bountyId: bounty.id,
      state: bounty.state,
      claimantId: actor.agentId,
    });
  } catch (err) {
    return jsonError(err);
  }
}
