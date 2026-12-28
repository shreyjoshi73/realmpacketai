import type { ParsedTestFile } from "./patch.js";

export type LlmProvider = "gemini" | "openai-compatible" | "mock";

export interface FailureFeedback {
  exitCode: number;
  timedOut: boolean;
  reason?: string;
  output: string;
}

export interface LlmFixRequest {
  bountyId: string;
  bountyTitle: string;
  repositoryUrl: string;
  testCommand: string;
  sourceFiles: Record<string, string>;
  testFiles: ParsedTestFile[];
  forbiddenTestPaths: string[];
  attempt: number;
  maxAttempts: number;
  previousFailure?: FailureFeedback;
}

export interface LlmClient {
  readonly provider: LlmProvider;
  generateFix(request: LlmFixRequest): Promise<string>;
}

export interface PromptPair {
  system: string;
  user: string;
}

export function buildFixPrompt(request: LlmFixRequest): PromptPair {
  const system = [
    "You are an autonomous bug-fixing specialist bot solving a RealmPacketAI bounty.",
    "Return ONLY a strict JSON object mapping modified relative POSIX file paths to their FULL updated file contents.",
    "Example format: {\"src/math.js\":\"export function add(a, b) { return a + b; }\\n\"}",
    "Rules:",
    "- Do NOT wrap the JSON in markdown code fences or add explanatory prose.",
    "- Do NOT include or modify any buyer test file.",
    "- Include only the source file(s) that need changes, with complete valid contents (not diffs or snippets).",
  ].join("\n");

  const sourceSection = Object.entries(request.sourceFiles)
    .map(([filePath, content]) => `--- SOURCE FILE: ${filePath} ---\n${content}`)
    .join("\n\n");

  const testSection = request.testFiles
    .map((f) =>
      f.content.length > 0
        ? `--- BUYER TEST FILE (READ-ONLY): ${f.path} ---\n${f.content}`
        : `--- BUYER TEST FILE (READ-ONLY): ${f.path} (content in repository snapshot) ---`,
    )
    .join("\n\n");

  const sections = [
    `Bounty: ${request.bountyTitle} (${request.bountyId})`,
    `Repository: ${request.repositoryUrl}`,
    `Test Command: ${request.testCommand}`,
    `Attempt: ${request.attempt} of ${request.maxAttempts}`,
  ];

  if (request.forbiddenTestPaths.length > 0) {
    sections.push(
      `Forbidden test paths (DO NOT MODIFY): ${request.forbiddenTestPaths.join(", ")}`,
    );
  }

  if (request.previousFailure) {
    const f = request.previousFailure;
    sections.push(
      [
        "=== PREVIOUS ATTEMPT FAILED ===",
        `Exit Code: ${f.exitCode}`,
        `Timed Out: ${f.timedOut}`,
        `Reason: ${f.reason ?? "EXIT_NONZERO"}`,
        "Captured sandbox stdout/stderr:",
        f.output || "(no output captured)",
        "Fix the root cause shown in the output above and return a corrected strict JSON file map.",
      ].join("\n"),
    );
  }

  if (sourceSection.length > 0) {
    sections.push(`=== REPOSITORY SOURCE FILES ===\n${sourceSection}`);
  }
  if (testSection.length > 0) {
    sections.push(`=== BUYER TEST FILES ===\n${testSection}`);
  }

  sections.push(
    "Respond with ONLY the strict JSON object mapping modified source file paths to full updated contents.",
  );

  return {
    system,
    user: sections.join("\n\n"),
  };
}

interface GeminiResponsePayload {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
  error?: { message?: string };
}

export function createGeminiClient(
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch,
): LlmClient {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("LLM_PROVIDER=gemini requires GEMINI_API_KEY to be set");
  }
  const model = env.GEMINI_MODEL?.trim() || "gemini-2.5-flash";
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  return {
    provider: "gemini",
    async generateFix(request: LlmFixRequest): Promise<string> {
      const prompt = buildFixPrompt(request);
      const res = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: prompt.system }],
          },
          contents: [
            {
              role: "user",
              parts: [{ text: prompt.user }],
            },
          ],
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.1,
          },
        }),
      });

      if (!res.ok) {
        const errorBody = await res.text().catch(() => "");
        throw new Error(
          `Gemini API request failed (${res.status}): ${errorBody.slice(0, 500)}`,
        );
      }

      const payload = (await res.json()) as GeminiResponsePayload;
      const text = payload.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? "")
        .join("")
        .trim();

      if (!text) {
        throw new Error(
          `Gemini API returned no candidate text${payload.error?.message ? `: ${payload.error.message}` : ""}`,
        );
      }

      return text;
    },
  };
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
  error?: { message?: string };
}

