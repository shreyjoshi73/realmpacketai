import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_EVALUATION_TIMEOUT_MS,
  getErc8183Evidence,
  listErc8183Attestations,
  recordErc8183Attestation,
  type PrismaClient,
} from "@realm/domain";
import { parseAbiItem, type Address, type Hex } from "viem";
import { ERC8183Evaluator } from "./evaluator.js";
import {
  JOB_STATUS_NAMES,
  JobStatus,
  type ERC8183Job,
  type EvaluationDecision,
  type JobEvidence,
} from "./types.js";

const JOB_SUBMITTED_EVENT = parseAbiItem(
  "event JobSubmitted(uint256 indexed jobId, address indexed provider, bytes32 deliverable)",
);

export const MAX_LOG_BLOCK_RANGE = 500n;
export const DEFAULT_INITIAL_LOOKBACK_BLOCKS = 50n;
export const DEFAULT_WORKER_POLL_INTERVAL_MS = 4_000;

export type ERC8183WorkerLogger = (line: string) => void;

export interface ERC8183WorkerCursor {
  chainId: number;
  contractAddress: Address;
  lastScannedBlock: string;
  pendingJobIds?: string[];
  updatedAt: string;
}

export interface ERC8183WorkerConfig {
  evaluator: ERC8183Evaluator;
  prisma: PrismaClient;
  chainId: number;
  pollIntervalMs?: number;
  maxBlockRange?: bigint;
  initialLookbackBlocks?: bigint;
  cursorPath?: string;
  fromBlock?: bigint;
  evaluationTimeoutMs?: number;
  logger?: ERC8183WorkerLogger;
  onSettled?: (decision: EvaluationDecision) => Promise<void> | void;
}

export interface ERC8183WorkerLoopOptions {
  once?: boolean;
  signal?: AbortSignal;
}

export interface WorkerTickResult {
  fromBlock: bigint | null;
  toBlock: bigint | null;
  latestBlock: bigint;
  windowsScanned: number;
  eventsSeen: number;
  pendingCount: number;
  settled: EvaluationDecision[];
  skipped: Array<{ jobId: string; reason: string }>;
  waitingForEvidence: string[];
  errors: Array<{ jobId?: string; message: string }>;
}

function defaultLogger(line: string): void {
  process.stdout.write(`${line}\n`);
}

function sameAddress(a: Address, b: Address): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function formatLogFields(
  fields: Record<string, string | number | boolean | undefined>,
): string {
  const parts: string[] = ["[erc8183-worker]"];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      continue;
    }
    const serialized =
      typeof value === "string" && /\s/.test(value)
        ? JSON.stringify(value)
        : String(value);
    parts.push(`${key}=${serialized}`);
  }
  return parts.join(" ");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseTestFilesJson(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error("Stored testFilesJson must be a JSON array of strings");
  }
  return parsed;
}

function loadCursorFile(
  cursorPath: string,
  chainId: number,
  contractAddress: Address,
): { lastScannedBlock: bigint; pendingJobIds: string[] } | null {
  if (!existsSync(cursorPath)) {
    return null;
  }
  try {
    const raw = JSON.parse(
      readFileSync(cursorPath, "utf8"),
    ) as Partial<ERC8183WorkerCursor>;
    if (
      raw.chainId !== chainId ||
      typeof raw.contractAddress !== "string" ||
      raw.contractAddress.toLowerCase() !== contractAddress.toLowerCase() ||
      typeof raw.lastScannedBlock !== "string" ||
      !/^-?\d+$/.test(raw.lastScannedBlock)
    ) {
      return null;
    }
    const lastScannedBlock = BigInt(raw.lastScannedBlock);
    if (lastScannedBlock < -1n) {
      return null;
    }
    const pendingJobIds = Array.isArray(raw.pendingJobIds)
      ? raw.pendingJobIds.filter((id): id is string => typeof id === "string" && /^\d+$/.test(id))
      : [];
    return { lastScannedBlock, pendingJobIds };
  } catch {
    return null;
  }
}

