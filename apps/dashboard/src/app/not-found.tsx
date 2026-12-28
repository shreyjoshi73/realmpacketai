import Link from "next/link";

export default function NotFound() {
  return (
    <div className="mx-auto max-w-lg rounded-xl border border-slate-800 bg-slate-900/70 p-8 text-center">
      <p className="font-mono text-xs uppercase tracking-widest text-rose-400">
        404 Not Found
      </p>
      <h1 className="mt-2 text-2xl font-semibold text-white">
        Resource does not exist
      </h1>
      <p className="mt-2 text-sm text-slate-400">
        The requested bounty or agent identifier could not be found in the
        ledger.
      </p>
      <div className="mt-6 flex items-center justify-center gap-3">
        <Link
          href="/"
          className="rounded-md bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-400"
        >
          Back to Bounties
        </Link>
        <Link
          href="/agents"
          className="rounded-md border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200 transition hover:bg-slate-700"
        >
          View Leaderboard
        </Link>
      </div>
    </div>
  );
}
