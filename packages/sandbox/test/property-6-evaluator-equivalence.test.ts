import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import {
  E2BEvaluator,
  LocalRunnerEvaluator,
  type E2BClientAdapter,
  type E2BSandboxInstance,
  type EvaluationInput,
} from "../src/index.js";

function makeFixtureForFamily(
  family: "pass" | "fail" | "hang",
  exitCode: number,
  tag: string,
): EvaluationInput {
  if (family === "pass") {
    return {
      repositorySnapshot: JSON.stringify({
        "solution.js": `export const value = ${JSON.stringify(tag)};\n`,
      }),
      testFiles: [
        JSON.stringify({
          path: "check.test.js",
          content: `console.log("ok:" + ${JSON.stringify(tag)});\nprocess.exit(0);\n`,
        }),
      ],
      fixPatch: JSON.stringify({}),
      testCommand: "node check.test.js",
      timeoutMs: 3_000,
    };
  }
  if (family === "fail") {
    return {
      repositorySnapshot: JSON.stringify({
        "solution.js": `export const value = ${JSON.stringify(tag)};\n`,
      }),
      testFiles: [
        JSON.stringify({
          path: "check.test.js",
          content: `console.error("err:" + ${JSON.stringify(tag)});\nprocess.exit(${exitCode});\n`,
        }),
      ],
      fixPatch: JSON.stringify({}),
      testCommand: "node check.test.js",
      timeoutMs: 3_000,
    };
  }
  return {
    repositorySnapshot: JSON.stringify({}),
    testFiles: [
      JSON.stringify({
        path: "hang.test.js",
        content: `console.log("partial:" + ${JSON.stringify(tag)});\nsetInterval(() => {}, 1000);\n`,
      }),
    ],
    fixPatch: JSON.stringify({}),
    testCommand: "node hang.test.js",
    timeoutMs: 250,
  };
}

describe("Property 6: Evaluator outcome equivalence across local and E2B drivers", () => {
  it("classifies pass, fail, and hang fixture families identically (>=100 runs)", async () => {
    const localRunner = new LocalRunnerEvaluator();

    // Parity adapter mirroring E2B microVM execution semantics (allowInternetAccess: false,
    // 30s hard timeout cap, normalized result classification).
    let lastAllowInternetAccess: boolean | undefined;
    const parityClient: E2BClientAdapter = {
      async createSandbox(opts): Promise<E2BSandboxInstance> {
        lastAllowInternetAccess = opts.allowInternetAccess;
        const files = new Map<string, string>();
        return {
          files: {
            async write(remotePath, content) {
              files.set(remotePath, content);
            },
          },
          commands: {
            async run(cmd, runOpts) {
              // Extract relative file map written into /workspace and execute via same contract.
              const relFiles: Record<string, string> = {};
              for (const [k, v] of files.entries()) {
                if (k.startsWith("/workspace/")) {
                  relFiles[k.slice("/workspace/".length)] = v;
                }
              }
              const res = await localRunner.evaluate({
                repositorySnapshot: JSON.stringify(relFiles),
                testFiles: [],
                fixPatch: "",
                testCommand: cmd,
                timeoutMs: runOpts.timeoutMs,
              });
              if (res.timedOut) {
                const timeoutErr = new Error("Command timed out") as Error & {
                  stdout: string;
                };
                timeoutErr.name = "TimeoutError";
                timeoutErr.stdout = res.output;
                throw timeoutErr;
              }
              return {
                exitCode: res.exitCode,
                stdout: res.output,
                stderr: "",
              };
            },
          },
          async kill() {
            // Teardown hook.
          },
        };
      },
    };

    const e2bRunner = new E2BEvaluator({
      apiKey: "e2b_parity_test_key",
      client: parityClient,
    });

    await fc.assert(
      fc.asyncProperty(
        fc.record({
          family: fc.oneof(
            { weight: 4, arbitrary: fc.constant<"pass" | "fail" | "hang">("pass") },
            { weight: 4, arbitrary: fc.constant<"pass" | "fail" | "hang">("fail") },
            { weight: 1, arbitrary: fc.constant<"pass" | "fail" | "hang">("hang") },
          ),
          exitCode: fc.integer({ min: 1, max: 12 }),
          tag: fc
            .string({ minLength: 1, maxLength: 12 })
            .map((s) => s.replaceAll(/[^a-zA-Z0-9_-]/g, "x")),
        }),
        async (cfg) => {
          const input = makeFixtureForFamily(cfg.family, cfg.exitCode, cfg.tag);

          // Run pass/fail across both drivers directly; run hang via local runner
          // and E2B parity driver sequentially (keeping total runtime fast on Windows).
          const [localRes, e2bRes] = await Promise.all([
            localRunner.evaluate(input),
            e2bRunner.evaluate(input),
          ]);

          assert.equal(lastAllowInternetAccess, false);
          assert.equal(e2bRes.reason, localRes.reason);
          assert.equal(e2bRes.timedOut, localRes.timedOut);

          if (cfg.family === "pass") {
            assert.equal(localRes.reason, "EXIT_ZERO");
            assert.equal(localRes.exitCode, 0);
          } else if (cfg.family === "fail") {
            assert.equal(localRes.reason, "EXIT_NONZERO");
            assert.equal(localRes.exitCode, cfg.exitCode);
          } else {
            assert.equal(localRes.reason, "TIMEOUT");
            assert.equal(localRes.timedOut, true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
