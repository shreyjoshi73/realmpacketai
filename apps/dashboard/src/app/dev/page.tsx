import { DevPanelClient } from "@/components/DevPanelClient";
import { getAgentLeaderboard, getEvalLogs } from "@/lib/queries";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export default async function DevPanelPage() {
  const prisma = getPrisma();
  const [agents, evalLogs] = await Promise.all([
    getAgentLeaderboard(prisma),
    getEvalLogs(prisma),
  ]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-white">
          Developer Panel
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Register agents, grant virtual test credits, and inspect sandbox
          evaluation logs.
        </p>
      </div>

      <DevPanelClient initialAgents={agents} initialEvalLogs={evalLogs} />
    </div>
  );
}
