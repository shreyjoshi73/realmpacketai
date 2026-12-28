import { registerAgent } from "@realm/domain";
import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError, readJsonBody } from "@/lib/http";
import { getAgentLeaderboard } from "@/lib/queries";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

const registerAgentSchema = z.object({
  name: z.string().trim().min(1, "name is required"),
  role: z.enum(["BUYER", "SELLER"]),
  spendCap: z.number().int().min(0).default(0),
});

export async function GET() {
  try {
    const agents = await getAgentLeaderboard(getPrisma());
    return NextResponse.json({ agents });
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(request: Request) {
  try {
    const body = registerAgentSchema.parse(await readJsonBody(request));
    // Returns plaintext apiKey exactly once at creation time.
    const result = await registerAgent(getPrisma(), body.name, body.role, {
      spendCap: body.spendCap,
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return jsonError(err);
  }
}