function saveCursorFile(
  cursorPath: string,
  chainId: number,
  contractAddress: Address,
  lastScannedBlock: bigint,
  pendingJobIds: Iterable<string>,
): void {
  const dir = path.dirname(cursorPath);
  mkdirSync(dir, { recursive: true });
  const payload: ERC8183WorkerCursor = {
    chainId,
    contractAddress: contractAddress.toLowerCase() as Address,
    lastScannedBlock: lastScannedBlock.toString(),
    pendingJobIds: [...pendingJobIds],
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = `${cursorPath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmpPath, cursorPath);
}

/**
 * Autonomous ERC-8183 Evaluator Worker.
 *
 * Scans `JobSubmitted` events in bounded block windows (max 500 blocks per
 * `getLogs` query), retries jobs waiting on off-chain Prisma evidence until
 * expiry, executes sandbox evaluation via `ERC8183Evaluator`, settles on-chain
 * via `complete()` or `reject()`, and persists signed attestations in Prisma.
 */
export class ERC8183Worker {
  public readonly evaluator: ERC8183Evaluator;
  public readonly prisma: PrismaClient;
  public readonly chainId: number;
  public readonly contractAddress: Address;
  public readonly evaluatorAddress: Address;
  public readonly pollIntervalMs: number;
  public readonly maxBlockRange: bigint;
  public readonly initialLookbackBlocks: bigint;
  public readonly cursorPath?: string;
  public readonly evaluationTimeoutMs: number;

  private readonly logger: ERC8183WorkerLogger;
  private readonly onSettled?: (decision: EvaluationDecision) => Promise<void> | void;
  private readonly inFlightJobIds = new Set<string>();
  private readonly pendingJobIds = new Set<string>();
  private lastScannedBlock: bigint | undefined;
  private tickInFlight = false;

  constructor(config: ERC8183WorkerConfig) {
    if (!Number.isInteger(config.chainId) || config.chainId <= 0) {
      throw new Error(`chainId must be a positive integer (got ${config.chainId})`);
    }
    const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_WORKER_POLL_INTERVAL_MS;
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new Error(`pollIntervalMs must be a positive integer (got ${pollIntervalMs})`);
    }
    const requestedRange = config.maxBlockRange ?? MAX_LOG_BLOCK_RANGE;
    if (requestedRange <= 0n) {
      throw new Error(`maxBlockRange must be greater than 0 (got ${requestedRange.toString()})`);
    }
    const maxBlockRange =
      requestedRange > MAX_LOG_BLOCK_RANGE ? MAX_LOG_BLOCK_RANGE : requestedRange;

    const initialLookbackBlocks =
      config.initialLookbackBlocks ?? DEFAULT_INITIAL_LOOKBACK_BLOCKS;
    if (initialLookbackBlocks < 0n) {
      throw new Error("initialLookbackBlocks must be non-negative");
    }

    this.evaluator = config.evaluator;
    this.prisma = config.prisma;
    this.chainId = config.chainId;
    this.contractAddress = config.evaluator.contractAddress;
    this.evaluatorAddress = config.evaluator.evaluatorAddress;
    this.pollIntervalMs = pollIntervalMs;
    this.maxBlockRange = maxBlockRange;
    this.initialLookbackBlocks = initialLookbackBlocks;
    this.cursorPath = config.cursorPath;
    this.evaluationTimeoutMs =
      config.evaluationTimeoutMs ?? DEFAULT_EVALUATION_TIMEOUT_MS;
    this.logger = config.logger ?? defaultLogger;
    this.onSettled = config.onSettled;

    if (config.fromBlock !== undefined) {
      this.lastScannedBlock = config.fromBlock > 0n ? config.fromBlock - 1n : -1n;
    } else if (this.cursorPath) {
      const persisted = loadCursorFile(
        this.cursorPath,
        this.chainId,
        this.contractAddress,
      );
      if (persisted) {
        this.lastScannedBlock = persisted.lastScannedBlock;
        for (const jobId of persisted.pendingJobIds) {
          this.pendingJobIds.add(jobId);
        }
      }
    }
  }

  getLastScannedBlock(): bigint | undefined {
    return this.lastScannedBlock;
  }

  getPendingJobIds(): string[] {
    return [...this.pendingJobIds];
  }

  /**
   * Executes one bounded polling tick:
   * 1. Retries any jobs previously marked `waiting_for_evidence`.
   * 2. Scans new `JobSubmitted` logs in chunks of at most `maxBlockRange` (<= 500) blocks.
   * 3. Evaluates eligible jobs and persists attestations & cursor state.
   */
  async runTick(): Promise<WorkerTickResult> {
    if (this.tickInFlight) {
      return {
        fromBlock: null,
        toBlock: null,
        latestBlock: this.lastScannedBlock ?? 0n,
        windowsScanned: 0,
        eventsSeen: 0,
        pendingCount: this.pendingJobIds.size,
        settled: [],
        skipped: [],
        waitingForEvidence: [],
        errors: [],
      };
    }

    this.tickInFlight = true;
    const result: WorkerTickResult = {
      fromBlock: null,
      toBlock: null,
      latestBlock: this.lastScannedBlock ?? 0n,
      windowsScanned: 0,
      eventsSeen: 0,
      pendingCount: this.pendingJobIds.size,
      settled: [],
      skipped: [],
      waitingForEvidence: [],
      errors: [],
    };

    try {
      const latestBlockObj = await this.evaluator.publicClient.getBlock({
        blockTag: "latest",
      });
      const latestBlock = latestBlockObj.number ?? 0n;
      const chainTimestamp =
        latestBlockObj.timestamp ?? BigInt(Math.floor(Date.now() / 1000));
      result.latestBlock = latestBlock;

      if (this.lastScannedBlock === undefined) {
        const startBlock =
          latestBlock > this.initialLookbackBlocks
            ? latestBlock - this.initialLookbackBlocks
            : 0n;
        this.lastScannedBlock = startBlock > 0n ? startBlock - 1n : -1n;
      }

      const processedThisTick = new Set<string>();

      // 1. Retry jobs still waiting for off-chain evidence.
      for (const pendingJobIdStr of [...this.pendingJobIds]) {
        processedThisTick.add(pendingJobIdStr);
        await this.handleJob(BigInt(pendingJobIdStr), chainTimestamp, result);
      }

      // 2. Scan new log windows in bounded chunks (<= 500 blocks per query).
      let cursor = this.lastScannedBlock;
      if (cursor < latestBlock) {
        const firstFrom = cursor + 1n;
        result.fromBlock = firstFrom;
        let windowFrom = firstFrom;

        while (windowFrom <= latestBlock) {
          const tentativeTo = windowFrom + this.maxBlockRange - 1n;
          const windowTo = tentativeTo < latestBlock ? tentativeTo : latestBlock;

          const logs = await this.evaluator.publicClient.getLogs({
            address: this.contractAddress,
            event: JOB_SUBMITTED_EVENT,
            fromBlock: windowFrom,
            toBlock: windowTo,
          });
          result.windowsScanned += 1;

          for (const log of logs) {
            const jobId = log.args.jobId;
            if (jobId === undefined) {
              continue;
            }
            result.eventsSeen += 1;
            const jobIdStr = jobId.toString();
            if (processedThisTick.has(jobIdStr)) {
              continue;
            }
            processedThisTick.add(jobIdStr);
            await this.handleJob(jobId, chainTimestamp, result);
          }

          cursor = windowTo;
          this.lastScannedBlock = cursor;
          result.toBlock = cursor;
          this.persistCursor();
          windowFrom = windowTo + 1n;
        }
      } else {
        this.persistCursor();
      }

      result.pendingCount = this.pendingJobIds.size;
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result.errors.push({ message });
      this.logger(
        formatLogFields({
          event: "rpc_error",
          error: message,
        }),
      );
      result.pendingCount = this.pendingJobIds.size;
      return result;
    } finally {
      this.tickInFlight = false;
    }
  }

  /**
   * Runs the worker continuously until `signal` is aborted, or executes a
   * single tick when `options.once` is true.
   */
  async runLoop(options: ERC8183WorkerLoopOptions = {}): Promise<WorkerTickResult> {
    const once = options.once ?? false;
    let lastResult: WorkerTickResult = {
      fromBlock: null,
      toBlock: null,
      latestBlock: this.lastScannedBlock ?? 0n,
      windowsScanned: 0,
      eventsSeen: 0,
      pendingCount: this.pendingJobIds.size,
      settled: [],
      skipped: [],
      waitingForEvidence: [],
      errors: [],
    };

    do {
      lastResult = await this.runTick();
      if (once || options.signal?.aborted) {
        break;
      }
      await sleep(this.pollIntervalMs, options.signal);
    } while (!options.signal?.aborted);

    return lastResult;
  }

  private persistCursor(): void {
    if (!this.cursorPath || this.lastScannedBlock === undefined) {
      return;
    }
    try {
      saveCursorFile(
        this.cursorPath,
        this.chainId,
        this.contractAddress,
        this.lastScannedBlock,
        this.pendingJobIds,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger(
        formatLogFields({
          event: "cursor_error",
          error: message,
        }),
      );
    }
  }

  private async handleJob(
    jobId: bigint,
    chainTimestamp: bigint,
    result: WorkerTickResult,
  ): Promise<void> {
    const jobIdStr = jobId.toString();

    if (this.inFlightJobIds.has(jobIdStr)) {
      result.skipped.push({ jobId: jobIdStr, reason: "in_flight" });
      return;
    }

    this.inFlightJobIds.add(jobIdStr);
    try {
      // 1. Skip if Prisma already has an attestation recorded for this job.
      const existingAttestations = await listErc8183Attestations(this.prisma, {
        chainId: this.chainId,
        contractAddress: this.contractAddress,
        jobId: jobIdStr,
        limit: 1,
      });
      if (existingAttestations.length > 0) {
        this.pendingJobIds.delete(jobIdStr);
        result.skipped.push({ jobId: jobIdStr, reason: "already_attested" });
        return;
      }

      // 2. Verify on-chain job state, evaluator assignment, self-eval guard, and expiry.
      const job: ERC8183Job = await this.evaluator.getJob(jobId);

      if (job.status !== JobStatus.Submitted) {
        this.pendingJobIds.delete(jobIdStr);
        const statusLabel = JOB_STATUS_NAMES[job.status] ?? String(job.status);
        result.skipped.push({
          jobId: jobIdStr,
          reason: `status_${statusLabel.toLowerCase()}`,
        });
        return;
      }

      if (!sameAddress(job.evaluator, this.evaluatorAddress)) {
        this.pendingJobIds.delete(jobIdStr);
        result.skipped.push({ jobId: jobIdStr, reason: "evaluator_mismatch" });
        return;
      }

      if (sameAddress(job.client, job.evaluator)) {
        this.pendingJobIds.delete(jobIdStr);
        result.skipped.push({ jobId: jobIdStr, reason: "self_evaluation" });
        this.logger(
          formatLogFields({
            event: "skip",
            jobId: jobIdStr,
            reason: "self_evaluation",
          }),
        );
        return;
      }

      if (chainTimestamp >= job.expiredAt) {
        this.pendingJobIds.delete(jobIdStr);
        result.skipped.push({ jobId: jobIdStr, reason: "expired" });
        this.logger(
          formatLogFields({
            event: "skip",
            jobId: jobIdStr,
            reason: "expired",
          }),
        );
        return;
      }

      // 3. Look up off-chain evidence in Prisma.
      const evidenceRow = await getErc8183Evidence(this.prisma, {
        chainId: this.chainId,
        contractAddress: this.contractAddress,
        jobId: jobIdStr,
      });

      if (!evidenceRow) {
        this.pendingJobIds.add(jobIdStr);
        result.waitingForEvidence.push(jobIdStr);
        this.logger(
          formatLogFields({
            event: "waiting_for_evidence",
            jobId: jobIdStr,
            chainId: this.chainId,
          }),
        );
        return;
      }

      const evidence: JobEvidence = {
        repositorySnapshot: evidenceRow.baseFilesJson,
        testFiles: parseTestFilesJson(evidenceRow.testFilesJson),
        fixPatch: evidenceRow.fixPatchJson,
        testCommand: evidenceRow.testCommand,
        timeoutMs: this.evaluationTimeoutMs,
      };

      // 4. Evaluate (hash check + sandbox execution) and settle on-chain.
      const decision = await this.evaluator.evaluateSubmittedJob(jobId, evidence);

      // 5. Persist signed attestation in Prisma.
      await recordErc8183Attestation(this.prisma, {
        reasonHash: decision.reasonHash,
        chainId: this.chainId,
        contractAddress: this.contractAddress,
        jobId: jobIdStr,
        deliverableHash: decision.attestation.payload.deliverableHash,
        outcome: decision.outcome,
        txHash: decision.txHash,
        exitCode: decision.attestation.payload.exitCode,
        timedOut: decision.attestation.payload.timedOut,
        durationMs: decision.attestation.payload.durationMs,
        bundleJson: JSON.stringify(decision.attestation),
      });

      this.pendingJobIds.delete(jobIdStr);
      result.settled.push(decision);

      this.logger(
        formatLogFields({
          event: "settled",
          jobId: jobIdStr,
          outcome: decision.outcome,
          txHash: decision.txHash,
          reasonHash: decision.reasonHash,
          durationMs: decision.attestation.payload.durationMs,
          exitCode: decision.attestation.payload.exitCode,
          hashMismatch: decision.hashMismatch ? true : undefined,
        }),
      );

      if (this.onSettled) {
        await this.onSettled(decision);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Keep job queued for retry on transient RPC/processing errors.
      this.pendingJobIds.add(jobIdStr);
      result.errors.push({ jobId: jobIdStr, message });
      this.logger(
        formatLogFields({
          event: "job_error",
          jobId: jobIdStr,
          error: message,
        }),
      );
    } finally {
      this.inFlightJobIds.delete(jobIdStr);
    }
  }
}

/**
 * Convenience helper to run a single polling tick on an `ERC8183Worker`.
 */
export async function runWorkerTick(
  worker: ERC8183Worker,
): Promise<WorkerTickResult> {
  return worker.runTick();
}

export type { Hex };
