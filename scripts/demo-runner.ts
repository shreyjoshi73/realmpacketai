import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";
import {
  DOMAIN_ROOT,
  REPO_ROOT,
} from "./demo-shared.js";

const DASHBOARD_ROOT = path.join(REPO_ROOT, "apps", "dashboard");
const SCHEMA_PATH = path.join(DOMAIN_ROOT, "prisma", "schema.prisma");
const require = createRequire(import.meta.url);

function resolveBinEntrypoint(pkg: string, relEntry: string, fromDir: string): string {
  const pkgJsonPath = require.resolve(`${pkg}/package.json`, { paths: [fromDir] });
  return path.join(path.dirname(pkgJsonPath), relEntry);
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Could not allocate free port")));
      }
    });
    srv.on("error", reject);
  });
}

async function waitForDashboard(baseUrl: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/escrow`);
      if (res.ok) {
        return;
      }
    } catch {
      // Still starting.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Dashboard did not become ready at ${baseUrl}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
      resolve();
    }, 3_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

function runTsxScript(scriptPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  const tsxBin = resolveBinEntrypoint("tsx", "dist/cli.mjs", REPO_ROOT);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsxBin, scriptPath], {
      cwd: REPO_ROOT,
      env,
      stdio: "inherit",
    });
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${path.basename(scriptPath)} exited with code ${code}`));
      }
    });
    child.on("error", reject);
  });
}

async function main(): Promise<void> {
  const failing =
    process.argv.includes("--failing") || process.env.DEMO_MODE === "failing";

  const databaseUrl =
    process.env.DATABASE_URL ||
    `file:${path.join(DOMAIN_ROOT, "prisma", "dev.db")}`;

  // Generate an ephemeral Ed25519 keypair if none is provided via env (never persisted to git).
  let signingKey = process.env.RECEIPT_SIGNING_PRIVATE_KEY;
  if (!signingKey || signingKey.trim().length === 0) {
    const { privateKey } = generateKeyPairSync("ed25519");
    signingKey = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    console.log(
      "[demo] Using ephemeral Ed25519 signing keypair for this run (RECEIPT_SIGNING_PRIVATE_KEY unset)",
    );
  }

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    RECEIPT_SIGNING_PRIVATE_KEY: signingKey,
    SANDBOX_DRIVER: process.env.SANDBOX_DRIVER || "local",
    DEMO_MODE: failing ? "failing" : "passing",
    DEMO_RUN_ID: process.env.DEMO_RUN_ID || `${Date.now()}`,
  };

  // 1. Push schema to SQLite.
  const prismaBin = resolveBinEntrypoint("prisma", "build/index.js", DOMAIN_ROOT);
  execFileSync(
    process.execPath,
    [prismaBin, "db", "push", "--skip-generate", "--schema", SCHEMA_PATH],
    {
      cwd: DOMAIN_ROOT,
      env: baseEnv,
      stdio: "inherit",
    },
  );

  // 2. Ensure dashboard production build exists.
  if (!existsSync(path.join(DASHBOARD_ROOT, ".next", "BUILD_ID"))) {
    throw new Error(
      "apps/dashboard/.next build not found. Run 'pnpm run build' first.",
    );
  }

  // 3. Boot dashboard/API server.
  const port = process.env.DEMO_PORT
    ? Number.parseInt(process.env.DEMO_PORT, 10)
    : await getFreePort();
  const dashboardUrl = `http://127.0.0.1:${port}`;
  const nextBin = resolveBinEntrypoint("next", "dist/bin/next", DASHBOARD_ROOT);

  console.log(`[demo] Starting dashboard/API at ${dashboardUrl} ...`);
  const dashboardProc = spawn(
    process.execPath,
    [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)],
    {
      cwd: DASHBOARD_ROOT,
      env: { ...baseEnv, NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let dashboardStderr = "";
  dashboardProc.stderr?.on("data", (chunk: Buffer) => {
    dashboardStderr += chunk.toString("utf8");
  });

  try {
    await waitForDashboard(dashboardUrl);
    const runEnv: NodeJS.ProcessEnv = { ...baseEnv, DASHBOARD_URL: dashboardUrl };

    // 4. Run demo-buyer then demo-seller (driving real MCP stdio server).
    await runTsxScript(path.join(REPO_ROOT, "scripts", "demo-buyer.ts"), runEnv);
    await runTsxScript(path.join(REPO_ROOT, "scripts", "demo-seller.ts"), runEnv);

    // 5. Assert ledger credit conservation over /api/escrow.
    const escrowRes = await fetch(`${dashboardUrl}/api/escrow`);
    const escrow = (await escrowRes.json()) as {
      summary: {
        conserved: boolean;
        totalBalances: number;
        totalActiveEscrow: number;
        totalDevGrants: number;
      };
    };
    if (!escrow.summary.conserved) {
      throw new Error(
        `Credit conservation check failed: ${JSON.stringify(escrow.summary)}`,
      );
    }

    console.log(
      `[demo] SUCCESS (${failing ? "REFUNDED" : "PAID"} loop complete, conserved: ${escrow.summary.totalBalances} + ${escrow.summary.totalActiveEscrow} = ${escrow.summary.totalDevGrants})`,
    );
  } finally {
    await stopChild(dashboardProc);
    if (dashboardStderr.trim().length > 0) {
      process.stderr.write(dashboardStderr);
    }
  }
}

void main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[demo] ERROR: ${msg}`);
  process.exit(1);
});
