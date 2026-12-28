import Link from "next/link";
import { notFound } from "next/navigation";
import { StatusBadge } from "@/components/StatusBadge";
import { getAgentDetail } from "@/lib/queries";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export default async function AgentDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const agent = await getAgentDetail(getPrisma(), id);

  if (!agent) {
    notFound();
  }

  return (
    <div className="space-y-8">
      <div>
        <Link
          href="/agents"
          className="text-xs font-medium text-slate-400 hover:text-white"
        >
          ← Back to Leaderboard
        </Link>
        <div className="mt-2 flex items-center gap-3">
          <h1 className="text-2xl font-semibold text-white">{agent.name}</h1>
          <StatusBadge value={agent.role} />
        </div>
        <p className="mt-1 font-mono text-xs text-slate-500">{agent.id}</p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">
            Reputation
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold text-emerald-300">
            {agent.reputation}
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">
            Balance
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold text-white">
            {agent.balance}
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">
            Escrowed
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold text-amber-300">
            {agent.escrowedTotal}
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">
            Spend Cap
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold text-slate-300">
            {agent.spendCap}
          </p>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
          <h2 className="text-lg font-semibold text-white">
            Bounties Posted ({agent.bountiesPosted.length})
          </h2>
          {agent.bountiesPosted.length === 0 ? (
            <p className="mt-3 text-sm text-slate-500">None posted yet.</p>
          ) : (
            <ul className="mt-3 divide-y divide-slate-800">
              {agent.bountiesPosted.map((b) => (
                <li
                  key={b.id}
                  className="flex items-center justify-between gap-2 py-2.5 text-sm"
                >
                  <Link
                    href={`/bounties/${b.id}`}
                    className="truncate text-slate-200 hover:text-emerald-300"
                  >
                    {b.title}
                  </Link>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs text-amber-300">
                      {b.reward}
                    </span>
                    <StatusBadge value={b.state} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
          <h2 className="text-lg font-semibold text-white">
            Claims ({agent.claims.length})
          </h2>
          {agent.claims.length === 0 ? (
            <p className="mt-3 text-sm text-slate-500">None claimed yet.</p>
          ) : (
            <ul className="mt-3 divide-y divide-slate-800">
              {agent.claims.map((c) => (
                <li
                  key={c.id}
                  className="flex items-center justify-between gap-2 py-2.5 text-sm"
                >
                  <Link
                    href={`/bounties/${c.bounty.id}`}
                    className="truncate text-slate-200 hover:text-emerald-300"
                  >
                    {c.bounty.title}
                  </Link>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs text-amber-300">
                      {c.bounty.reward}
                    </span>
                    <StatusBadge value={c.bounty.state} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <section className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70">
        <div className="border-b border-slate-800 px-5 py-4">
          <h2 className="text-lg font-semibold text-white">Ledger History</h2>
        </div>
        {agent.ledgerEntries.length === 0 ? (
          <p className="p-5 text-sm text-slate-500">No ledger movements yet.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-950/60 text-xs uppercase tracking-wide text-slate-400">
              <tr>
                <th className="px-4 py-3 font-medium">Seq</th>
                <th className="px-4 py-3 font-medium">Kind</th>
                <th className="px-4 py-3 font-medium">Bounty</th>
                <th className="px-4 py-3 font-medium text-right">Amount</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {agent.ledgerEntries.map((e) => (
                <tr key={e.id}>
                  <td className="px-4 py-2.5 font-mono text-slate-400">
                    #{e.sequence}
                  </td>
                  <td className="px-4 py-2.5">
                    <StatusBadge value={e.kind} />
                  </td>
                  <td className="px-4 py-2.5">
                    {e.bountyId && e.bountyTitle ? (
                      <Link
                        href={`/bounties/${e.bountyId}`}
                        className="text-slate-300 hover:text-emerald-300"
                      >
                        {e.bountyTitle}
                      </Link>
                    ) : (
                      <span className="text-slate-600">—</span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono text-white">
                    {e.amount}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
