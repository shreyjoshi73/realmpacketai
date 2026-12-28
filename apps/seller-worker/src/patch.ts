import path from "node:path";

export class PatchValidationError extends Error {
  readonly code:
    | "INVALID_JSON"
    | "INVALID_PATCH_SHAPE"
    | "EMPTY_PATCH"
    | "INVALID_PATH"
    | "TEST_FILE_TAMPER";

  constructor(
    code: PatchValidationError["code"],
    message: string,
  ) {
    super(message);
    this.name = "PatchValidationError";
    this.code = code;
  }
}

export interface ParsedTestFile {
  path: string;
  content: string;
}

/**
 * Normalizes a relative file path to POSIX form and rejects absolute paths,
 * Windows drive letters, UNC paths, and `..` traversal.
 */
export function sanitizeRelativePath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new PatchValidationError(
      "INVALID_PATH",
      "Patch file path must be a non-empty string",
    );
  }

  const trimmed = rawPath.trim();
  if (
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\")
  ) {
    throw new PatchValidationError(
      "INVALID_PATH",
      `Absolute paths are not allowed in patch: ${rawPath}`,
    );
  }

  const posixPath = trimmed.replaceAll("\\", "/");
  const normalized = path.posix.normalize(posixPath);

  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new PatchValidationError(
      "INVALID_PATH",
      `Path escapes repository root: ${rawPath}`,
    );
  }

  return normalized;
}

/**
 * Parses a bounty repository snapshot patch into a map of path -> content.
 */
export function parseSourceSnapshot(patch: string): Record<string, string> {
  const trimmed = patch.trim();
  if (trimmed.length === 0) {
    return {};
  }

  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const record: Record<string, string> = {};
        let allStrings = true;
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value !== "string") {
            allStrings = false;
            break;
          }
          record[sanitizeRelativePath(key)] = value;
        }
        if (allStrings) {
          return record;
        }
      }
    } catch {
      // Fall through to treat snapshot as single raw source file.
    }
  }

  return { "solution.js": patch };
}

/**
 * Parses buyer testFiles entries (matching @realm/sandbox workspace conventions)
 * into structured file contents and a normalized set of forbidden paths that
 * sellers must never modify.
 */
export function parseTestFiles(testFiles: readonly string[]): {
  files: ParsedTestFile[];
  forbiddenPaths: Set<string>;
} {
  const files: ParsedTestFile[] = [];
  const forbiddenPaths = new Set<string>();

  testFiles.forEach((entry, index) => {
    const trimmed = entry.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          if (typeof obj.path === "string" && typeof obj.content === "string") {
            const safePath = sanitizeRelativePath(obj.path);
            files.push({ path: safePath, content: obj.content });
            forbiddenPaths.add(safePath.toLowerCase());
            return;
          }
          const entries: ParsedTestFile[] = [];
          let allStrings = true;
          for (const [k, v] of Object.entries(obj)) {
            if (typeof v !== "string") {
              allStrings = false;
              break;
            }
            entries.push({ path: sanitizeRelativePath(k), content: v });
          }
          if (allStrings && entries.length > 0) {
            for (const f of entries) {
              files.push(f);
              forbiddenPaths.add(f.path.toLowerCase());
            }
            return;
          }
        }
      } catch {
        // Fall through to treat entry as filename reference or raw test content.
      }
    }

    if (!entry.includes("\n") && !entry.includes("\r") && entry.length < 256 && trimmed.length > 0) {
      const safePath = sanitizeRelativePath(trimmed);
      forbiddenPaths.add(safePath.toLowerCase());
      files.push({ path: safePath, content: "" });
      return;
    }

    const fallbackPath = `tests/test-${index}.js`;
    forbiddenPaths.add(fallbackPath.toLowerCase());
    files.push({ path: fallbackPath, content: entry });
  });

  return { files, forbiddenPaths };
}

/**
 * Defensively strips markdown code fences (e.g. ```json ... ```) from LLM output
 * so strict JSON parsing succeeds even when a model wraps its response.
 */
export function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();

  // Handle a fenced block anywhere in the output.
  const fenceMatch = /```(?:json|JSON)?\s*\r?\n?([\s\S]*?)\r?\n?```/.exec(trimmed);
  if (fenceMatch && fenceMatch[1] !== undefined) {
    return fenceMatch[1].trim();
  }

  // Handle unclosed leading/trailing fences.
  let cleaned = trimmed;
  if (/^```(?:json|JSON)?\b/.test(cleaned)) {
    cleaned = cleaned.replace(/^```(?:json|JSON)?\s*\r?\n?/, "");
  }
  if (/```$/.test(cleaned)) {
    cleaned = cleaned.replace(/\r?\n?```$/, "");
  }

  return cleaned.trim();
}

/**
 * Parses an LLM response into a validated `{ [relativePath]: fullFileContent }`
 * patch map and refuses any patch that attempts to modify a buyer test file.
 */
export function parseAndGuardFixPatch(
  rawResponse: string,
  forbiddenTestPaths: ReadonlySet<string>,
): Record<string, string> {
  const stripped = stripMarkdownFences(rawResponse);
  let parsed: unknown;

  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new PatchValidationError(
      "INVALID_JSON",
      `LLM response is not valid JSON: ${message}`,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new PatchValidationError(
      "INVALID_PATCH_SHAPE",
      "LLM response must be a JSON object mapping file paths to full updated file contents",
    );
  }

  const normalizedForbidden = new Set<string>();
  for (const p of forbiddenTestPaths) {
    normalizedForbidden.add(sanitizeRelativePath(p).toLowerCase());
  }

  const result: Record<string, string> = {};
  for (const [rawPath, content] of Object.entries(parsed)) {
    if (typeof content !== "string") {
      throw new PatchValidationError(
        "INVALID_PATCH_SHAPE",
        `Patch entry for "${rawPath}" must be a string containing full file contents`,
      );
    }

    const safePath = sanitizeRelativePath(rawPath);
    if (normalizedForbidden.has(safePath.toLowerCase())) {
      throw new PatchValidationError(
        "TEST_FILE_TAMPER",
        `Refusing to modify buyer test file: ${safePath}`,
      );
    }

    result[safePath] = content;
  }

  if (Object.keys(result).length === 0) {
    throw new PatchValidationError(
      "EMPTY_PATCH",
      "LLM returned an empty JSON patch object",
    );
  }

  return result;
}
