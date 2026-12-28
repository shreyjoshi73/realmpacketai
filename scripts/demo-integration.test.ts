import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { REPO_ROOT } from "./demo-shared.js";

const require = createRequire(import.meta.url);

function runDemoRunner(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const tsxBin = require.resolve("tsx/cli", { paths: [REPO_ROOT] });
  const runnerPath = path.join(REPO_ROOT, "scripts", "demo-runner.ts");

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsxBin, runnerPath, ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("exit", (code) => {
      if (code === 0) {
        resolve(output);
      } else {
        reject(new Error(`demo-runner exited ${code}:\n${output}`));
      }
    });
    child.on("error", reject);
  });
}

describe("End-to-end demo integration tests (isolated SQLite)", () => {
  it("completes the happy PAID autonomous loop via MCP stdio + dashboard API", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "realm-demo-paid-"));
    const dbPath = path.join(tempDir, "demo.db");
    const statePath = path.join(tempDir, "demo-state.json");

    try {
      const output = await runDemoRunner([], {
        ...process.env,
        DATABASE_URL: `file:${dbPath}`,
        DEMO_STATE_PATH: statePath,
        DEMO_RUN_ID: "test-paid",
      });

      assert.match(output, /Posted bounty via MCP:.*state=OPEN/);
      assert.match(output, /Claimed bounty via MCP:.*state=CLAIMED/);
      assert.match(output, /Final state=PAID.*valid=true.*sellerBalance=150.*sellerReputation=1/);
      assert.match(output, /SUCCESS \(PAID loop complete, conserved:/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("drives the failing DEMO_MODE=failing loop to REFUNDED with verified receipt", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "realm-demo-refund-"));
    const dbPath = path.join(tempDir, "demo.db");
    const statePath = path.join(tempDir, "demo-state.json");

    try {
      const output = await runDemoRunner(["--failing"], {
        ...process.env,
        DATABASE_URL: `file:${dbPath}`,
        DEMO_STATE_PATH: statePath,
        DEMO_RUN_ID: "test-refund",
      });

      assert.match(output, /Posted bounty via MCP:.*state=OPEN/);
      assert.match(output, /Attempt #1 -> state=CLAIMED/);
      assert.match(output, /Attempt #2 -> state=REFUNDED/);
      assert.match(output, /Final state=REFUNDED.*valid=true.*sellerBalance=0.*sellerReputation=0/);
      assert.match(output, /SUCCESS \(REFUNDED loop complete, conserved:/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
