import { listErc8183Attestations } from "@realm/domain";
import { getErc8183EvaluatorInfo } from "@realm/erc8183-evaluator";
import { Erc8183Client } from "@/components/Erc8183Client";
import {
  getPublicEvaluatorInfo,
  isPublicVerifierMode,
  listPublicAttestations,
} from "@/lib/public-verifier";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export default async function Erc8183Page() {
  if (isPublicVerifierMode()) {
    const info = getPublicEvaluatorInfo();
    const initialAttestations = listPublicAttestations({ limit: 50 }).map(
      (row) => ({
        id: row.id,
        reasonHash: row.reasonHash,
        chainId: row.chainId,
        contractAddress: row.contractAddress,
        jobId: row.jobId,
        deliverableHash: row.deliverableHash,
        outcome: row.outcome,
        txHash: row.txHash,
        exitCode: row.exitCode,
        timedOut: row.timedOut,
        durationMs: row.durationMs,
        createdAt: row.createdAt,
      }),
    );

    return (
      <Erc8183Client
        info={info}
        initialAttestations={initialAttestations}
        publicVerifierMode
      />
    );
  }

  const info = getErc8183EvaluatorInfo();
  const rows = await listErc8183Attestations(getPrisma(), { limit: 50 });

  const initialAttestations = rows.map((row) => ({
    id: row.id,
    reasonHash: row.reasonHash,
    chainId: row.chainId,
    contractAddress: row.contractAddress,
    jobId: row.jobId,
    deliverableHash: row.deliverableHash,
    outcome: row.outcome,
    txHash: row.txHash,
    exitCode: row.exitCode,
    timedOut: row.timedOut,
    durationMs: row.durationMs,
    createdAt: row.createdAt.toISOString(),
  }));

  return (
    <Erc8183Client info={info} initialAttestations={initialAttestations} />
  );
}
