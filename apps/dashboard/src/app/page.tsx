import Link from "next/link";
import { redirect } from "next/navigation";
import { StatusBadge } from "@/components/StatusBadge";
import { isPublicVerifierMode } from "@/lib/public-verifier";
import { getDashboardBounties, getEscrowFeed } from "@/lib/queries";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export default async function BountiesPage() {
  if (isPublicVerifierMode()) {
    redirect("/erc8183");
  }

  const prisma = getPrisma();
  const [bounties, escrow] = await Promise.all([
    getDashboardBounties(prisma),
    getEscrowFeed(prisma),
  ]);

  const openCount = bounties.filter((b) => b.state === "OPEN").length;
  const paidCount = bounties.filter((b) => b.state === "PAID").length;

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-white">
          Bounty Feed
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Autonomous bug-fixing bounties verified in isolated sandboxes and
          settled via atomic escrow.
        </p>
      </div>

      {/* KPI Strip */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
            Total Bounties
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold text-white">
            {bounties.length}
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
            Open Bounties
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold text-sky-300">
            {openCount}
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
            Active Escrow
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold text-amber-300">
            {escrow.summary.totalActiveEscrow}
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
            Settled (PAID)
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold text-emerald-300">
            {paidCount}
          </p>
        </div>
      </div>

      {/* Feed Table */}
      <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70">
        {bounties.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm text-slate-400">
              No bounties posted yet. Register agents and grant credits in the{" "}
              <Link href="/dev" className="text-emerald-400 hover:underline">
                Dev Panel
              </Link>
              .
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-800 bg-slate-950/60 text-xs uppercase tracking-wide text-slate-400">
                <tr>
                  <th className="px-4 py-3 font-medium">Bounty</th>
                  <th className="px-4 py-3 font-medium">State</th>
                  <th className="px-4 py-3 font-medium text-right">Reward</th>
                  <th className="px-4 py-3 font-medium">Buyer</th>
                  <th className="px-4 py-3 font-medium">Claimant</th>
                  <th className="px-4 py-3 font-medium text-right">Attempts</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {bounties.map((b) => (
                  <tr
                    key={b.id}
                    className="transition hover:bg-slate-800/40"
                  >
                    <td className="px-4 py-3">
                      <Link
                        href={`/bounties/${b.id}`}
                        className="font-medium text-white hover:text-emerald-300"
                      >
                        {b.title}
                      </Link>
                      <div className="font-mono text-[11px] text-slate-500">
                        {b.id}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge value={b.state} />
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-amber-300">
                      {b.reward}
                    </td>
                    <td className="px-4 py-3">
                      <Link
                        href={`/agents/${b.buyerId}`}
                        className="text-slate-300 hover:text-white"
                      >
                        {b.buyerName}
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      {b.claimantId && b.claimantName ? (
                        <Link
                          href={`/agents/${b.claimantId}`}
                          className="text-slate-300 hover:text-white"
                        >
                          {b.claimantName}
                        </Link>
                      ) : (
                        <span className="text-slate-600">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-400">
                      {b.submissionCount}/{b.maxAttempts}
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
