const BADGE_STYLES: Record<string, string> = {
  OPEN: "border-sky-500/40 bg-sky-500/10 text-sky-300",
  CLAIMED: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  VERIFYING: "border-violet-500/40 bg-violet-500/10 text-violet-300",
  PAID: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  REFUNDED: "border-rose-500/40 bg-rose-500/10 text-rose-300",
  ACTIVE: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  RELEASED: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  ESCROW_LOCK: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  ESCROW_RELEASE: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  ESCROW_REFUND: "border-rose-500/40 bg-rose-500/10 text-rose-300",
  DEV_GRANT: "border-cyan-500/40 bg-cyan-500/10 text-cyan-300",
  BUYER: "border-indigo-500/40 bg-indigo-500/10 text-indigo-300",
  SELLER: "border-teal-500/40 bg-teal-500/10 text-teal-300",
  PENDING: "border-slate-500/40 bg-slate-500/10 text-slate-300",
  PASSED: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  FAILED: "border-rose-500/40 bg-rose-500/10 text-rose-300",
  EXIT_ZERO: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  EXIT_NONZERO: "border-rose-500/40 bg-rose-500/10 text-rose-300",
  TIMEOUT: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  INFRA_ERROR: "border-rose-500/40 bg-rose-500/10 text-rose-300",
  COMPLETE: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  REJECT: "border-rose-500/40 bg-rose-500/10 text-rose-300",
};

export function StatusBadge({ value }: { value: string }) {
  const style =
    BADGE_STYLES[value] ?? "border-slate-600/50 bg-slate-800 text-slate-300";
  return (
    <span
      className={`inline-flex items-center rounded border px-2 py-0.5 font-mono text-[11px] font-medium tracking-wide ${style}`}
    >
      {value}
    </span>
  );
}
