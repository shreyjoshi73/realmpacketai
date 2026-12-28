import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
export const DOMAIN_ROOT = path.join(REPO_ROOT, "packages", "domain");
export const MCP_ENTRYPOINT = path.join(
  REPO_ROOT,
  "packages",
  "mcp-server",
  "dist",
  "main.js",
);
export const DEMO_STATE_PATH = path.join(REPO_ROOT, ".demo-state.json");

export const DEMO_REWARD = 150;
export const DEMO_MAX_ATTEMPTS = 2;
export const DEMO_BUYER_GRANT = 500;
export const DEMO_BUYER_SPEND_CAP = 500;

export const DEMO_SNAPSHOT = JSON.stringify({
  "package.json": JSON.stringify({ name: "realm-demo-math", type: "module" }),
  "src/math.js": "export function add(a, b) {\n  return a - b;\n}\n",
});

export const DEMO_PASSING_FIX = JSON.stringify({
  "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
});

export const DEMO_FAILING_FIX = JSON.stringify({
  "src/math.js": "export function add(a, b) {\n  return a - b;\n}\n",
});

export const DEMO_TEST_FILE = JSON.stringify({
  path: "test/math.test.js",
  content: [
    'import assert from "node:assert/strict";',
    'import { add } from "../src/math.js";',
    'console.log("Running buyer unit tests...");',
    "assert.equal(add(2, 3), 5, 'add(2, 3) must equal 5');",
    "assert.equal(add(-1, 4), 3, 'add(-1, 4) must equal 3');",
    'console.log("All buyer unit tests passed!");',
  ].join("\n"),
});

export const DEMO_TEST_COMMAND = "node test/math.test.js";

export interface DemoState {
  bountyId: string;
  buyerId: string;
  buyerName: string;
  reward: number;
  maxAttempts: number;
  dashboardUrl: string;
  createdAt: string;
}

export function getStatePath(): string {
  return process.env.DEMO_STATE_PATH || DEMO_STATE_PATH;
}

export function saveDemoState(state: DemoState): void {
  writeFileSync(getStatePath(), JSON.stringify(state, null, 2), "utf8");
}

export function loadDemoState(): DemoState | null {
  const filePath = getStatePath();
  if (!existsSync(filePath)) {
    return null;
  }
  return JSON.parse(readFileSync(filePath, "utf8")) as DemoState;
}

export function getDashboardUrl(): string {
  return (process.env.DASHBOARD_URL || "http://127.0.0.1:3000").replace(
    /\/+$/,
    "",
  );
}

/**
 * Minimal newline-delimited JSON-RPC 2.0 client over stdio speaking directly
 * to packages/mcp-server/dist/main.js. Zero external SDK dependency required.
 */
export class StdioMcpClient {
  private readonly child: ChildProcess;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [MCP_ENTRYPOINT], {
      cwd: REPO_ROOT,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let newlineIdx = this.buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = this.buffer.slice(0, newlineIdx).trim();
        this.buffer = this.buffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          this.handleLine(line);
        }
        newlineIdx = this.buffer.indexOf("\n");
      }
    });

    this.child.on("exit", (code) => {
      for (const p of this.pending.values()) {
        p.reject(new Error(`MCP server exited unexpectedly (code ${code})`));
      }
      this.pending.clear();
    });
  }

  private handleLine(line: string): void {
    let msg: { id?: number; result?: unknown; error?: { message?: string } };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id !== "number") {
      return;
    }
    const entry = this.pending.get(msg.id);
    if (!entry) {
      return;
    }
    this.pending.delete(msg.id);
    if (msg.error) {
      entry.reject(new Error(msg.error.message ?? "MCP RPC error"));
    } else {
      entry.resolve(msg.result);
    }
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin?.write(`${payload}\n`, "utf8", (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    });
    this.child.stdin?.write(`${payload}\n`, "utf8");
  }

  async connect(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "realm-demo-script", version: "0.1.0" },
    });
    this.notify("notifications/initialized");
  }

  async callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const raw = (await this.request("tools/call", {
      name,
      arguments: args,
    })) as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
    };
    const text = raw.content?.[0]?.text ?? "{}";
    const parsed = JSON.parse(text) as T & {
      error?: { code?: string; message?: string };
    };
    if (raw.isError) {
      throw new Error(
        `MCP tool ${name} failed [${parsed.error?.code ?? "ERROR"}]: ${parsed.error?.message ?? text}`,
      );
    }
    return parsed;
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          this.child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
        resolve();
      }, 2_000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      this.child.stdin?.end();
      try {
        this.child.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

export function canUseMcp(): boolean {
  return existsSync(MCP_ENTRYPOINT) && process.env.DEMO_TRANSPORT !== "rest";
}
