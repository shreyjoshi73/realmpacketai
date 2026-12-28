import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { AuthenticationError, ValidationError } from "./errors.js";
import {
  AGENT_ROLES,
  type AgentRole,
  type AuthenticatedAgent,
  type RegisterAgentOptions,
  type RegisterAgentResult,
  type SafeAgent,
} from "./types.js";

const API_KEY_PREFIX = "rp_";
const API_KEY_ENTROPY_BYTES = 32;

const SAFE_AGENT_SELECT = {
  id: true,
  name: true,
  role: true,
  balance: true,
  spendCap: true,
  escrowedTotal: true,
  reputation: true,
  createdAt: true,
} as const;

export function toAgentRole(role: string): AgentRole {
  if ((AGENT_ROLES as readonly string[]).includes(role)) {
    return role as AgentRole;
  }
  throw new ValidationError(`Invalid agent role: ${role}`, {
    details: { field: "role" },
  });
}

export function hashApiKey(rawApiKey: string): string {
  return createHash("sha256").update(rawApiKey, "utf8").digest("hex");
}

export function generateApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(API_KEY_ENTROPY_BYTES).toString("base64url")}`;
}

export function toSafeAgent(row: {
  id: string;
  name: string;
  role: string;
  balance: number;
  spendCap: number;
  escrowedTotal: number;
  reputation: number;
  createdAt: Date;
}): SafeAgent {
  return {
    id: row.id,
    name: row.name,
    role: toAgentRole(row.role),
    balance: row.balance,
    spendCap: row.spendCap,
    escrowedTotal: row.escrowedTotal,
    reputation: row.reputation,
    createdAt: row.createdAt,
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "P2002"
  );
}

/**
 * Registers a new agent with a hashed API key. Returns the plaintext API key
 * exactly once at creation time; it is never stored or logged.
 */
export async function registerAgent(
  prisma: PrismaClient,
  name: string,
  role: AgentRole,
  options?: RegisterAgentOptions,
): Promise<RegisterAgentResult> {
  const trimmedName = typeof name === "string" ? name.trim() : "";
  if (trimmedName.length === 0) {
    throw new ValidationError("Agent name must be a non-empty string", {
      details: { field: "name" },
    });
  }

  toAgentRole(role);

  const spendCap = options?.spendCap ?? 0;
  if (!Number.isInteger(spendCap) || !Number.isSafeInteger(spendCap) || spendCap < 0) {
    throw new ValidationError("spendCap must be a non-negative integer", {
      details: { field: "spendCap" },
    });
  }

  let apiKey: string;
  if (options?.apiKey !== undefined) {
    if (typeof options.apiKey !== "string" || options.apiKey.trim().length === 0) {
      throw new ValidationError("apiKey must be a non-empty string", {
        details: { field: "apiKey" },
      });
    }
    apiKey = options.apiKey;
  } else {
    apiKey = generateApiKey();
  }

  const apiKeyHash = hashApiKey(apiKey);

  try {
    const created = await prisma.agent.create({
      data: {
        name: trimmedName,
        apiKeyHash,
        role,
        balance: 0,
        spendCap,
        escrowedTotal: 0,
        reputation: 0,
      },
      select: SAFE_AGENT_SELECT,
    });

    return {
      agent: toSafeAgent(created),
      apiKey,
    };
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new ValidationError("An agent with that name or API key already exists", {
        cause: err,
      });
    }
    throw err;
  }
}

/**
 * Authenticates an agent strictly by hashing the presented raw API key and
 * matching it against the stored unique apiKeyHash. Throws AuthenticationError
 * without touching any ledger state when the key is missing or unknown.
 */
export async function authenticate(
  prisma: PrismaClient,
  rawApiKey: string,
): Promise<AuthenticatedAgent> {
  if (typeof rawApiKey !== "string" || rawApiKey.trim().length === 0) {
    throw new AuthenticationError("Invalid or missing API key");
  }

  const apiKeyHash = hashApiKey(rawApiKey);
  const agent = await prisma.agent.findUnique({
    where: { apiKeyHash },
    select: { id: true, role: true },
  });

  if (!agent) {
    throw new AuthenticationError("Invalid or missing API key");
  }

  return {
    agentId: agent.id,
    role: toAgentRole(agent.role),
  };
}

export { SAFE_AGENT_SELECT };
