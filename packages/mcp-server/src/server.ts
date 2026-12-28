import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  AuthenticationError,
  ValidationError,
  authenticate,
  claimBounty,
  evaluateAndSettle,
  getAgentProfile,
  getBountyStatus,
  getPublicVerificationKeyPem,
  isDomainError,
  listOpenBounties,
  postBounty,
  submitFix,
  verifyReceipt,
  type PrismaClient,
  type SandboxEvaluatorLike,
} from "@realm/domain";
import { ZodError, type z } from "zod";
import {
  MCP_TOOL_DEFINITIONS,
  claimBountyArgsSchema,
  getAgentProfileArgsSchema,
  getBountyStatusArgsSchema,
  listOpenBountiesArgsSchema,
  postBountyArgsSchema,
  submitFixArgsSchema,
  verifyReceiptArgsSchema,
} from "./schemas.js";

export interface McpServerDeps {
  prisma: PrismaClient;
  evaluator: SandboxEvaluatorLike;
  defaultApiKey?: string;
}

export interface StructuredErrorPayload {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

function jsonContent(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function toErrorPayload(err: unknown): StructuredErrorPayload {
  if (isDomainError(err)) {
    return {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    };
  }
  if (err instanceof ZodError) {
    return {
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid tool input",
        details: {
          issues: err.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
      },
    };
  }
  const message = err instanceof Error ? err.message : "Internal server error";
  return {
    error: {
      code: "INTERNAL_ERROR",
      message,
    },
  };
}

function parseStrict<T extends z.ZodTypeAny>(
  schema: T,
  rawArgs: unknown,
): z.infer<T> {
  const result = schema.safeParse(rawArgs ?? {});
  if (!result.success) {
    throw result.error;
  }
  return result.data;
}

function extractApiKey(rawArgs: unknown, defaultApiKey?: string): string {
  if (
    typeof rawArgs === "object" &&
    rawArgs !== null &&
    "apiKey" in rawArgs &&
    typeof (rawArgs as { apiKey?: unknown }).apiKey === "string"
  ) {
    return (rawArgs as { apiKey: string }).apiKey;
  }
  const fallback = defaultApiKey ?? process.env.AGENT_API_KEY;
  if (typeof fallback === "string" && fallback.trim().length > 0) {
    return fallback;
  }
  throw new AuthenticationError("Invalid or missing API key");
}

function parseSnapshotEnvelope(raw: string): {
  patch: string;
  testFiles: string[];
} {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "patch" in parsed &&
      typeof (parsed as { patch?: unknown }).patch === "string" &&
      "testFiles" in parsed &&
      Array.isArray((parsed as { testFiles?: unknown }).testFiles) &&
      (parsed as { testFiles: unknown[] }).testFiles.every(
        (item) => typeof item === "string",
      )
    ) {
      return {
        patch: (parsed as { patch: string }).patch,
        testFiles: (parsed as { testFiles: string[] }).testFiles,
      };
    }
  } catch {
    // Fall through to treat raw snapshot text directly.
  }
  return { patch: raw, testFiles: [] };
}

function tryGetPublicKeyPem(): string | undefined {
  try {
    return getPublicVerificationKeyPem();
  } catch {
    return undefined;
  }
}