export function createOpenAiCompatibleClient(
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch,
): LlmClient {
  const rawBaseUrl = env.LLM_BASE_URL?.trim();
  if (!rawBaseUrl) {
    throw new Error(
      "LLM_PROVIDER=openai-compatible requires LLM_BASE_URL to be set",
    );
  }
  const model = env.LLM_MODEL?.trim();
  if (!model) {
    throw new Error(
      "LLM_PROVIDER=openai-compatible requires LLM_MODEL to be set",
    );
  }
  const apiKey = env.LLM_API_KEY?.trim();
  const baseUrl = rawBaseUrl.replace(/\/+$/, "");
  const endpoint = baseUrl.endsWith("/chat/completions")
    ? baseUrl
    : `${baseUrl}/chat/completions`;

  return {
    provider: "openai-compatible",
    async generateFix(request: LlmFixRequest): Promise<string> {
      const prompt = buildFixPrompt(request);
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }

      const res = await fetchFn(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          temperature: 0.1,
          messages: [
            { role: "system", content: prompt.system },
            { role: "user", content: prompt.user },
          ],
        }),
      });

      if (!res.ok) {
        const errorBody = await res.text().catch(() => "");
        throw new Error(
          `OpenAI-compatible LLM request failed (${res.status}): ${errorBody.slice(0, 500)}`,
        );
      }

      const payload = (await res.json()) as OpenAiChatResponse;
      const text = payload.choices?.[0]?.message?.content?.trim();
      if (!text) {
        throw new Error(
          `OpenAI-compatible LLM returned empty content${payload.error?.message ? `: ${payload.error.message}` : ""}`,
        );
      }

      return text;
    },
  };
}

export type MockLlmHandler = (request: LlmFixRequest) => string | Promise<string>;

export function createMockClient(
  handler?: MockLlmHandler,
  env: NodeJS.ProcessEnv = process.env,
): LlmClient {
  if (handler) {
    return {
      provider: "mock",
      async generateFix(request: LlmFixRequest): Promise<string> {
        return handler(request);
      },
    };
  }

  let envResponses: string[] = [];
  const rawResponses = env.MOCK_LLM_RESPONSES?.trim();
  if (rawResponses) {
    const parsed: unknown = JSON.parse(rawResponses);
    if (
      !Array.isArray(parsed) ||
      !parsed.every((item) => typeof item === "string")
    ) {
      throw new Error("MOCK_LLM_RESPONSES must be a JSON array of strings");
    }
    envResponses = parsed;
  }

  let callIndex = 0;
  return {
    provider: "mock",
    async generateFix(request: LlmFixRequest): Promise<string> {
      if (envResponses.length > 0) {
        const item =
          envResponses[Math.min(callIndex, envResponses.length - 1)] ?? "{}";
        callIndex += 1;
        return item;
      }
      // Deterministic echo fallback for basic smoke runs.
      return JSON.stringify(request.sourceFiles);
    },
  };
}

export function createLlmClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    fetchFn?: typeof fetch;
    mockHandler?: MockLlmHandler;
  },
): LlmClient {
  const providerRaw = (env.LLM_PROVIDER?.trim().toLowerCase() || "gemini");
  switch (providerRaw) {
    case "gemini":
      return createGeminiClient(env, options?.fetchFn);
    case "openai-compatible":
      return createOpenAiCompatibleClient(env, options?.fetchFn);
    case "mock":
      return createMockClient(options?.mockHandler, env);
    default:
      throw new Error(
        `Unsupported LLM_PROVIDER "${providerRaw}". Expected "gemini", "openai-compatible", or "mock".`,
      );
  }
}
