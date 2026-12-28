import type { KeyObject } from "node:crypto";
import {
  DEFAULT_EVALUATION_TIMEOUT_MS,
} from "@realm/domain";
import { createEvaluator, type SandboxEvaluator } from "@realm/sandbox";
import {
  parseAbiItem,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { ERC8183_ABI } from "./abi.js";
import {
  buildAttestationBundle,
  computeDeliverableHash,
} from "./attestation.js";
import {
  JOB_STATUS_NAMES,
  JobStatus,
  type ERC8183EvaluatorConfig,
  type ERC8183Job,
  type EvaluationDecision,
  type JobEvidence,
  type JobSubmittedEventInfo,
  type WatchHandle,
  type WatchSubmittedJobsOptions,
} from "./types.js";

const JOB_SUBMITTED_EVENT = parseAbiItem(
  "event JobSubmitted(uint256 indexed jobId, address indexed provider, bytes32 deliverable)",
);

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const EMPTY_OPT_PARAMS: Hex = "0x";

function sameAddress(a: Address, b: Address): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function sameBytes32(a: Hex, b: Hex): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export class ERC8183EvaluatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ERC8183EvaluatorError";
  }
}

/**
 * Turns RealmPacketAI's deterministic SandboxEvaluator into a spec-compliant
 * ERC-8183 Evaluator service. Connects via viem to any ERC-8183 contract.
 */
export class ERC8183Evaluator {
  public readonly publicClient: PublicClient;
  public readonly walletClient: WalletClient;
  public readonly contractAddress: Address;
  public readonly evaluatorAddress: Address;

  private readonly account: Account;
  private readonly chain: Chain | null;
  private readonly sandboxEvaluator: SandboxEvaluator;
  private readonly allowSelfEvaluation: boolean;
  private readonly signingPrivateKey?: string | KeyObject;
  private readonly defaultTimeoutMs: number;
  private cachedChainId: number | undefined;

  constructor(config: ERC8183EvaluatorConfig) {
    const account = config.walletClient.account;
    if (!account) {
      throw new ERC8183EvaluatorError(
        "walletClient must be configured with an evaluator account",
      );
    }

    this.publicClient = config.publicClient;
    this.walletClient = config.walletClient;
    this.contractAddress = config.contractAddress;
    this.account = account;
    this.evaluatorAddress = account.address;
    this.chain = config.chain ?? config.walletClient.chain ?? null;
    this.sandboxEvaluator = config.sandboxEvaluator ?? createEvaluator();
    this.allowSelfEvaluation = config.allowSelfEvaluation ?? false;
    this.signingPrivateKey = config.signingPrivateKey;
    this.defaultTimeoutMs =
      config.defaultTimeoutMs ?? DEFAULT_EVALUATION_TIMEOUT_MS;
  }

  /**
   * Reads a job struct directly from the ERC-8183 contract via `getJob(jobId)`.
   */
  async getJob(jobId: bigint): Promise<ERC8183Job> {
    const raw = await this.publicClient.readContract({
      address: this.contractAddress,
      abi: ERC8183_ABI,
      functionName: "getJob",
      args: [jobId],
    });

    return {
      id: raw.id,
      client: raw.client,
      provider: raw.provider,
      evaluator: raw.evaluator,
      description: raw.description,
      budget: raw.budget,
      expiredAt: raw.expiredAt,
      status: raw.status as JobStatus,
      hook: raw.hook,
      deliverable: raw.deliverable,
      reason: raw.reason,
    };
  }

  /**
   * Verifies on-chain invariants and deliverable commitment, runs the
   * deterministic sandbox (unless the patch hash mismatches), signs the
   * attestation bundle with Ed25519, and settles via `complete` or `reject`.
   */
  async evaluateSubmittedJob(
    jobId: bigint,
    evidence: JobEvidence,
  ): Promise<EvaluationDecision> {
    const job = await this.getJob(jobId);

    if (job.status !== JobStatus.Submitted) {
      const label = JOB_STATUS_NAMES[job.status] ?? String(job.status);
      throw new ERC8183EvaluatorError(
        `Job ${jobId.toString()} is not Submitted (current status: ${label})`,
      );
    }

    if (!sameAddress(job.evaluator, this.evaluatorAddress)) {
      throw new ERC8183EvaluatorError(
        `Job ${jobId.toString()} evaluator (${job.evaluator}) does not match configured evaluator (${this.evaluatorAddress})`,
      );
    }

    if (!this.allowSelfEvaluation && sameAddress(job.client, job.evaluator)) {
      throw new ERC8183EvaluatorError(
        `Refusing self-evaluation for job ${jobId.toString()}: client and evaluator are both ${job.client}`,
      );
    }

    const chainId = await this.getChainId();
    const computedDeliverableHash = computeDeliverableHash(evidence.fixPatch);

    // Reject immediately on deliverable hash mismatch without executing untrusted code.
    if (!sameBytes32(computedDeliverableHash, job.deliverable)) {
      const attestation = buildAttestationBundle({
        chainId,
        contractAddress: this.contractAddress,
        jobId,
        deliverableHash: job.deliverable,
        outcome: "REJECT",
        exitCode: -1,
        timedOut: false,
        durationMs: 0,
        stdout: "",
        stderr: `Deliverable hash mismatch: expected ${job.deliverable}, got ${computedDeliverableHash}`,
        signingPrivateKey: this.signingPrivateKey,
      });

      const txHash = await this.submitDecisionOnChain(
        "reject",
        jobId,
        attestation.reasonHash,
      );

      return {
        jobId,
        outcome: "REJECT",
        reasonHash: attestation.reasonHash,
        txHash,
        attestation,
        hashMismatch: true,
      };
    }

    const sandboxResult = await this.sandboxEvaluator.evaluate({
      repositorySnapshot: evidence.repositorySnapshot,
      testFiles: evidence.testFiles,
      fixPatch: evidence.fixPatch,
      testCommand: evidence.testCommand,
      timeoutMs: evidence.timeoutMs ?? this.defaultTimeoutMs,
    });

    const outcome =
      sandboxResult.exitCode === 0 && !sandboxResult.timedOut
        ? "COMPLETE"
        : "REJECT";

    const attestation = buildAttestationBundle({
      chainId,
      contractAddress: this.contractAddress,
      jobId,
      deliverableHash: computedDeliverableHash,
      outcome,
      exitCode: sandboxResult.exitCode,
      timedOut: sandboxResult.timedOut,
      durationMs: sandboxResult.durationMs,
      stdout: sandboxResult.output,
      stderr: "",
      signingPrivateKey: this.signingPrivateKey,
    });

    const txHash = await this.submitDecisionOnChain(
      outcome === "COMPLETE" ? "complete" : "reject",
      jobId,
      attestation.reasonHash,
    );

    return {
      jobId,
      outcome,
      reasonHash: attestation.reasonHash,
      txHash,
      attestation,
      sandboxResult,
      hashMismatch: false,
    };
  }

