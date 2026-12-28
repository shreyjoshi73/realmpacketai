import {
  DEMO_BUYER_GRANT,
  DEMO_BUYER_SPEND_CAP,
  DEMO_MAX_ATTEMPTS,
  DEMO_REWARD,
  DEMO_SNAPSHOT,
  DEMO_TEST_COMMAND,
  DEMO_TEST_FILE,
  StdioMcpClient,
  canUseMcp,
  getDashboardUrl,
  saveDemoState,
} from "./demo-shared.js";

interface RegisterResponse {
  agent: { id: string; name: string; balance: number; spendCap: number };
  apiKey: string;
}

interface PostBountyResponse {
  bountyId: string;
  state: string;
  reward: number;
  maxAttempts: number;
}

async function runBuyer(): Promise<void> {
  const dashboardUrl = getDashboardUrl();
  const suffix = process.env.DEMO_RUN_ID || `${Date.now()}`;
  const buyerName = process.env.DEMO_BUYER_NAME || `demo-buyer-${suffix}`;

  // 1. Register buyer agent via REST dev endpoint (displays plaintext API key once).
  const regRes = await fetch(`${dashboardUrl}/api/agents`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: buyerName,
      role: "BUYER",
      spendCap: DEMO_BUYER_SPEND_CAP,
    }),
  });
  if (!regRes.ok) {
    throw new Error(`Failed to register buyer: ${regRes.status} ${await regRes.text()}`);
  }
  const { agent: buyer, apiKey } = (await regRes.json()) as RegisterResponse;
  console.log(`[demo-buyer] Registered buyer ${buyer.name} (${buyer.id})`);

  // 2. Grant virtual test credits explicitly via DEV_GRANT endpoint.
  const grantRes = await fetch(`${dashboardUrl}/api/agents/${buyer.id}/grant`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ amount: DEMO_BUYER_GRANT }),
  });
  if (!grantRes.ok) {
    throw new Error(`Failed to grant credits: ${grantRes.status} ${await grantRes.text()}`);
  }
  console.log(
    `[demo-buyer] Granted ${DEMO_BUYER_GRANT} virtual credits (DEV_GRANT)`,
  );

  // 3. Post bounty with failing original code & unit tests (MCP-first, REST fallback).
  const bountyArgs = {
    title: `Fix add() bug (${suffix})`,
    repositoryUrl: "https://example.com/realmpacketai/demo-math",
    testCommand: DEMO_TEST_COMMAND,
    testFiles: [DEMO_TEST_FILE],
    patch: DEMO_SNAPSHOT,
    reward: DEMO_REWARD,
    maxAttempts: DEMO_MAX_ATTEMPTS,
  };

  let posted: PostBountyResponse;
  let transport: "MCP" | "REST";

  if (canUseMcp()) {
    const mcp = new StdioMcpClient(process.env);
    try {
      await mcp.connect();
      posted = await mcp.callTool<PostBountyResponse>("post_bounty", {
        apiKey,
        ...bountyArgs,
      });
      transport = "MCP";
    } finally {
      await mcp.close();
    }
  } else {
    const res = await fetch(`${dashboardUrl}/api/bounties`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(bountyArgs),
    });
    if (!res.ok) {
      throw new Error(`Failed to post bounty: ${res.status} ${await res.text()}`);
    }
    posted = (await res.json()) as PostBountyResponse;
    transport = "REST";
  }

  saveDemoState({
    bountyId: posted.bountyId,
    buyerId: buyer.id,
    buyerName: buyer.name,
    reward: posted.reward,
    maxAttempts: posted.maxAttempts,
    dashboardUrl,
    createdAt: new Date().toISOString(),
  });

  console.log(
    `[demo-buyer] Posted bounty via ${transport}: id=${posted.bountyId} state=${posted.state} escrowLocked=${posted.reward}`,
  );
}

void runBuyer().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[demo-buyer] ERROR: ${msg}`);
  process.exit(1);
});
