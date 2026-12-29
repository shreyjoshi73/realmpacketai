import { verifyReceiptSignature } from "@realm/domain";
import {
  canonicalizeJson,
  hashUtf8,
  verifyAttestationBundle,
  type AttestationBundle,
} from "@realm/erc8183-evaluator";
import { z } from "zod";
import {
  getPublicDeploymentInfo,
  getPublicEvaluatorInfo,
  isPublicVerifierMode,
  listPublicAttestations,
  verifyPublicAttestationByReasonHash,
} from "@/lib/public-verifier";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SERVER_NAME = "realmpacketai-erc8183-verifier";
const SERVER_TITLE = "RealmPacketAI ERC-8183 Verifier";
const SERVER_VERSION = "0.1.0";
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

const PUBLIC_VERIFIER_URL = "https://realmpacketai.vercel.app/erc8183";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
};

const JSON_HEADERS: Record<string, string> = {
  ...CORS_HEADERS,
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const MCP_TOOLS = [
  {
    name: "get_evaluator_identity",
    title: "Get Evaluator Identity",
    description:
      "Return RealmPacketAI's Base Sepolia ERC-8183 Evaluator EVM address, Ed25519 public verification PEM, deployed ERC8183Escrow/MockUSDC addresses, and enforced security invariants.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "list_base_sepolia_attestations",
    title: "List Base Sepolia Attestations",
    description:
      "List settled Base Sepolia (chainId 84532) ERC-8183 attestations with jobId, outcome, deliverableHash, reasonHash, txHash, durationMs, and BaseScan URLs.",
    inputSchema: {
      type: "object",
      properties: {
        outcome: {
          type: "string",
          enum: ["COMPLETE", "REJECT"],
          description: "Optional filter by settlement outcome.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "verify_reason_hash",
    title: "Verify Reason Hash",
    description:
      "Look up a Base Sepolia ERC-8183 signed attestation bundle by reasonHash and perform live Ed25519 signature verification plus canonical reasonHash recomputation.",
    inputSchema: {
      type: "object",
      properties: {
        reasonHash: {
          type: "string",
          description:
            "On-chain bytes32 reasonHash (0x-prefixed 64-character hex string).",
        },
      },
      required: ["reasonHash"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "verify_signed_bundle",
    title: "Verify Signed Bundle",
    description:
      "Cryptographically verify any raw SignedAttestationBundle JSON (Ed25519 signature, canonical encoding, and keccak256 reasonHash) live without trusting stored state.",
    inputSchema: {
      type: "object",
      properties: {
        bundle: {
          type: "object",
          description: "Raw SignedAttestationBundle object to verify.",
          properties: {
            payload: { type: "object" },
            canonicalPayload: { type: "string" },
            signature: { type: "string" },
            publicKeyPem: { type: "string" },
            canonicalBundle: { type: "string" },
            reasonHash: { type: "string" },
          },
          required: [
            "payload",
            "canonicalPayload",
            "signature",
            "publicKeyPem",
            "canonicalBundle",
            "reasonHash",
          ],
        },
        publicKeyPem: {
          type: "string",
          description:
            "Optional Ed25519 SPKI public key PEM to verify against. Defaults to RealmPacketAI's Base Sepolia evaluator public key.",
        },
      },
      required: ["bundle"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
] as const;

const ListAttestationsArgsSchema = z
  .object({
    outcome: z.enum(["COMPLETE", "REJECT"]).optional(),
  })
  .strict();

const VerifyReasonHashArgsSchema = z
  .object({
    reasonHash: z.string().trim().min(1, "reasonHash is required"),
  })
  .strict();

const AttestationPayloadSchema = z.object({
  chainId: z.number().int(),
  contractAddress: z.string().min(1),
  deliverableHash: z.string().min(1),
  durationMs: z.number(),
  evaluatedAt: z.string().min(1),
  exitCode: z.number().int(),
  jobId: z.string().min(1),
  outcome: z.enum(["COMPLETE", "REJECT"]),
  stderrHash: z.string().min(1),
  stdoutHash: z.string().min(1),
  timedOut: z.boolean(),
});

const SignedAttestationBundleSchema = z.object({
  payload: AttestationPayloadSchema,
  canonicalPayload: z.string(),
  signature: z.string(),
  publicKeyPem: z.string(),
  canonicalBundle: z.string(),
  reasonHash: z.string(),
});

const VerifySignedBundleArgsSchema = z
  .object({
    bundle: SignedAttestationBundleSchema,
    publicKeyPem: z.string().trim().min(1).optional(),
  })
  .strict();

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...JSON_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

function jsonRpcResult(
  id: string | number | null,
  result: unknown,
): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result }, 200);
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
  data?: unknown,
): Response {
  return jsonResponse(
    {
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      },
    },
    status,
  );
}

function toolTextResult(data: unknown, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function negotiateProtocolVersion(requested: unknown): string {
  if (
    typeof requested === "string" &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

function handleGetEvaluatorIdentity() {
  const evaluator = getPublicEvaluatorInfo();
  const { chainId, networkName, explorerBaseUrl, exportedAt, deployment } =
    getPublicDeploymentInfo();

  return toolTextResult({
    evaluatorAddress: evaluator.evaluatorAddress,
    ed25519PublicKeyPem: evaluator.ed25519PublicKeyPem,
    allowSelfEvaluation: evaluator.allowSelfEvaluation,
    sandboxDriver: evaluator.sandboxDriver,
    network: {
      chainId,
      name: networkName,
      explorerBaseUrl,
      snapshotExportedAt: exportedAt,
    },
    contracts: {
      escrowAddress: deployment.escrowAddress,
      mockUsdcAddress: deployment.mockUsdcAddress,
      deployerAddress: deployment.deployerAddress,
      escrowTxHash: deployment.escrowTxHash,
      mockUsdcTxHash: deployment.mockUsdcTxHash,
      deployedAt: deployment.deployedAt,
      explorerUrls: {
        evaluator: `${explorerBaseUrl}/address/${deployment.evaluatorAddress}`,
        escrow: `${explorerBaseUrl}/address/${deployment.escrowAddress}`,
        mockUsdc: `${explorerBaseUrl}/address/${deployment.mockUsdcAddress}`,
        escrowDeployTx: `${explorerBaseUrl}/tx/${deployment.escrowTxHash}`,
        mockUsdcDeployTx: `${explorerBaseUrl}/tx/${deployment.mockUsdcTxHash}`,
      },
    },
    supportedNetworks: evaluator.supportedNetworks,
    securityInvariants: [
      "Independent evaluator enforced: evaluator !== client (allowSelfEvaluation: false)",
      "Pre-sandbox canonical keccak256 deliverable check before booting any VM (mismatch rejects at 0 ms, exitCode -1)",
      "On-chain non-zero deliverable enforcement: ERC8183Escrow.submit() reverts on bytes32(0)",
      "Network-isolated E2B Firecracker microVMs (allowInternetAccess: false, 30s timeout cap, destroyed in finally)",
      "Ed25519-signed canonical attestation bundle anchored on-chain via reasonHash = keccak256(canonicalBundle)",
    ],
    verifierUrl: PUBLIC_VERIFIER_URL,
  });
}

function handleListBaseSepoliaAttestations(args: unknown) {
  const parsed = ListAttestationsArgsSchema.safeParse(args ?? {});
  if (!parsed.success) {
    return toolTextResult(
      {
        error: "INVALID_ARGUMENTS",
        issues: parsed.error.issues,
      },
      true,
    );
  }

  const { chainId, networkName, explorerBaseUrl, deployment } =
    getPublicDeploymentInfo();
  const rows = listPublicAttestations({ chainId })
    .filter((row) =>
      parsed.data.outcome ? row.outcome === parsed.data.outcome : true,
    )
    .sort((a, b) => Number(a.jobId) - Number(b.jobId));

  return toolTextResult({
    chainId,
    networkName,
    contractAddress: deployment.escrowAddress,
    outcomeFilter: parsed.data.outcome ?? null,
    count: rows.length,
    attestations: rows.map((row) => ({
      jobId: row.jobId,
      outcome: row.outcome,
      deliverableHash: row.deliverableHash,
      reasonHash: row.reasonHash,
      txHash: row.txHash,
      exitCode: row.exitCode,
      timedOut: row.timedOut,
      durationMs: row.durationMs,
      createdAt: row.createdAt,
      explorerTxUrl: `${explorerBaseUrl}/tx/${row.txHash}`,
      explorerContractUrl: `${explorerBaseUrl}/address/${row.contractAddress}`,
      verifierUrl: PUBLIC_VERIFIER_URL,
    })),
  });
}

function handleVerifyReasonHash(args: unknown) {
  const parsed = VerifyReasonHashArgsSchema.safeParse(args);
  if (!parsed.success) {
    return toolTextResult(
      {
        error: "INVALID_ARGUMENTS",
        issues: parsed.error.issues,
      },
      true,
    );
  }

  const result = verifyPublicAttestationByReasonHash(parsed.data.reasonHash);
  if (!result) {
    return toolTextResult(
      {
        found: false,
        error: "ATTESTATION_NOT_FOUND",
        message: `No Base Sepolia attestation found for reasonHash: ${parsed.data.reasonHash}`,
      },
      true,
    );
  }

  const { explorerBaseUrl } = getPublicDeploymentInfo();
  const recomputedReasonHash = result.bundle
    ? hashUtf8(result.bundle.canonicalBundle)
    : null;

  return toolTextResult({
    found: true,
    attestation: {
      id: result.attestation.id,
      jobId: result.attestation.jobId,
      chainId: result.attestation.chainId,
      contractAddress: result.attestation.contractAddress,
      deliverableHash: result.attestation.deliverableHash,
      reasonHash: result.attestation.reasonHash,
      outcome: result.attestation.outcome,
      txHash: result.attestation.txHash,
      exitCode: result.attestation.exitCode,
      timedOut: result.attestation.timedOut,
      durationMs: result.attestation.durationMs,
      createdAt: result.attestation.createdAt,
      explorerTxUrl: `${explorerBaseUrl}/tx/${result.attestation.txHash}`,
    },
    payload: result.bundle?.payload ?? null,
    bundle: result.bundle,
    verification: {
      ...result.verification,
      recomputedReasonHash,
    },
  });
}

function handleVerifySignedBundle(args: unknown) {
  const parsed = VerifySignedBundleArgsSchema.safeParse(args);
  if (!parsed.success) {
    return toolTextResult(
      {
        error: "INVALID_ARGUMENTS",
        issues: parsed.error.issues,
      },
      true,
    );
  }

  const bundle = parsed.data.bundle as unknown as AttestationBundle;
  const defaultKeyPem = getPublicEvaluatorInfo().ed25519PublicKeyPem ?? "";
  const usedDefaultPublicKey = parsed.data.publicKeyPem === undefined;
  const expectedKeyPem = parsed.data.publicKeyPem ?? defaultKeyPem;

  if (
    expectedKeyPem.includes("PRIVATE KEY") ||
    bundle.publicKeyPem.includes("PRIVATE KEY")
  ) {
    return toolTextResult(
      {
        error: "INVALID_PUBLIC_KEY",
        message: "Provide only Ed25519 SPKI public keys, never private keys.",
      },
      true,
    );
  }

  let canonicalPayloadMatches = false;
  let canonicalBundleMatches = false;
  let signatureValid = false;
  let recomputedReasonHash: string | null = null;
  let reasonHashMatches = false;
  let bundleVerified = false;
  let keyError: string | undefined;

  try {
    canonicalPayloadMatches =
      bundle.canonicalPayload === canonicalizeJson(bundle.payload);
    canonicalBundleMatches =
      bundle.canonicalBundle ===
      canonicalizeJson({
        payload: bundle.payload,
        publicKeyPem: bundle.publicKeyPem,
        signature: bundle.signature,
      });
    recomputedReasonHash = hashUtf8(bundle.canonicalBundle);
    reasonHashMatches =
      recomputedReasonHash.toLowerCase() === bundle.reasonHash.toLowerCase();
  } catch (err) {
    keyError = err instanceof Error ? err.message : "Invalid bundle structure";
  }

  try {
    signatureValid = verifyReceiptSignature(
      bundle.canonicalPayload,
      bundle.signature,
      expectedKeyPem,
    );
    bundleVerified = verifyAttestationBundle(bundle, expectedKeyPem);
  } catch (err) {
    signatureValid = false;
    bundleVerified = false;
    keyError =
      err instanceof Error ? err.message : "Failed to parse Ed25519 public key";
  }

  const matchesExpectedKey =
    bundle.publicKeyPem.trim() === expectedKeyPem.trim();
  const matchesRealmPacketBaseSepoliaKey =
    defaultKeyPem.length > 0 &&
    bundle.publicKeyPem.trim() === defaultKeyPem.trim();

  return toolTextResult({
    verified: bundleVerified,
    usedDefaultPublicKey,
    reasonHash: bundle.reasonHash,
    payload: bundle.payload,
    verification: {
      verified: bundleVerified,
      signatureValid,
      canonicalPayloadMatches,
      canonicalBundleMatches,
      reasonHashMatches,
      recomputedReasonHash,
      matchesExpectedKey,
      matchesRealmPacketBaseSepoliaKey,
      ...(keyError ? { error: keyError } : {}),
    },
  });
}

function dispatchToolCall(name: string, args: unknown) {
  switch (name) {
    case "get_evaluator_identity":
      return { ok: true as const, result: handleGetEvaluatorIdentity() };
    case "list_base_sepolia_attestations":
      return { ok: true as const, result: handleListBaseSepoliaAttestations(args) };
    case "verify_reason_hash":
      return { ok: true as const, result: handleVerifyReasonHash(args) };
    case "verify_signed_bundle":
      return { ok: true as const, result: handleVerifySignedBundle(args) };
    default:
      return { ok: false as const, message: `Unknown tool: ${name}` };
  }
}

export async function OPTIONS(): Promise<Response> {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(): Promise<Response> {
  const { chainId, networkName, deployment } = getPublicDeploymentInfo();

  return jsonResponse({
    name: SERVER_NAME,
    title: SERVER_TITLE,
    version: SERVER_VERSION,
    protocolVersion: DEFAULT_PROTOCOL_VERSION,
    supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
    transport: "streamable-http",
    endpoint: "/api/mcp",
    readOnly: true,
    mode: isPublicVerifierMode() ? "public-verifier" : "local-snapshot-verifier",
    network: {
      chainId,
      name: networkName,
      escrowAddress: deployment.escrowAddress,
      evaluatorAddress: deployment.evaluatorAddress,
    },
    tools: MCP_TOOLS.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
    })),
  });
}

export async function POST(request: Request): Promise<Response> {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonRpcError(null, -32700, "Parse error: invalid JSON body", 400);
  }

  if (!isPlainObject(rawBody)) {
    return jsonRpcError(
      null,
      -32600,
      "Invalid Request: expected a single JSON-RPC 2.0 message object",
      400,
    );
  }

  const msg = rawBody as Partial<JsonRpcRequest>;
  const hasId = "id" in msg && msg.id !== undefined;
  const id: string | number | null =
    typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null;

  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return jsonRpcError(
      id,
      -32600,
      'Invalid Request: requires jsonrpc "2.0" and string method',
      400,
    );
  }

  const method = msg.method;
  const params = isPlainObject(msg.params) ? msg.params : undefined;

  // MCP notifications (e.g. notifications/initialized) return 202 Accepted.
  if (!hasId || method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  try {
    switch (method) {
      case "initialize": {
        const protocolVersion = negotiateProtocolVersion(
          params?.protocolVersion,
        );
        return jsonRpcResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: SERVER_NAME,
            title: SERVER_TITLE,
            version: SERVER_VERSION,
          },
          instructions:
            "Read-only verifier for RealmPacketAI Base Sepolia ERC-8183 attestations. Use get_evaluator_identity, list_base_sepolia_attestations, verify_reason_hash, and verify_signed_bundle to independently verify Ed25519 signatures and canonical keccak256 reasonHash proofs.",
        });
      }

      case "ping": {
        return jsonRpcResult(id, {});
      }

      case "tools/list": {
        return jsonRpcResult(id, { tools: MCP_TOOLS });
      }

      case "tools/call": {
        const toolName = params?.name;
        if (typeof toolName !== "string" || toolName.trim().length === 0) {
          return jsonRpcError(
            id,
            -32602,
            "Invalid params: tools/call requires a non-empty string 'name'",
          );
        }
        const dispatch = dispatchToolCall(toolName, params?.arguments);
        if (!dispatch.ok) {
          return jsonRpcError(id, -32602, dispatch.message);
        }
        return jsonRpcResult(id, dispatch.result);
      }

      default: {
        return jsonRpcError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Internal MCP server error";
    return jsonRpcError(id, -32603, message, 500);
  }
}
