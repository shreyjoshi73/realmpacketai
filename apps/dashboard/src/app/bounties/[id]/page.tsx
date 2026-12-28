import Link from "next/link";
import { notFound } from "next/navigation";
import { verifyReceipt } from "@realm/domain";
import { StatusBadge } from "@/components/StatusBadge";
import { getBountyDetail } from "@/lib/queries";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export default async function BountyDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const prisma = getPrisma();
  const detail = await getBountyDetail(prisma, id);

  if (!detail) {
    notFound();
  }

  const receiptStatuses = new Map<string, boolean | null>();
  for (const r of detail.receipts) {
    try {
      const res = await verifyReceipt(prisma, r.id);
      receiptStatuses.set(r.id, res.valid);
    } catch {
      receiptStatuses.set(r.id, null);
    }
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link
            href="/"
            className="text-xs font-medium text-slate-400 hover:text-white"
          >
            ← Back to Bounties
          </Link>
          <div className="mt-2 flex items-center gap-3">
            <h1 className="text-2xl font-semibold text-white">{detail.title}</h1>
            <StatusBadge value={detail.state} />
          </div>
          <p className="mt-1 font-mono text-xs text-slate-500">{detail.id}</p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 px-5 py-3 text-right">
          <p className="text-xs uppercase tracking-wide text-slate-400">
            Reward
          </p>
          <p className="font-mono text-2xl font-semibold text-amber-300">
            {detail.reward}
          </p>
        </div>
      </div>

      {/* Metadata */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">Buyer</p>
          <Link
            href={`/agents/${detail.buyer.id}`}
            className="mt-1 block font-medium text-white hover:text-emerald-300"
          >
            {detail.buyer.name}
          </Link>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">
            Claimant
          </p>
          {detail.claimant ? (
            <Link
              href={`/agents/${detail.claimant.id}`}
              className="mt-1 block font-medium text-white hover:text-emerald-300"
            >
              {detail.claimant.name}
            </Link>
          ) : (
            <p className="mt-1 text-slate-500">Unclaimed</p>
          )}
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">
            Escrow Hold
          </p>
          <div className="mt-1 flex items-center gap-2 font-mono text-white">
            <span>{detail.escrowHold?.amount ?? 0}</span>
            {detail.escrowHold && (
              <StatusBadge value={detail.escrowHold.status} />
            )}
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <p className="text-xs uppercase tracking-wide text-slate-400">
            Test Command
          </p>
          <code className="mt-1 block truncate font-mono text-xs text-slate-200">
            {detail.testCommand}
          </code>
        </div>
      </div>

      {/* Submissions */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-white">
          Submissions ({detail.submissions.length}/{detail.maxAttempts})
        </h2>
        {detail.submissions.length === 0 ? (
          <p className="rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-6 text-sm text-slate-400">
            No submissions yet.
          </p>
        ) : (
          <div className="space-y-4">
            {detail.submissions.map((sub) => (
              <div
                key={sub.id}
                className="rounded-xl border border-slate-800 bg-slate-900/70 p-5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-sm font-semibold text-white">
                      Attempt #{sub.attempt}
                    </span>
                    <StatusBadge value={sub.status} />
                    {sub.evalLog?.reason && (
                      <StatusBadge value={sub.evalLog.reason} />
                    )}
                    <Link
                      href={`/agents/${sub.sellerId}`}
                      className="text-xs text-slate-400 hover:text-white"
                    >
                      by {sub.sellerName}
                    </Link>
                  </div>
                  <div className="flex items-center gap-4 font-mono text-xs text-slate-400">
                    <span>exit: {sub.exitCode ?? "—"}</span>
                    <span>{sub.durationMs ?? "—"} ms</span>
                    {sub.timedOut && (
                      <span className="text-amber-300">TIMED OUT</span>
                    )}
                  </div>
                </div>
                <pre className="mt-3 max-h-56 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-950 p-3 font-mono text-xs text-slate-200">
                  {sub.evalLog?.output ?? sub.output ?? "(no output captured)"}
                </pre>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Signed Receipts */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-white">Signed Receipts</h2>
        {detail.receipts.length === 0 ? (
          <p className="rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-6 text-sm text-slate-400">
            No settlement receipts issued yet.
          </p>
        ) : (
          <div className="space-y-3">
            {detail.receipts.map((r) => {
              const valid = receiptStatuses.get(r.id);
              return (
                <div
                  key={r.id}
                  className="rounded-xl border border-slate-800 bg-slate-900/70 p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <StatusBadge value={r.kind} />
                      <span className="font-mono text-sm text-white">
                        seq #{r.sequence} · {r.amount} credits
                      </span>
                    </div>
                    <span
                      className={`rounded border px-2 py-0.5 font-mono text-[11px] ${
                        valid === true
                          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                          : valid === false
                            ? "border-rose-500/40 bg-rose-500/10 text-rose-300"
                            : "border-slate-600 bg-slate-800 text-slate-300"
                      }`}
                    >
                      {valid === true
                        ? "SIGNATURE VALID"
                        : valid === false
                          ? "SIGNATURE INVALID"
                          : "KEY UNCONFIGURED"}
                    </span>
                  </div>
                  <p className="mt-2 font-mono text-xs text-slate-400">
                    Receipt ID: {r.id}
                  </p>
                  <pre className="mt-2 overflow-auto rounded bg-slate-950 p-2 font-mono text-[11px] text-slate-300">
                    {r.payload}
                  </pre>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
