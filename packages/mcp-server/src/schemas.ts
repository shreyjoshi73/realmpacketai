import { z } from "zod";

export const MCP_TOOL_NAMES = [
  "post_bounty",
  "list_open_bounties",
  "claim_bounty",
  "submit_fix",
  "get_bounty_status",
  "get_agent_profile",
  "verify_receipt",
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
];
