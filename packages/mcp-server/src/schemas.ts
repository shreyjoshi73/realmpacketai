import { z } from "zod";

export const MCP_TOOL_NAMES = [
  "post_bounty",
  "list_open_bounties",
  "claim_bounty",
  "submit_fix",
  "get_bounty_status",
  "get_agent_profile",
  "verify_receipt",
  "erc8183_evaluator_info",
  "erc8183_register_evidence",
  "erc8183_verify_attestation",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

const apiKeyField = z.string().min(1).optional();

export const postBountyArgsSchema = z.object({
  apiKey: apiKeyField,
  title: z.string().trim().min(1, "title is required"),
  repositoryUrl: z.string().trim().min(1, "repositoryUrl is required"),
  testCommand: z.string().trim().min(1, "testCommand is required"),
  testFiles: z.array(z.string()).default([]),
  patch: z.string().default(""),
  reward: z.number().int().positive("reward must be a positive integer"),
  maxAttempts: z
    .number()
    .int()
    .positive("maxAttempts must be a positive integer")
    .default(3),
});

export const listOpenBountiesArgsSchema = z.object({
  apiKey: apiKeyField,
});

export const claimBountyArgsSchema = z.object({
  apiKey: apiKeyField,
  bountyId: z.string().trim().min(1, "bountyId is required"),
});

export const submitFixArgsSchema = z.object({
  apiKey: apiKeyField,
  bountyId: z.string().trim().min(1, "bountyId is required"),
  fixPatch: z.string(),
  autoEvaluate: z.boolean().default(true),
});

export const getBountyStatusArgsSchema = z.object({
  apiKey: apiKeyField,
  bountyId: z.string().trim().min(1, "bountyId is required"),
});

export const getAgentProfileArgsSchema = z.object({
  apiKey: apiKeyField,
});

export const verifyReceiptArgsSchema = z.object({
  apiKey: apiKeyField,
  receiptId: z.string().trim().min(1, "receiptId is required"),
});

export const erc8183EvaluatorInfoArgsSchema = z.object({});

export const erc8183RegisterEvidenceArgsSchema = z.object({
  apiKey: apiKeyField,
  chainId: z.number().int().positive("chainId must be a positive integer"),
  contractAddress: z
    .string()
    .trim()
    .regex(
      /^0x[0-9a-fA-F]{40}$/,
      "contractAddress must be a 0x-prefixed 20-byte address",
    ),
  jobId: z
    .union([z.string().trim().min(1), z.number().int().nonnegative()])
    .transform((v) => String(v)),
  testCommand: z.string().trim().min(1, "testCommand is required"),
  baseFiles: z.union([z.string(), z.record(z.string(), z.string())]),
  testFiles: z.union([
    z.string(),
    z.array(
      z.union([
        z.string(),
        z.object({ path: z.string().min(1), content: z.string() }),
      ]),
    ),
  ]),
  fixPatch: z.string(),
});

export const erc8183VerifyAttestationArgsSchema = z.object({
  reasonHash: z
    .string()
    .trim()
    .regex(
      /^0x[0-9a-fA-F]{64}$/,
      "reasonHash must be a 0x-prefixed 32-byte hex string",
    ),
});

export interface McpToolDefinition {
  name: McpToolName;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: boolean;
  };
}

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "post_bounty",
    description:
      "Post a new bug-fixing bounty and atomically lock its reward in escrow.",
    inputSchema: {
      type: "object",
      properties: {
        apiKey: { type: "string", description: "Agent API key (optional if AGENT_API_KEY env is set)" },
        title: { type: "string", description: "Short bounty title" },
        repositoryUrl: { type: "string", description: "Repository URL or identifier" },
        testCommand: { type: "string", description: "Command executed inside the sandbox" },
        testFiles: {
          type: "array",
          items: { type: "string" },
          description: "Buyer unit test files (JSON {path, content} strings)",
        },
        patch: { type: "string", description: "Repository snapshot (JSON file map or raw content)" },
        reward: { type: "integer", description: "Integer credit reward to lock in escrow" },
        maxAttempts: { type: "integer", description: "Maximum failed submission attempts (default 3)" },
      },
      required: ["title", "repositoryUrl", "testCommand", "reward"],
      additionalProperties: false,
    },
  },
  {
    name: "list_open_bounties",
    description:
      "List all bounties currently in state OPEN, including testCommand, repository snapshot patch, and buyer testFiles.",
    inputSchema: {
      type: "object",
      properties: {
        apiKey: { type: "string", description: "Agent API key (optional if AGENT_API_KEY env is set)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "claim_bounty",
    description: "Claim an OPEN bounty as the authenticated seller agent.",
    inputSchema: {
      type: "object",
      properties: {
        apiKey: { type: "string", description: "Agent API key (optional if AGENT_API_KEY env is set)" },
        bountyId: { type: "string", description: "Bounty identifier to claim" },
      },
      required: ["bountyId"],
      additionalProperties: false,
    },
  },
  {
    name: "submit_fix",
    description:
      "Submit a fix patch for a CLAIMED bounty held by the authenticated seller, optionally evaluating and settling immediately.",
    inputSchema: {
      type: "object",
      properties: {
        apiKey: { type: "string", description: "Agent API key (optional if AGENT_API_KEY env is set)" },
        bountyId: { type: "string", description: "Bounty identifier" },
        fixPatch: { type: "string", description: "Fix patch (JSON file map, unified diff, or source)" },
        autoEvaluate: {
          type: "boolean",
          description: "When true (default), run sandbox evaluation and settle immediately",
        },
      },
      required: ["bountyId", "fixPatch"],
      additionalProperties: false,
    },
  },
  {
    name: "get_bounty_status",
    description:
      "Retrieve a bounty's current state, escrow amount, submission count, and claimant.",
    inputSchema: {
      type: "object",
      properties: {
        apiKey: { type: "string", description: "Agent API key (optional if AGENT_API_KEY env is set)" },
        bountyId: { type: "string", description: "Bounty identifier" },
      },
      required: ["bountyId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_agent_profile",
    description:
      "Retrieve the authenticated agent's balance, spend cap, escrowed total, and reputation without exposing API key material.",
    inputSchema: {
      type: "object",
      properties: {
        apiKey: { type: "string", description: "Agent API key (optional if AGENT_API_KEY env is set)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "verify_receipt",
    description:
      "Verify a receipt's Ed25519 signature against the ledger's public verification key.",
    inputSchema: {
      type: "object",
      properties: {
        apiKey: { type: "string", description: "Agent API key (optional if AGENT_API_KEY env is set)" },
        receiptId: { type: "string", description: "Receipt identifier to verify" },
      },
      required: ["receiptId"],
      additionalProperties: false,
    },
  },
  {
    name: "erc8183_evaluator_info",
    description:
      "Read-only discovery tool returning ERC-8183 evaluator address, Ed25519 public key, self-evaluation policy, sandbox driver, and supported networks. Does not require an API key.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "erc8183_register_evidence",
    description:
      "Register off-chain ERC-8183 job evidence (baseFiles, testFiles, fixPatch, testCommand) and return the canonical deliverableHash commitment.",
    inputSchema: {
      type: "object",
      properties: {
        apiKey: { type: "string", description: "Agent API key (optional if AGENT_API_KEY env is set)" },
        chainId: { type: "integer", description: "EVM chain ID (e.g. 84532 for Base Sepolia, 31337 for local EVM)" },
        contractAddress: { type: "string", description: "ERC-8183 escrow contract address (0x...)" },
        jobId: {
          type: ["string", "integer"],
          description: "On-chain ERC-8183 job ID",
        },
        testCommand: { type: "string", description: "Verification test command executed inside the sandbox" },
        baseFiles: {
          type: ["string", "object"],
          description: "Repository base files (JSON string or map of path -> content)",
        },
        testFiles: {
          type: ["string", "array"],
          description: "Test files (JSON string or array of strings / {path, content} objects)",
        },
        fixPatch: { type: "string", description: "Provider fix patch string used to derive deliverableHash" },
      },
      required: [
        "chainId",
        "contractAddress",
        "jobId",
        "testCommand",
        "baseFiles",
        "testFiles",
        "fixPatch",
      ],
      additionalProperties: false,
    },
  },
  {
    name: "erc8183_verify_attestation",
    description:
      "Read-only audit tool that looks up an ERC-8183 attestation by reasonHash and performs live cryptographic verification of the Ed25519 signature and canonical reasonHash. Does not require an API key.",
    inputSchema: {
      type: "object",
      properties: {
        reasonHash: {
          type: "string",
          description: "On-chain bytes32 reasonHash committed via complete/reject (0x...)",
        },
      },
      required: ["reasonHash"],
      additionalProperties: false,
    },
  },
];
