import Link from "next/link";
import { StatusBadge } from "@/components/StatusBadge";
import { getEscrowFeed } from "@/lib/queries";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export default async function EscrowPage() {
  const { summary, entries } = await getEscrowFeed(getPrisma());

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            Escrow Ledger Feed
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Immutable append-only credit movements ordered by monotonic sequence
            number.
          </p>
        </div>
        <div
          className={`rounded-md border px-3 py-1.5 font-mono text-xs ${
            summary.conserved
              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
              : "border-rose-500/40 bg-rose-500/10 text-rose-300"
          }`}
        >
          {summary.conserved ? "CONSERVED" : "CONSERVATION DRIFT"}:{" "}
          {summary.totalBalances} + {summary.totalActiveEscrow} ={" "}
          {summary.totalDevGrants}
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">
            Total Agent Balances
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold text-white">
            {summary.totalBalances}
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">
            Active Escrow Holds
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold text-amber-300">
            {summary.totalActiveEscrow}
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">
            Total DEV_GRANT Credits
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold text-cyan-300">
            {summary.totalDevGrants}
          </p>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70">
        {entries.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-400">
            No ledger entries recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-800 bg-slate-950/60 text-xs uppercase tracking-wide text-slate-400">
                <tr>
                  <th className="px-4 py-3 font-medium">Seq</th>
                  <th className="px-4 py-3 font-medium">Kind</th>
                  <th className="px-4 py-3 font-medium">Agent</th>
                  <th className="px-4 py-3 font-medium">Bounty</th>
                  <th className="px-4 py-3 font-medium text-right">Amount</th>
                  <th className="px-4 py-3 font-medium">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {entries.map((entry) => (
                  <tr
                    key={entry.id}
                    className="transition hover:bg-slate-800/40"
                  >
                    <td className="px-4 py-3 font-mono text-slate-400">
                      #{entry.sequence}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge value={entry.kind} />
                    </td>
                    <td className="px-4 py-3">
                      <Link
                        href={`/agents/${entry.agentId}`}
                        className="text-slate-200 hover:text-white"
                      >
                        {entry.agentName}
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      {entry.bountyId && entry.bountyTitle ? (
                        <Link
                          href={`/bounties/${entry.bountyId}`}
                          className="text-slate-300 hover:text-emerald-300"
                        >
                          {entry.bountyTitle}
                        </Link>
                      ) : (
                        <span className="text-slate-600">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-medium text-white">
                      {entry.amount}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-400">
                      {entry.createdAt.toISOString()}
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
