import {
  authenticate,
  postBounty,
} from "@realm/domain";
import { NextResponse } from "next/server";
import { z } from "zod";
import { extractApiKey, jsonError, readJsonBody } from "@/lib/http";
import { getDashboardBounties } from "@/lib/queries";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

const postBountySchema = z.object({
  title: z.string().trim().min(1, "title is required"),
  repositoryUrl: z.string().trim().min(1, "repositoryUrl is required"),
  testCommand: z.string().trim().min(1, "testCommand is required"),
  testFiles: z.array(z.string()).default([]),
  patch: z.string().default(""),
  reward: z.number().int().positive("reward must be a positive integer"),
  maxAttempts: z
    .number()
    .int()
    .positive("maxAttempts must be a positive integer")
    .default(3),
});

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const state = url.searchParams.get("state") ?? undefined;
    const bounties = await getDashboardBounties(getPrisma(), state);
    return NextResponse.json({ bounties });
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(request: Request) {
  try {
    const apiKey = extractApiKey(request);
    const prisma = getPrisma();
    const actor = await authenticate(prisma, apiKey);
    const body = postBountySchema.parse(await readJsonBody(request));

    const bounty = await postBounty(prisma, {
      buyerId: actor.agentId,
      title: body.title,
      repositoryUrl: body.repositoryUrl,
      testCommand: body.testCommand,
      testFiles: body.testFiles,
      patch: body.patch,
      reward: body.reward,
      maxAttempts: body.maxAttempts,
    });

    return NextResponse.json(
      {
        bountyId: bounty.id,
        state: bounty.state,
        reward: bounty.reward,
        title: bounty.title,
        maxAttempts: bounty.maxAttempts,
      },
      { status: 201 },
    );
  } catch (err) {
    return jsonError(err);
  }
}
