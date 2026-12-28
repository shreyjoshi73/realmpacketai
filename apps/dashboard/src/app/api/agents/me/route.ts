import { authenticate, getAgentProfile } from "@realm/domain";
import { NextResponse } from "next/server";
import { extractApiKey, jsonError } from "@/lib/http";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const apiKey = extractApiKey(request);
    const prisma = getPrisma();
    const actor = await authenticate(prisma, apiKey);
    const profile = await getAgentProfile(prisma, actor.agentId);
    return NextResponse.json(profile);
  } catch (err) {
    return jsonError(err);
  }
}
