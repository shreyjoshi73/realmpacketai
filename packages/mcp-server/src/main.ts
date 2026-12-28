import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PrismaClient } from "@realm/domain";
import { createEvaluator } from "@realm/sandbox";
import { createMcpServer } from "./server.js";

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  await prisma.$connect();

  const evaluator = createEvaluator();
  const server = createMcpServer({ prisma, evaluator });
  const transport = new StdioServerTransport();

  const shutdown = async (): Promise<void> => {
    await server.close().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await server.connect(transport);
}

void main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`MCP server failed to start: ${message}\n`);
  process.exit(1);
});
