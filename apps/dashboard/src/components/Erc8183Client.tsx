"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { StatusBadge } from "./StatusBadge";

export interface Erc8183InfoDto {
  evaluatorAddress: string | null;
  ed25519PublicKeyPem: string | null;
  allowSelfEvaluation: false;
  sandboxDriver: "e2b" | "local";
  supportedNetworks: Array<{
    chainId: number;
    name: string;
    kind: "testnet" | "local";
    rpcEnvVar?: string;
  }>;
}

export interface Erc8183AttestationRowDto {
  id: string;
  reasonHash: string;
  chainId: number;
  contractAddress: string;
  jobId: string;
  deliverableHash: string;
  outcome: string;
  txHash: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  createdAt: string;
}

interface VerificationApiResponse {
  attestation: Erc8183AttestationRowDto & { bundleJson: string };
  bundle: Record<string, unknown> | null;
  verification: {
    signatureValid: boolean;
    reasonHashMatches: boolean;
    verified: boolean;
    matchesServerKey?: boolean;
  };
}

interface DemoRunApiResponse {
  chainId: number;
  escrowAddress: string;
  usdcAddress: string;
  evaluatorAddress: string;
  runs: Array<{
    label: string;
    jobId: string;
    outcome: string;
    reasonHash: string;
    txHash: string;
    durationMs: number;
  }>;
}

const BASE_SEPOLIA_CHAIN_ID = 84532;
const GLAMA_CONNECTOR_URL =
  "https://glama.ai/mcp/connectors/io.github.shreyjoshi73/realmpacketai";
const GLAMA_BADGE_URL =
  "https://glama.ai/mcp/connectors/io.github.shreyjoshi73/realmpacketai/badges/score.svg";

function baseSepoliaTxUrl(txHash: string): string {
  return `https://sepolia.basescan.org/tx/${txHash}`;
}

function truncateMiddle(value: string, head = 10, tail = 8): string {
  if (value.length <= head + tail + 3) {
    return value;
  }
  return `${value.slice(0, head)}...${value.slice(-tail)}`;
}

function compactPublicKey(pem: string): string {
  const body = pem
    .replace(/-----BEGIN PUBLIC KEY-----/g, "")
    .replace(/-----END PUBLIC KEY-----/g, "")
    .replace(/\s+/g, "");
  return truncateMiddle(body, 22, 16);
}