async function handleToolCall(
  deps: McpServerDeps,
  name: string,
  rawArgs: unknown,
) {
  // Reject unknown tool names immediately.
  if (!MCP_TOOL_DEFINITIONS.some((def) => def.name === name)) {
    throw new ValidationError(`Unknown MCP tool: ${name}`, {
      details: { tool: name },
    });
  }

  // Every tool other than discovery requires valid agent authentication FIRST.
  const apiKey = extractApiKey(rawArgs, deps.defaultApiKey);
  const actor = await authenticate(deps.prisma, apiKey);

  switch (name) {
    case "post_bounty": {
      const args = parseStrict(postBountyArgsSchema, rawArgs);
      const bounty = await postBounty(deps.prisma, {
        buyerId: actor.agentId,
        title: args.title,
        repositoryUrl: args.repositoryUrl,
        testCommand: args.testCommand,
        testFiles: args.testFiles,
        patch: args.patch,
        reward: args.reward,
        maxAttempts: args.maxAttempts,
      });
      return {
        bountyId: bounty.id,
        state: bounty.state,
        reward: bounty.reward,
        title: bounty.title,
        maxAttempts: bounty.maxAttempts,
      };
    }

    case "list_open_bounties": {
      parseStrict(listOpenBountiesArgsSchema, rawArgs);
      const bounties = await listOpenBounties(deps.prisma);
      return {
        bounties: bounties.map((b) => {
          const snapshot = parseSnapshotEnvelope(b.repositorySnapshot);
          return {
            id: b.id,
            buyerId: b.buyerId,
            title: b.title,
            repositoryUrl: b.repositoryUrl,
            testCommand: b.testCommand,
            patch: snapshot.patch,
            testFiles: snapshot.testFiles,
            reward: b.reward,
            maxAttempts: b.maxAttempts,
            state: b.state,
            createdAt: b.createdAt,
          };
        }),
      };
    }

    case "claim_bounty": {
      const args = parseStrict(claimBountyArgsSchema, rawArgs);
      const bounty = await claimBounty(deps.prisma, args.bountyId, actor.agentId);
      return {
        bountyId: bounty.id,
        state: bounty.state,
        claimantId: actor.agentId,
      };
    }

    case "submit_fix": {
      const args = parseStrict(submitFixArgsSchema, rawArgs);
      const submission = await submitFix(
        deps.prisma,
        args.bountyId,
        actor.agentId,
        args.fixPatch,
      );

      if (!args.autoEvaluate) {
        return {
          submissionId: submission.id,
          attempt: submission.attempt,
          state: "VERIFYING",
        };
      }

      const settled = await evaluateAndSettle(
        deps.prisma,
        args.bountyId,
        deps.evaluator,
      );
      return {
        submissionId: settled.submission.id,
        attempt: settled.submission.attempt,
        state: settled.state,
        evaluation: settled.evaluation,
        receipt: settled.receipt
          ? {
              id: settled.receipt.id,
              kind: settled.receipt.kind,
              amount: settled.receipt.amount,
              sequence: settled.receipt.sequence,
              buyerId: settled.receipt.buyerId,
              sellerId: settled.receipt.sellerId,
              payload: settled.receipt.payload,
              signature: settled.receipt.signature,
            }
          : undefined,
      };
    }

    case "get_bounty_status": {
      const args = parseStrict(getBountyStatusArgsSchema, rawArgs);
      return getBountyStatus(deps.prisma, args.bountyId);
    }

    case "get_agent_profile": {
      parseStrict(getAgentProfileArgsSchema, rawArgs);
      return getAgentProfile(deps.prisma, actor.agentId);
    }

    case "verify_receipt": {
      const args = parseStrict(verifyReceiptArgsSchema, rawArgs);
      const verification = await verifyReceipt(deps.prisma, args.receiptId);
      const publicKeyPem = tryGetPublicKeyPem();
      return {
        ...verification,
        ...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
      };
    }

    default:
      throw new ValidationError(`Unknown MCP tool: ${name}`);
  }
}

/**
 * Creates an authenticated MCP Server built on @modelcontextprotocol/sdk.
 * All handlers validate input with zod and delegate strictly to @realm/domain
 * services with zero direct Prisma mutations.
 */
export function createMcpServer(deps: McpServerDeps): Server {
  const server = new Server(
    {
      name: "realmpacketai-mcp",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MCP_TOOL_DEFINITIONS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await handleToolCall(
        deps,
        request.params.name,
        request.params.arguments,
      );
      return jsonContent(result, false);
    } catch (err) {
      return jsonContent(toErrorPayload(err), true);
    }
  });

  return server;
}
