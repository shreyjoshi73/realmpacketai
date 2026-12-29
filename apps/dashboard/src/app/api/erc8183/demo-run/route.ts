import {
  recordErc8183Attestation,
  upsertErc8183Evidence,
} from "@realm/domain";
import { runLocalEvmDemo } from "@realm/erc8183-evaluator";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/http";
import {
  isPublicVerifierMode,
  publicVerifierDisabledResponse,
} from "@/lib/public-verifier";
import { getPrisma } from "@/lib/server";

export const dynamic = "force-dynamic";

export async function POST() {
  if (isPublicVerifierMode()) {
    return publicVerifierDisabledResponse();
  }
  try {
    const prisma = getPrisma();
    const demo = await runLocalEvmDemo();

    const runs = [];
    for (const job of demo.jobs) {
      const evidence = await upsertErc8183Evidence(prisma, {
        chainId: demo.chainId,
        contractAddress: demo.escrowAddress,
        jobId: job.jobId,
        deliverableHash: job.deliverableHash,
        testCommand: job.testCommand,
        baseFilesJson: job.baseFilesJson,
        testFilesJson: job.testFilesJson,
        fixPatchJson: job.fixPatchJson,
      });

      const attestation = await recordErc8183Attestation(prisma, {
        reasonHash: job.decision.reasonHash,
        chainId: demo.chainId,
        contractAddress: demo.escrowAddress,
        jobId: job.jobId,
        deliverableHash: job.deliverableHash,
        outcome: job.decision.outcome,
        txHash: job.decision.txHash,
        exitCode: job.decision.attestation.payload.exitCode,
        timedOut: job.decision.attestation.payload.timedOut,
        durationMs: job.decision.attestation.payload.durationMs,
        bundleJson: JSON.stringify(job.decision.attestation),
      });

      runs.push({
        label: job.label,
        description: job.description,
        jobId: job.jobId,
        outcome: job.decision.outcome,
        deliverableHash: job.deliverableHash,
        reasonHash: job.decision.reasonHash,
        txHash: job.decision.txHash,
        exitCode: job.decision.attestation.payload.exitCode,
        durationMs: job.decision.attestation.payload.durationMs,
        evidenceId: evidence.id,
        attestationId: attestation.id,
      });
    }

    return NextResponse.json({
      chainId: demo.chainId,
      usdcAddress: demo.usdcAddress,
      escrowAddress: demo.escrowAddress,
      evaluatorAddress: demo.evaluatorAddress,
      runs,
    });
  } catch (err) {
    return jsonError(err);
  }
}
