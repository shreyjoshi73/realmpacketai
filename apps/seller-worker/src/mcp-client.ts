import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolves the built packages/mcp-server/dist/main.js path relative to this
 * package (works identically from both dist/ and dist-test/src/).
 */
export function resolveDefaultMcpEntrypoint(): string {
  // From apps/seller-worker/dist -> ../../../packages/mcp-server/dist/main.js
  // From apps/seller-worker/dist-test/src -> ../../../../packages/mcp-server/dist/main.js
  const isDistTest = __dirname.includes(`${path.sep}dist-test${path.sep}`);
  const repoRoot = isDistTest
    ? path.resolve(__dirname, "..", "..", "..", "..")
    : path.resolve(__dirname, "..", "..", "..");
  return path.join(repoRoot, "packages", "mcp-server", "dist", "main.js");
}

export class McpToolError extends Error {
  readonly tool: string;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    tool: string,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(`MCP tool ${tool} failed [${code}]: ${message}`);
    this.name = "McpToolError";
    this.tool = tool;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export interface OpenBounty {
  id: string;
  buyerId: string;
  title: string;
  repositoryUrl: string;
  testCommand: string;
  patch: string;
  testFiles: string[];
  reward: number;
  maxAttempts: number;
  state: string;
  createdAt: string;
}

export interface ClaimBountyResponse {
  bountyId: string;
  state: string;
  claimantId: string;
}

export interface EvaluationPayload {
  exitCode: number;
  output: string;
  durationMs: number;
  timedOut: boolean;
  reason?: string;
}

export interface ReceiptPayloadView {
  id: string;
  kind: string;
  amount: number;
  sequence: number;
  buyerId: string;
  sellerId: string | null;
  payload: string;
  signature: string;
}

export interface SubmitFixResponse {
  submissionId: string;
  attempt: number;
  state: string;
  evaluation?: EvaluationPayload;
  receipt?: ReceiptPayloadView;
}

export interface BountyStatusResponse {
  id: string;
  buyerId: string;
  title: string;
  state: string;
  reward: number;
  escrowAmount: number;
  escrowStatus: string | null;
  submissionCount: number;
  maxAttempts: number;
  claimantId: string | null;
  createdAt: string;
}

export interface AgentProfileResponse {
  id: string;
  name: string;
  role: string;
  balance: number;
  spendCap: number;
  escrowedTotal: number;
  reputation: number;
  createdAt: string;
}

export interface VerifyReceiptResponse {
  valid: boolean;
  receiptId: string;
  kind: string;
  sequence: number;
  amount: number;
  buyerId: string;
  sellerId: string | null;
  publicKeyPem?: string;
}

export interface McpWorkerClientOptions {
  mcpEntrypoint?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  clientName?: string;
  clientVersion?: string;
}

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Official @modelcontextprotocol/sdk stdio client wrapper exposing ONLY the
 * authenticated seller MCP tools. Zero direct Prisma or sandbox access.
 */
export class McpWorkerClient {
  private readonly client: Client;
  private readonly transport: StdioClientTransport;
  private connected = false;

  constructor(options: McpWorkerClientOptions = {}) {
    const entrypoint = options.mcpEntrypoint ?? resolveDefaultMcpEntrypoint();
    const env = toStringEnv(options.env ?? process.env);

    this.transport = new StdioClientTransport({
      command: process.execPath,
      args: [entrypoint],
      env,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      stderr: "pipe",
    });

    this.client = new Client({
      name: options.clientName ?? "realm-seller-worker",
      version: options.clientVersion ?? "0.1.0",
    });
  }

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }
    await this.client.connect(this.transport);
    this.connected = true;
  }

  async close(): Promise<void> {
    if (!this.connected) {
      return;
    }
    this.connected = false;
    await this.client.close();
  }

  private async callTool<T>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    const result = await this.client.callTool({
      name,
      arguments: args,
    });

    const content = result.content as Array<{ type: string; text?: string }>;
    const text = content?.[0]?.text ?? "{}";
    const parsed = JSON.parse(text) as T & {
      error?: {
        code?: string;
        message?: string;
        details?: Record<string, unknown>;
      };
    };

    if (result.isError) {
      throw new McpToolError(
        name,
        parsed.error?.code ?? "ERROR",
        parsed.error?.message ?? "Unknown MCP tool error",
        parsed.error?.details,
      );
    }

    return parsed;
  }

  async listOpenBounties(apiKey: string): Promise<OpenBounty[]> {
    const res = await this.callTool<{ bounties: OpenBounty[] }>(
      "list_open_bounties",
      { apiKey },
    );
    return res.bounties;
  }

  async claimBounty(
    apiKey: string,
    bountyId: string,
  ): Promise<ClaimBountyResponse> {
    return this.callTool<ClaimBountyResponse>("claim_bounty", {
      apiKey,
      bountyId,
    });
  }

  async submitFix(
    apiKey: string,
    bountyId: string,
    fixPatch: string,
    autoEvaluate = true,
  ): Promise<SubmitFixResponse> {
    return this.callTool<SubmitFixResponse>("submit_fix", {
      apiKey,
      bountyId,
      fixPatch,
      autoEvaluate,
    });
  }

  async getBountyStatus(
    apiKey: string,
    bountyId: string,
  ): Promise<BountyStatusResponse> {
    return this.callTool<BountyStatusResponse>("get_bounty_status", {
      apiKey,
      bountyId,
    });
  }

  async getAgentProfile(apiKey: string): Promise<AgentProfileResponse> {
    return this.callTool<AgentProfileResponse>("get_agent_profile", {
      apiKey,
    });
  }

  async verifyReceipt(
    apiKey: string,
    receiptId: string,
  ): Promise<VerifyReceiptResponse> {
    return this.callTool<VerifyReceiptResponse>("verify_receipt", {
      apiKey,
      receiptId,
    });
  }
}
