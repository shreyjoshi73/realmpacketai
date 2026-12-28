import { createLlmClientFromEnv } from "./llm.js";
import { McpWorkerClient } from "./mcp-client.js";
import { loadSpecialistsFromEnv } from "./router.js";
import { DEFAULT_POLL_MS, runWorkerLoop } from "./worker.js";

function parsePollMs(raw: string | undefined): number {
  if (!raw || raw.trim().length === 0) {
    return DEFAULT_POLL_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`WORKER_POLL_MS must be a positive integer (got "${raw}")`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const once = process.argv.includes("--once");
  const pollMs = parsePollMs(process.env.WORKER_POLL_MS);
  const specialists = loadSpecialistsFromEnv(process.env);

  if (specialists.length === 0) {
    throw new Error(
      "No specialist seller bots configured. Set SELLER_NODE_API_KEY and/or SELLER_PYTHON_API_KEY.",
    );
  }

  const llm = createLlmClientFromEnv(process.env);
  const mcp = new McpWorkerClient({
    env: process.env,
  });

  const controller = new AbortController();
  const handleSignal = (): void => {
    controller.abort();
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  await mcp.connect();
  try {
    await runWorkerLoop(
      { mcp, specialists, llm },
      { pollMs, once, signal: controller.signal },
    );
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    await mcp.close().catch(() => undefined);
  }
}

void main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[seller-worker] ERROR: ${message}\n`);
  process.exit(1);
});
