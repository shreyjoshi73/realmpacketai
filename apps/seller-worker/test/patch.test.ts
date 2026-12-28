import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildFixPrompt,
  createGeminiClient,
  createLlmClientFromEnv,
  createOpenAiCompatibleClient,
} from "../src/llm.js";
import {
  PatchValidationError,
  parseAndGuardFixPatch,
  parseSourceSnapshot,
  parseTestFiles,
  stripMarkdownFences,
} from "../src/patch.js";

describe("JSON patch parsing & test-file tamper guard", () => {
  it("strips markdown code fences before parsing strict JSON", () => {
    const fenced = [
      "Here is the fix:",
      "```json",
      '{"src/math.js": "export const add = (a, b) => a + b;\\n"}',
      "```",
    ].join("\n");

    const stripped = stripMarkdownFences(fenced);
    const parsed = parseAndGuardFixPatch(stripped, new Set(["test/math.test.js"]));
    assert.deepEqual(parsed, {
      "src/math.js": "export const add = (a, b) => a + b;\n",
    });
  });

  it("parses raw JSON directly and normalizes relative Windows/POSIX paths", () => {
    const raw = JSON.stringify({
      ".\\src\\utils/../math.js": "export const add = (a, b) => a + b;\n",
    });
    const parsed = parseAndGuardFixPatch(raw, new Set(["test/math.test.js"]));
    assert.deepEqual(parsed, {
      "src/math.js": "export const add = (a, b) => a + b;\n",
    });
  });

  it("refuses to include buyer test files in submitted fix", () => {
    const { forbiddenPaths } = parseTestFiles([
      JSON.stringify({
        path: "test/math.test.js",
        content: "assert.equal(add(2, 3), 5);",
      }),
    ]);

    assert.throws(
      () =>
        parseAndGuardFixPatch(
          JSON.stringify({
            "src/math.js": "export const add = () => 5;\n",
            "./test/math.test.js": "// tampered test!\n",
          }),
          forbiddenPaths,
        ),
      (err: unknown) =>
        err instanceof PatchValidationError && err.code === "TEST_FILE_TAMPER",
    );

    // Case-insensitive & backslash path tamper check.
    assert.throws(
      () =>
        parseAndGuardFixPatch(
          JSON.stringify({
            "TEST\\Math.Test.js": "// tampered test!\n",
          }),
          forbiddenPaths,
        ),
      (err: unknown) =>
        err instanceof PatchValidationError && err.code === "TEST_FILE_TAMPER",
    );
  });

  it("rejects invalid JSON, non-object JSON, non-string values, empty objects, and path traversal", () => {
    const forbidden = new Set(["test/a.test.js"]);

    assert.throws(
      () => parseAndGuardFixPatch("not json at all", forbidden),
      (err: unknown) =>
        err instanceof PatchValidationError && err.code === "INVALID_JSON",
    );
    assert.throws(
      () => parseAndGuardFixPatch('["src/a.js"]', forbidden),
      (err: unknown) =>
        err instanceof PatchValidationError && err.code === "INVALID_PATCH_SHAPE",
    );
    assert.throws(
      () => parseAndGuardFixPatch('{"src/a.js": 123}', forbidden),
      (err: unknown) =>
        err instanceof PatchValidationError && err.code === "INVALID_PATCH_SHAPE",
    );
    assert.throws(
      () => parseAndGuardFixPatch("{}", forbidden),
      (err: unknown) =>
        err instanceof PatchValidationError && err.code === "EMPTY_PATCH",
    );
    assert.throws(
      () => parseAndGuardFixPatch('{"../escape.js": "x"}', forbidden),
      (err: unknown) =>
        err instanceof PatchValidationError && err.code === "INVALID_PATH",
    );
    assert.throws(
      () => parseAndGuardFixPatch('{"/etc/passwd": "x"}', forbidden),
      (err: unknown) =>
        err instanceof PatchValidationError && err.code === "INVALID_PATH",
    );
  });

  it("parses snapshot maps and builds retry prompts with captured failure output", () => {
    const files = parseSourceSnapshot(
      JSON.stringify({ "src/math.js": "export const add = (a, b) => a - b;\n" }),
    );
    const { files: testFiles, forbiddenPaths } = parseTestFiles([
      JSON.stringify({ path: "test/math.test.js", content: "assert(true);" }),
    ]);
    const prompt = buildFixPrompt({
      bountyId: "b_123",
      bountyTitle: "Fix add",
      repositoryUrl: "https://example.com/repo",
      testCommand: "node test/math.test.js",
      sourceFiles: files,
      testFiles,
      forbiddenTestPaths: [...forbiddenPaths],
      attempt: 2,
      maxAttempts: 3,
      previousFailure: {
        exitCode: 1,
        timedOut: false,
        reason: "EXIT_NONZERO",
        output: "AssertionError: Expected -1 to equal 5",
      },
    });

    assert.match(prompt.system, /strict JSON/i);
    assert.match(prompt.system, /Do NOT include or modify any buyer test file/i);
    assert.match(prompt.user, /AssertionError: Expected -1 to equal 5/);
    assert.match(prompt.user, /Attempt: 2 of 3/);
  });

  it("supports gemini, openai-compatible, and mock LLM providers", async () => {
    // Gemini client uses x-goog-api-key header (never URL query param).
    let geminiUrl = "";
    let geminiHeaders: Record<string, string> = {};
    const gemini = createGeminiClient(
      { GEMINI_API_KEY: "test-gemini-key" },
      async (input, init) => {
        geminiUrl = String(input);
        geminiHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: '{"src/math.js":"ok"}' }],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    const geminiOut = await gemini.generateFix({
      bountyId: "b1",
      bountyTitle: "T",
      repositoryUrl: "r",
      testCommand: "node test.js",
      sourceFiles: {},
      testFiles: [],
      forbiddenTestPaths: [],
      attempt: 1,
      maxAttempts: 2,
    });
    assert.equal(geminiOut, '{"src/math.js":"ok"}');
    assert.match(geminiUrl, /gemini-2\.5-flash:generateContent$/);
    assert.equal(geminiUrl.includes("test-gemini-key"), false);
    assert.equal(geminiHeaders["x-goog-api-key"], "test-gemini-key");

    // OpenAI-compatible client supports Ollama without API key and Groq/Cerebras with key.
    let oaUrl = "";
    let oaAuth = "";
    const oa = createOpenAiCompatibleClient(
      {
        LLM_BASE_URL: "https://api.groq.com/openai/v1/",
        LLM_API_KEY: "gsk_test_key",
        LLM_MODEL: "llama-3.3-70b-versatile",
      },
      async (input, init) => {
        oaUrl = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        oaAuth = headers.authorization ?? "";
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"src/math.js":"oa"}' } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    const oaOut = await oa.generateFix({
      bountyId: "b1",
      bountyTitle: "T",
      repositoryUrl: "r",
      testCommand: "node test.js",
      sourceFiles: {},
      testFiles: [],
      forbiddenTestPaths: [],
      attempt: 1,
      maxAttempts: 2,
    });
    assert.equal(oaOut, '{"src/math.js":"oa"}');
    assert.equal(oaUrl, "https://api.groq.com/openai/v1/chat/completions");
    assert.equal(oaAuth, "Bearer gsk_test_key");

    const mock = createLlmClientFromEnv(
      { LLM_PROVIDER: "mock" },
      { mockHandler: () => '{"src/a.js":"mocked"}' },
    );
    assert.equal(mock.provider, "mock");
    assert.equal(
      await mock.generateFix({
        bountyId: "b1",
        bountyTitle: "T",
        repositoryUrl: "r",
        testCommand: "node test.js",
        sourceFiles: {},
        testFiles: [],
        forbiddenTestPaths: [],
        attempt: 1,
        maxAttempts: 2,
      }),
      '{"src/a.js":"mocked"}',
    );
  });
});
