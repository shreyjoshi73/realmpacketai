"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

export function AutoRefresh({ intervalMs = 5_000 }: { intervalMs?: number }) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const timer = setInterval(() => {
      router.refresh();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [enabled, intervalMs, router]);

  return (
    <button
      type="button"
      onClick={() => setEnabled((prev) => !prev)}
      className="flex items-center gap-2 rounded-md border border-slate-800 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-300 transition hover:border-slate-700 hover:text-white"
      title="Toggle live 5s dashboard polling"
    >
      <span
        className={`h-2 w-2 rounded-full ${
          enabled ? "animate-pulse bg-emerald-400" : "bg-slate-600"
        }`}
      />
      <span>{enabled ? "Live (5s)" : "Paused"}</span>
    </button>
  );
}
