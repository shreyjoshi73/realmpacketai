import {
  DEMO_FAILING_FIX,
  DEMO_MAX_ATTEMPTS,
  DEMO_PASSING_FIX,
  StdioMcpClient,
  canUseMcp,
  getDashboardUrl,
  loadDemoState,
} from "./demo-shared.js";

interface RegisterResponse {
  agent: { id: string; name: string };
  apiKey: string;
}

interface ClaimResponse {
  bountyId: string;
  state: string;
  claimantId: string;
}

interface SubmitResponse {
  submissionId: string;
  attempt: number;
  state: string;
  evaluation?: { exitCode: number; reason?: string; durationMs: number };
  receipt?: { id: string; kind: string; amount: number; sequence: number };
}

interface ProfileResponse {
  id: string;
  name: string;
  balance: number;
  reputation: number;
  escrowedTotal: number;
}

interface VerifyResponse {
  valid: boolean;
  receiptId: string;
  kind: string;
  sequence: number;
  amount: number;
}

async function runSeller(): Promise<void> {
  const state = loadDemoState();
  const dashboardUrl = state?.dashboardUrl || getDashboardUrl();
  const bountyId = process.env.BOUNTY_ID || process.argv[2] || state?.bountyId;
  const maxAttempts = state?.maxAttempts ?? DEMO_MAX_ATTEMPTS;
  const failingMode = process.env.DEMO_MODE === "failing";

  if (!bountyId) {
    throw new Error(
      "Missing bountyId. Run demo-buyer first or pass BOUNTY_ID / CLI arg.",
    );
  }

  const suffix = process.env.DEMO_RUN_ID || `${Date.now()}`;
  const sellerName = process.env.DEMO_SELLER_NAME || `demo-seller-${suffix}`;

  // 1. Register seller agent.
  const regRes = await fetch(`${dashboardUrl}/api/agents`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: sellerName, role: "SELLER", spendCap: 0 }),
  });
  if (!regRes.ok) {
    throw new Error(`Failed to register seller: ${regRes.status} ${await regRes.text()}`);
  }
  const { agent: seller, apiKey } = (await regRes.json()) as RegisterResponse;
  console.log(
    `[demo-seller] Registered seller ${seller.name} (${seller.id}) [mode=${failingMode ? "failing" : "passing"}]`,
  );

  const useMcp = canUseMcp();
  const mcp = useMcp ? new StdioMcpClient(process.env) : null;
  if (mcp) {
    await mcp.connect();
  }

  try {
    // 2. Claim bounty.
    let claimed: ClaimResponse;
    if (mcp) {
      claimed = await mcp.callTool<ClaimResponse>("claim_bounty", {
        apiKey,
        bountyId,
      });
    } else {
      const res = await fetch(`${dashboardUrl}/api/bounties/${bountyId}/claim`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) {
        throw new Error(`Claim failed: ${res.status} ${await res.text()}`);
      }
      claimed = (await res.json()) as ClaimResponse;
    }
    console.log(
      `[demo-seller] Claimed bounty via ${mcp ? "MCP" : "REST"}: state=${claimed.state} claimant=${claimed.claimantId}`,
    );

    // 3. Submit fix (passing once, or failing original code up to maxAttempts).
    const attemptsToRun = failingMode ? maxAttempts : 1;
    const patch = failingMode ? DEMO_FAILING_FIX : DEMO_PASSING_FIX;
    let lastSubmit: SubmitResponse | undefined;

    for (let i = 1; i <= attemptsToRun; i += 1) {
      if (mcp) {
        lastSubmit = await mcp.callTool<SubmitResponse>("submit_fix", {
          apiKey,
          bountyId,
          fixPatch: patch,
          autoEvaluate: true,
        });
      } else {
        const res = await fetch(`${dashboardUrl}/api/bounties/${bountyId}/submit`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ fixPatch: patch, autoEvaluate: true }),
        });
        if (!res.ok) {
          throw new Error(`Submit failed: ${res.status} ${await res.text()}`);
        }
        lastSubmit = (await res.json()) as SubmitResponse;
      }

      console.log(
        `[demo-seller] Attempt #${lastSubmit.attempt} -> state=${lastSubmit.state} exitCode=${lastSubmit.evaluation?.exitCode ?? "?"} reason=${lastSubmit.evaluation?.reason ?? "?"}`,
      );
    }

    if (!lastSubmit) {
      throw new Error("No submission executed");
    }

    // 4. Verify settlement receipt.
    if (!lastSubmit.receipt) {
      throw new Error(`Expected settlement receipt for final state ${lastSubmit.state}`);
    }

    let verification: VerifyResponse;
    if (mcp) {
      verification = await mcp.callTool<VerifyResponse>("verify_receipt", {
        apiKey,
        receiptId: lastSubmit.receipt.id,
      });
    } else {
      const res = await fetch(
        `${dashboardUrl}/api/receipts/${lastSubmit.receipt.id}/verify`,
      );
      if (!res.ok) {
        throw new Error(`Receipt verification failed: ${res.status} ${await res.text()}`);
      }
      verification = (await res.json()) as VerifyResponse;
    }

    if (!verification.valid) {
      throw new Error(`Receipt ${verification.receiptId} failed Ed25519 verification`);
    }

    // 5. Fetch updated seller profile.
    let profile: ProfileResponse;
    if (mcp) {
      profile = await mcp.callTool<ProfileResponse>("get_agent_profile", {
        apiKey,
      });
    } else {
      const res = await fetch(`${dashboardUrl}/api/agents/me`, {
        headers: { authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) {
        throw new Error(`Profile fetch failed: ${res.status} ${await res.text()}`);
      }
      profile = (await res.json()) as ProfileResponse;
    }

    console.log(
      `[demo-seller] Final state=${lastSubmit.state} receipt=${verification.receiptId} (seq=#${verification.sequence}, valid=${verification.valid}) sellerBalance=${profile.balance} sellerReputation=${profile.reputation}`,
    );

    const expectedState = failingMode ? "REFUNDED" : "PAID";
    if (lastSubmit.state !== expectedState) {
      throw new Error(`Expected final state ${expectedState}, got ${lastSubmit.state}`);
    }
  } finally {
    if (mcp) {
      await mcp.close();
    }
  }
}

void runSeller().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[demo-seller] ERROR: ${msg}`);
  process.exit(1);
});