  /**
   * Polls `JobSubmitted` logs for jobs assigned to this evaluator, resolves
   * off-chain evidence, and settles each submitted job on-chain.
   */
  watchSubmittedJobs(options: WatchSubmittedJobsOptions): WatchHandle {
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const seen = new Set<string>();
    let stopped = false;
    let inFlight = false;
    let lastScannedBlock: bigint | undefined =
      options.fromBlock !== undefined
        ? options.fromBlock > 0n
          ? options.fromBlock - 1n
          : -1n
        : options.includeExisting
          ? -1n
          : undefined;

    const pollOnce = async (): Promise<EvaluationDecision[]> => {
      if (stopped || inFlight) {
        return [];
      }
      inFlight = true;
      const decisions: EvaluationDecision[] = [];

      try {
        const latestBlock = await this.publicClient.getBlockNumber();
        if (lastScannedBlock === undefined) {
          lastScannedBlock = latestBlock > 0n ? latestBlock - 1n : -1n;
        }
        const fromBlock = lastScannedBlock + 1n;
        if (fromBlock > latestBlock) {
          return decisions;
        }

        const logs = await this.publicClient.getLogs({
          address: this.contractAddress,
          event: JOB_SUBMITTED_EVENT,
          fromBlock,
          toBlock: latestBlock,
        });

        for (const log of logs) {
          if (stopped) {
            break;
          }
          const jobId = log.args.jobId;
          const provider = log.args.provider;
          const deliverable = log.args.deliverable;
          if (
            jobId === undefined ||
            provider === undefined ||
            deliverable === undefined
          ) {
            continue;
          }

          const txHash = log.transactionHash;
          const key = `${jobId.toString()}:${txHash}`;
          if (seen.has(key)) {
            continue;
          }

          const eventInfo: JobSubmittedEventInfo = {
            jobId,
            provider,
            deliverable,
            blockNumber: log.blockNumber,
            transactionHash: txHash,
          };

          try {
            const job = await this.getJob(jobId);
            if (job.status !== JobStatus.Submitted) {
              seen.add(key);
              continue;
            }
            if (!sameAddress(job.evaluator, this.evaluatorAddress)) {
              seen.add(key);
              continue;
            }

            const evidence = await options.resolveEvidence(eventInfo, job);
            if (!evidence) {
              // Do not mark seen so a later poll can retry once evidence arrives.
              continue;
            }

            const decision = await this.evaluateSubmittedJob(jobId, evidence);
            seen.add(key);
            decisions.push(decision);
            if (options.onDecision) {
              await options.onDecision(decision);
            }
          } catch (err) {
            options.onError?.(err, eventInfo);
          }
        }

        lastScannedBlock = latestBlock;
      } catch (err) {
        options.onError?.(err);
      } finally {
        inFlight = false;
      }

      return decisions;
    };

    const timer = setInterval(() => {
      void pollOnce();
    }, pollIntervalMs);
    timer.unref?.();

    return {
      stop() {
        stopped = true;
        clearInterval(timer);
      },
      pollOnce,
    };
  }

  private async getChainId(): Promise<number> {
    if (this.cachedChainId === undefined) {
      this.cachedChainId = await this.publicClient.getChainId();
    }
    return this.cachedChainId;
  }

  private async submitDecisionOnChain(
    fnName: "complete" | "reject",
    jobId: bigint,
    reasonHash: Hex,
  ): Promise<Hex> {
    const txHash = await this.walletClient.writeContract({
      address: this.contractAddress,
      abi: ERC8183_ABI,
      functionName: fnName,
      args: [jobId, reasonHash, EMPTY_OPT_PARAMS],
      account: this.account,
      chain: this.chain,
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({
      hash: txHash,
    });
    if (receipt.status !== "success") {
      throw new ERC8183EvaluatorError(
        `On-chain ${fnName}(${jobId.toString()}) transaction reverted: ${txHash}`,
      );
    }

    return txHash;
  }
}
