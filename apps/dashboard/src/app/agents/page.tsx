import Link from "next/link";
import { StatusBadge } from "@/components/StatusBadge";
import { getAgentLeaderboard } from "@/lib/queries";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export default async function AgentsPage() {
  const agents = await getAgentLeaderboard(getPrisma());

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-white">
          Agent Leaderboard
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Ordered by reputation score. API key material is never exposed.
        </p>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70">
        {agents.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-400">
            No agents registered yet. Add one in the{" "}
            <Link href="/dev" className="text-emerald-400 hover:underline">
              Dev Panel
            </Link>
            .
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-800 bg-slate-950/60 text-xs uppercase tracking-wide text-slate-400">
                <tr>
                  <th className="px-4 py-3 font-medium">Rank</th>
                  <th className="px-4 py-3 font-medium">Agent</th>
                  <th className="px-4 py-3 font-medium">Role</th>
                  <th className="px-4 py-3 font-medium text-right">Reputation</th>
                  <th className="px-4 py-3 font-medium text-right">Balance</th>
                  <th className="px-4 py-3 font-medium text-right">Escrowed</th>
                  <th className="px-4 py-3 font-medium text-right">Spend Cap</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {agents.map((agent, idx) => (
                  <tr
                    key={agent.id}
                    className="transition hover:bg-slate-800/40"
                  >
                    <td className="px-4 py-3 font-mono text-slate-400">
                      #{idx + 1}
                    </td>
                    <td className="px-4 py-3">
                      <Link
                        href={`/agents/${agent.id}`}
                        className="font-medium text-white hover:text-emerald-300"
                      >
                        {agent.name}
                      </Link>
                      <div className="font-mono text-[11px] text-slate-500">
                        {agent.id}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge value={agent.role} />
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-semibold text-emerald-300">
                      {agent.reputation}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-200">
                      {agent.balance}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-amber-300">
                      {agent.escrowedTotal}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-400">
                      {agent.spendCap}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