export function Erc8183Client({
  info,
  initialAttestations,
  publicVerifierMode = false,
}: {
  info: Erc8183InfoDto;
  initialAttestations: Erc8183AttestationRowDto[];
  publicVerifierMode?: boolean;
}) {
  const router = useRouter();
  const [attestations, setAttestations] =
    useState<Erc8183AttestationRowDto[]>(initialAttestations);
  const [copiedKey, setCopiedKey] = useState(false);

  // Verifier state
  const [hashInput, setHashInput] = useState("");
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verifyResult, setVerifyResult] =
    useState<VerificationApiResponse | null>(null);

  // Demo run state
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoError, setDemoError] = useState<string | null>(null);
  const [demoSummary, setDemoSummary] = useState<DemoRunApiResponse | null>(
    null,
  );

  async function copyPublicKey() {
    if (!info.ed25519PublicKeyPem) return;
    try {
      await navigator.clipboard.writeText(info.ed25519PublicKeyPem);
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 2000);
    } catch {
      setCopiedKey(false);
    }
  }

  async function runVerification(targetHash: string) {
    const trimmed = targetHash.trim();
    if (!trimmed) {
      setVerifyError("Enter a 0x-prefixed 32-byte reasonHash to verify.");
      setVerifyResult(null);
      return;
    }

    setVerifyBusy(true);
    setVerifyError(null);
    setVerifyResult(null);

    try {
      const res = await fetch(
        `/api/erc8183/attestations/${encodeURIComponent(trimmed)}`,
        { cache: "no-store" },
      );
      const data = (await res.json()) as VerificationApiResponse & {
        error?: { message?: string };
      };
      if (!res.ok) {
        setVerifyError(
          data.error?.message ?? `Attestation lookup failed (${res.status})`,
        );
        return;
      }
      setVerifyResult(data);
    } catch {
      setVerifyError("Network error while verifying attestation.");
    } finally {
      setVerifyBusy(false);
    }
  }

  async function handleVerifySubmit(event: FormEvent) {
    event.preventDefault();
    await runVerification(hashInput);
  }

  async function refreshAttestations() {
    try {
      const res = await fetch("/api/erc8183/attestations", {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        attestations?: Erc8183AttestationRowDto[];
      };
      if (data.attestations) {
        setAttestations(data.attestations);
      }
    } catch {
      // Ignore transient refresh errors.
    }
  }

  async function handleRunDemo() {
    setDemoBusy(true);
    setDemoError(null);
    setDemoSummary(null);

    try {
      const res = await fetch("/api/erc8183/demo-run", {
        method: "POST",
      });
      const data = (await res.json()) as DemoRunApiResponse & {
        error?: { message?: string };
      };
      if (!res.ok) {
        setDemoError(
          data.error?.message ?? `Demo run failed (${res.status})`,
        );
        return;
      }

      setDemoSummary(data);
      await refreshAttestations();
      router.refresh();
      const firstHash = data.runs[0]?.reasonHash;
      if (firstHash) {
        setHashInput(firstHash);
        await runVerification(firstHash);
      }
    } catch {
      setDemoError("Network error while running local EVM demo.");
    } finally {
      setDemoBusy(false);
    }
  }

  function handleSelectReasonHash(reasonHash: string) {
    setHashInput(reasonHash);
    void runVerification(reasonHash);
  }

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            ERC-8183 Evaluator & Attestations
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Deterministic sandbox evaluation bridge with Ed25519-signed{" "}
            <span className="font-mono text-slate-200">reasonHash</span>{" "}
            commitments for ERC-8183 escrow contracts.
          </p>
        </div>
        {publicVerifierMode ? (
          <span className="inline-flex items-center gap-2 rounded-full border border-slate-700 bg-slate-900/90 px-3.5 py-1.5 font-mono text-xs text-slate-300">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
            Public Read-Only Verifier · Base Sepolia
          </span>
        ) : (
          <button
            type="button"
            onClick={handleRunDemo}
            disabled={demoBusy}
            className="inline-flex items-center gap-2 rounded-md bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {demoBusy ? "Running Local EVM Demo..." : "Run Local EVM ERC-8183 Demo"}
          </button>
        )}
      </div>

      {demoError && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
          {demoError}
        </div>
      )}

      {demoSummary && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium text-emerald-200">
              Settled 2 ERC-8183 jobs on local JS EVM (chainId{" "}
              {demoSummary.chainId})
            </p>
            <span className="font-mono text-xs text-emerald-300/90">
              escrow: {truncateMiddle(demoSummary.escrowAddress, 10, 8)}
            </span>
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {demoSummary.runs.map((run) => (
              <button
                key={run.reasonHash}
                type="button"
                onClick={() => handleSelectReasonHash(run.reasonHash)}
                className="flex items-center justify-between rounded-md border border-emerald-500/30 bg-slate-950/70 px-3 py-2 text-left text-xs transition hover:border-emerald-400"
              >
                <div className="flex items-center gap-2">
                  <StatusBadge value={run.outcome} />
                  <span className="font-mono text-slate-200">
                    Job #{run.jobId}
                  </span>
                </div>
                <span className="font-mono text-slate-400">
                  {truncateMiddle(run.reasonHash, 8, 6)}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Evaluator Identity Card */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold text-white">
            Evaluator Identity
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[11px] font-medium text-emerald-300">
              Self-Grading: Blocked
            </span>
            <span
              className={`rounded border px-2.5 py-0.5 font-mono text-[11px] font-medium ${
                info.sandboxDriver === "e2b"
                  ? "border-cyan-500/40 bg-cyan-500/10 text-cyan-300"
                  : "border-amber-500/40 bg-amber-500/10 text-amber-300"
              }`}
            >
              Sandbox: {info.sandboxDriver === "e2b" ? "E2B" : "Local"}
            </span>
          </div>
        </div>

        <div className="mt-5 grid gap-4 md:grid-cols-2">
          <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
                Ed25519 Public Verification Key
              </p>
              {info.ed25519PublicKeyPem && (
                <button
                  type="button"
                  onClick={copyPublicKey}
                  className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] font-medium text-slate-200 transition hover:border-slate-500 hover:text-white"
                >
                  {copiedKey ? "Copied" : "Copy PEM"}
                </button>
              )}
            </div>
            {info.ed25519PublicKeyPem ? (
              <p
                className="mt-2 break-all font-mono text-xs text-emerald-300"
                title={info.ed25519PublicKeyPem}
              >
                {compactPublicKey(info.ed25519PublicKeyPem)}
              </p>
            ) : (
              <p className="mt-2 text-xs text-amber-300">
                Set RECEIPT_SIGNING_PRIVATE_KEY to enable Ed25519 signing
              </p>
            )}
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
              EVM Evaluator Address
            </p>
            {info.evaluatorAddress ? (
              <p className="mt-2 break-all font-mono text-xs text-cyan-300">
                {info.evaluatorAddress}
              </p>
            ) : (
              <p className="mt-2 font-mono text-xs text-slate-400">
                Set ERC8183_EVALUATOR_PRIVATE_KEY for live chain
              </p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              {info.supportedNetworks.map((net) => (
                <span
                  key={net.chainId}
                  className="rounded border border-slate-700/80 bg-slate-900 px-2 py-0.5 font-mono text-[10px] text-slate-300"
                >
                  {net.name} ({net.chainId})
                </span>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Attestation Verifier */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-6">
        <h2 className="text-lg font-semibold text-white">
          Attestation Verifier
        </h2>
        <p className="mt-1 text-sm text-slate-400">
          Enter any <span className="font-mono text-slate-200">0x...</span>{" "}
          <span className="font-mono text-slate-200">reasonHash</span> to verify
          its Ed25519 signature and recomputed canonical hash live.
        </p>

        <form
          onSubmit={handleVerifySubmit}
          className="mt-4 flex flex-col gap-3 sm:flex-row"
        >
          <input
            type="text"
            value={hashInput}
            onChange={(e) => setHashInput(e.target.value)}
            placeholder="0x..."
            spellCheck={false}
            className="flex-1 rounded-md border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={verifyBusy}
            className="rounded-md bg-cyan-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-cyan-400 disabled:opacity-50"
          >
            {verifyBusy ? "Verifying..." : "Verify reasonHash"}
          </button>
        </form>

        {verifyError && (
          <div className="mt-4 rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
            {verifyError}
          </div>
        )}

        {verifyResult && (
          <div className="mt-5 space-y-4 rounded-lg border border-slate-800 bg-slate-950/80 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`inline-flex items-center rounded border px-2.5 py-1 font-mono text-xs font-semibold ${
                    verifyResult.verification.verified
                      ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                      : "border-rose-500/50 bg-rose-500/15 text-rose-300"
                  }`}
                >
                  {verifyResult.verification.verified
                    ? "VERIFIED — CRYPTOGRAPHICALLY VALID"
                    : "INVALID — VERIFICATION FAILED"}
                </span>
                <StatusBadge value={verifyResult.attestation.outcome} />
              </div>
              <div className="flex flex-wrap items-center gap-3 font-mono text-xs">
                <span
                  className={
                    verifyResult.verification.signatureValid
                      ? "text-emerald-300"
                      : "text-rose-300"
                  }
                >
                  signature:{" "}
                  {verifyResult.verification.signatureValid ? "VALID" : "INVALID"}
                </span>
                <span
                  className={
                    verifyResult.verification.reasonHashMatches
                      ? "text-emerald-300"
                      : "text-rose-300"
                  }
                >
                  reasonHash:{" "}
                  {verifyResult.verification.reasonHashMatches
                    ? "MATCH"
                    : "MISMATCH"}
                </span>
              </div>
            </div>

            <div className="grid gap-2 text-xs text-slate-400 sm:grid-cols-3">
              <div>
                <span className="uppercase tracking-wide text-slate-500">
                  Chain / Job
                </span>
                <p className="mt-0.5 font-mono text-slate-200">
                  {verifyResult.attestation.chainId} / #
                  {verifyResult.attestation.jobId}
                </p>
              </div>
              <div>
                <span className="uppercase tracking-wide text-slate-500">
                  Exit / Duration
                </span>
                <p className="mt-0.5 font-mono text-slate-200">
                  exit {verifyResult.attestation.exitCode} ·{" "}
                  {verifyResult.attestation.durationMs} ms
                </p>
              </div>
              <div>
                <span className="uppercase tracking-wide text-slate-500">
                  Tx Hash
                </span>
                <p className="mt-0.5 font-mono text-slate-200">
                  {truncateMiddle(verifyResult.attestation.txHash, 12, 8)}
                </p>
              </div>
            </div>

            <div>
              <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-slate-400">
                Raw Signed Attestation Bundle
              </p>
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-md border border-slate-800 bg-slate-900 p-3 font-mono text-[11px] text-slate-200">
                {JSON.stringify(
                  verifyResult.bundle ?? verifyResult.attestation.bundleJson,
                  null,
                  2,
                )}
              </pre>
            </div>
          </div>
        )}
      </section>

      {/* On-Chain Attestation Feed */}
      <section className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70">
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div>
            <h2 className="text-lg font-semibold text-white">
              On-Chain Attestation Feed
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Click any <span className="font-mono text-slate-200">reasonHash</span>{" "}
              to load and verify its signed bundle above.
            </p>
          </div>
          <span className="font-mono text-xs text-slate-400">
            {attestations.length} attestation
            {attestations.length === 1 ? "" : "s"}
          </span>
        </div>

        {attestations.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-400">
            {publicVerifierMode ? (
              "No public Base Sepolia attestations bundled in this snapshot."
            ) : (
              <>
                No ERC-8183 attestations settled yet. Click{" "}
                <span className="font-medium text-emerald-300">
                  Run Local EVM ERC-8183 Demo
                </span>{" "}
                to generate two real verified settlements.
              </>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-800 bg-slate-950/60 text-xs uppercase tracking-wide text-slate-400">
                <tr>
                  <th className="px-4 py-3 font-medium">Chain</th>
                  <th className="px-4 py-3 font-medium">Job ID</th>
                  <th className="px-4 py-3 font-medium">Outcome</th>
                  <th className="px-4 py-3 font-medium">Deliverable Hash</th>
                  <th className="px-4 py-3 font-medium">Reason Hash</th>
                  <th className="px-4 py-3 font-medium">Tx Hash</th>
                  <th className="px-4 py-3 text-right font-medium">Duration</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {attestations.map((row) => (
                  <tr
                    key={row.id}
                    className="transition hover:bg-slate-800/40"
                  >
                    <td className="px-4 py-3 font-mono text-xs text-slate-300">
                      {row.chainId}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-white">
                      #{row.jobId}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge value={row.outcome} />
                    </td>
                    <td
                      className="px-4 py-3 font-mono text-xs text-slate-400"
                      title={row.deliverableHash}
                    >
                      {truncateMiddle(row.deliverableHash, 10, 6)}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs">
                      <button
                        type="button"
                        onClick={() => handleSelectReasonHash(row.reasonHash)}
                        className="text-cyan-300 underline decoration-cyan-500/40 underline-offset-2 transition hover:text-cyan-200"
                        title={row.reasonHash}
                      >
                        {truncateMiddle(row.reasonHash, 10, 6)}
                      </button>
                    </td>
                    <td
                      className="px-4 py-3 font-mono text-xs text-slate-400"
                      title={row.txHash}
                    >
                      {row.chainId === BASE_SEPOLIA_CHAIN_ID ? (
                        <a
                          href={baseSepoliaTxUrl(row.txHash)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-emerald-300 underline decoration-emerald-500/40 underline-offset-2 transition hover:text-emerald-200"
                        >
                          {truncateMiddle(row.txHash, 10, 6)}
                        </a>
                      ) : (
                        truncateMiddle(row.txHash, 10, 6)
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs text-slate-300">
                      {row.durationMs} ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Footer */}
      <footer className="flex flex-wrap items-center justify-end border-t border-slate-800/80 pt-5">
        <a
          href={GLAMA_CONNECTOR_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2.5 rounded-md border border-slate-800 bg-slate-900/50 px-3 py-1.5 text-xs text-slate-400 transition hover:border-slate-700 hover:bg-slate-900 hover:text-slate-200"
        >
          <span>Listed on Glama</span>
          <img
            src={GLAMA_BADGE_URL}
            alt="RealmPacketAI Glama MCP connector score badge"
            className="h-5 w-auto"
          />
        </a>
      </footer>
    </div>
  );
}
