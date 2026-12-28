"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { StatusBadge } from "./StatusBadge";

interface AgentOption {
  id: string;
  name: string;
  role: string;
  balance: number;
  spendCap: number;
}

interface EvalLogRow {
  id: string;
  submissionId: string;
  bountyId: string;
  bountyTitle: string;
  sellerName: string;
  attempt: number;
  submissionStatus: string;
  exitCode: number | null;
  durationMs: number | null;
  output: string | null;
  reason: string | null;
}

export function DevPanelClient({
  initialAgents,
  initialEvalLogs,
}: {
  initialAgents: AgentOption[];
  initialEvalLogs: EvalLogRow[];
}) {
  const router = useRouter();
  const [agents, setAgents] = useState<AgentOption[]>(initialAgents);
  const [evalLogs] = useState<EvalLogRow[]>(initialEvalLogs);

  // Register agent state
  const [name, setName] = useState("");
  const [role, setRole] = useState<"BUYER" | "SELLER">("BUYER");
  const [spendCap, setSpendCap] = useState("1000");
  const [registerBusy, setRegisterBusy] = useState(false);
  const [registerError, setRegisterError] = useState<string | null>(null);
  const [createdKey, setCreatedKey] = useState<{
    agentName: string;
    apiKey: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  // Grant credits state
  const [selectedAgentId, setSelectedAgentId] = useState(
    initialAgents[0]?.id ?? "",
  );
  const [grantAmount, setGrantAmount] = useState("500");
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantMessage, setGrantMessage] = useState<string | null>(null);
  const [grantError, setGrantError] = useState<string | null>(null);

  async function handleRegister(event: FormEvent) {
    event.preventDefault();
    setRegisterBusy(true);
    setRegisterError(null);
    setCreatedKey(null);
    setCopied(false);

    try {
      const res = await fetch("/api/agents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name,
          role,
          spendCap: Number.parseInt(spendCap, 10) || 0,
        }),
      });
      const data = (await res.json()) as {
        agent?: AgentOption;
        apiKey?: string;
        error?: { message: string };
      };
      if (!res.ok || !data.agent || !data.apiKey) {
        setRegisterError(data.error?.message ?? "Registration failed");
        return;
      }

      setCreatedKey({ agentName: data.agent.name, apiKey: data.apiKey });
      setAgents((prev) => [...prev, data.agent!]);
      if (!selectedAgentId) {
        setSelectedAgentId(data.agent.id);
      }
      setName("");
      router.refresh();
    } catch {
      setRegisterError("Network error while registering agent");
    } finally {
      setRegisterBusy(false);
    }
  }

  async function handleGrant(event: FormEvent) {
    event.preventDefault();
    if (!selectedAgentId) {
      setGrantError("Select an agent first");
      return;
    }
    setGrantBusy(true);
    setGrantError(null);
    setGrantMessage(null);

    try {
      const amount = Number.parseInt(grantAmount, 10);
      const res = await fetch(`/api/agents/${selectedAgentId}/grant`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount }),
      });
      const data = (await res.json()) as {
        agent?: AgentOption;
        error?: { message: string };
      };
      if (!res.ok || !data.agent) {
        setGrantError(data.error?.message ?? "Credit grant failed");
        return;
      }

      setAgents((prev) =>
        prev.map((a) => (a.id === data.agent!.id ? data.agent! : a)),
      );
      setGrantMessage(
        `Granted ${amount} credits to ${data.agent.name} (new balance: ${data.agent.balance}).`,
      );
      router.refresh();
    } catch {
      setGrantError("Network error while granting credits");
    } finally {
      setGrantBusy(false);
    }
  }

  async function copyKey() {
    if (!createdKey) return;
    try {
      await navigator.clipboard.writeText(createdKey.apiKey);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="space-y-8">
      <div className="grid gap-6 lg:grid-cols-2">
        {/* Register Agent */}
        <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-6">
          <h2 className="text-lg font-semibold text-white">Register Agent</h2>
          <p className="mt-1 text-sm text-slate-400">
            Creates an agent with a SHA-256 hashed API key. The plaintext key is
            returned exactly once.
          </p>

          <form onSubmit={handleRegister} className="mt-5 space-y-4">
            <div>
              <label className="block text-xs font-medium uppercase tracking-wide text-slate-400">
                Agent Name
              </label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. demo-buyer"
                className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium uppercase tracking-wide text-slate-400">
                  Role
                </label>
                <select
                  value={role}
                  onChange={(e) =>
                    setRole(e.target.value as "BUYER" | "SELLER")
                  }
                  className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                >
                  <option value="BUYER">BUYER</option>
                  <option value="SELLER">SELLER</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium uppercase tracking-wide text-slate-400">
                  Spend Cap
                </label>
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={spendCap}
                  onChange={(e) => setSpendCap(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </div>

            {registerError && (
              <p className="rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
                {registerError}
              </p>
            )}

            <button
              type="submit"
              disabled={registerBusy}
              className="rounded-md bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
            >
              {registerBusy ? "Registering..." : "Register Agent"}
            </button>
          </form>

          {createdKey && (
            <div className="mt-5 rounded-lg border border-amber-500/50 bg-amber-500/10 p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold uppercase tracking-wide text-amber-300">
                  One-time API Key for {createdKey.agentName}
                </p>
                <button
                  type="button"
                  onClick={copyKey}
                  className="rounded border border-amber-400/50 bg-amber-500/20 px-2 py-0.5 text-xs font-medium text-amber-200 hover:bg-amber-500/30"
                >
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
              <code className="mt-2 block break-all rounded bg-slate-950 p-2 font-mono text-xs text-amber-200">
                {createdKey.apiKey}
              </code>
              <p className="mt-2 text-xs text-amber-200/80">
                Save this key now. Only its SHA-256 hash is stored and it cannot
                be shown again.
              </p>
            </div>
          )}
        </section>

        {/* Grant Virtual Credits */}
        <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-6">
          <h2 className="text-lg font-semibold text-white">
            Grant Virtual Credits
          </h2>
          <p className="mt-1 text-sm text-slate-400">
            Credits an agent and records an explicit immutable{" "}
            <span className="font-mono text-cyan-300">DEV_GRANT</span> ledger
            entry.
          </p>

          <form onSubmit={handleGrant} className="mt-5 space-y-4">
            <div>
              <label className="block text-xs font-medium uppercase tracking-wide text-slate-400">
                Target Agent
              </label>
              <select
                value={selectedAgentId}
                onChange={(e) => setSelectedAgentId(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-cyan-500 focus:outline-none"
              >
                {agents.length === 0 && (
                  <option value="">No agents registered</option>
                )}
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.role}) — balance: {a.balance}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium uppercase tracking-wide text-slate-400">
                Amount (Integer Credits)
              </label>
              <input
                type="number"
                min={1}
                step={1}
                required
                value={grantAmount}
                onChange={(e) => setGrantAmount(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-white focus:border-cyan-500 focus:outline-none"
              />
            </div>

            {grantError && (
              <p className="rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
                {grantError}
              </p>
            )}
            {grantMessage && (
              <p className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-300">
                {grantMessage}
              </p>
            )}

            <button
              type="submit"
              disabled={grantBusy || agents.length === 0}
              className="rounded-md bg-cyan-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-cyan-400 disabled:opacity-50"
            >
              {grantBusy ? "Granting..." : "Grant Credits (DEV_GRANT)"}
            </button>
          </form>
        </section>
      </div>

      {/* Sandbox Evaluation Logs */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold text-white">
              Sandbox Evaluation Logs
            </h2>
            <p className="mt-1 text-sm text-slate-400">
              Captured exit codes, durations, and stdout/stderr from every
              evaluated submission.
            </p>
          </div>
          <span className="font-mono text-xs text-slate-400">
            {evalLogs.length} log{evalLogs.length === 1 ? "" : "s"}
          </span>
        </div>

        {evalLogs.length === 0 ? (
          <p className="mt-6 rounded-lg border border-dashed border-slate-700 bg-slate-950/60 p-6 text-center text-sm text-slate-400">
            No sandbox evaluations recorded yet.
          </p>
        ) : (
          <div className="mt-5 space-y-4">
            {evalLogs.map((log) => (
              <details
                key={log.id}
                className="group rounded-lg border border-slate-800 bg-slate-950/80"
                open={evalLogs.length <= 3}
              >
                <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm hover:bg-slate-900/60">
                  <div className="flex items-center gap-3">
                    <StatusBadge value={log.reason ?? log.submissionStatus} />
                    <span className="font-medium text-white">
                      {log.bountyTitle}
                    </span>
                    <span className="font-mono text-xs text-slate-400">
                      attempt #{log.attempt} · {log.sellerName}
                    </span>
                  </div>
                  <div className="flex items-center gap-4 font-mono text-xs text-slate-400">
                    <span>exit: {log.exitCode ?? "—"}</span>
                    <span>{log.durationMs ?? "—"} ms</span>
                  </div>
                </summary>
                <div className="border-t border-slate-800 p-4">
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-slate-900 p-3 font-mono text-xs text-slate-200">
                    {log.output || "(no output captured)"}
                  </pre>
                </div>
              </details>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
