import path from "node:path";
import type { EvaluationInput } from "@realm/domain";

/**
 * Normalizes a relative file path and verifies it cannot escape the sandbox
 * workspace root via absolute paths, drive letters, or `..` traversal.
 */
export function sanitizeRelativePath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new Error("File path in sandbox input must be a non-empty string");
  }

  // Reject Windows drive letters (e.g. C:\foo) and UNC/root paths regardless of host OS.
  if (/^[a-zA-Z]:/.test(rawPath) || rawPath.startsWith("/") || rawPath.startsWith("\\")) {
    throw new Error(`Absolute paths are not allowed in sandbox workspace: ${rawPath}`);
  }

  const posixPath = rawPath.replaceAll("\\", "/");
  const normalized = path.posix.normalize(posixPath);

  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error(`Path escapes sandbox workspace: ${rawPath}`);
  }

  return normalized;
}

function tryParseStringRecord(raw: string): Record<string, string> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      const record: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value !== "string") {
          return null;
        }
        record[key] = value;
      }
      return record;
    }
  } catch {
    return null;
  }
  return null;
}

function tryParseTestFileEntry(
  entry: string,
  index: number,
): Array<{ path: string; content: string }> {
  const trimmed = entry.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.path === "string" && typeof obj.content === "string") {
          return [{ path: sanitizeRelativePath(obj.path), content: obj.content }];
        }
        const entries: Array<{ path: string; content: string }> = [];
        let allStrings = true;
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v !== "string") {
            allStrings = false;
            break;
          }
          entries.push({ path: sanitizeRelativePath(k), content: v });
        }
        if (allStrings && entries.length > 0) {
          return entries;
        }
      }
    } catch {
      // Fall through to treat entry as raw test content or path reference.
    }
  }

  // If the entry is a filename already in snapshot (no newlines), don't overwrite it.
  if (!entry.includes("\n") && !entry.includes("\r") && entry.length < 256) {
    return [];
  }

  return [{ path: `tests/test-${index}.js`, content: entry }];
}

function stripDiffPrefix(headerPath: string): string {
  const cleaned = headerPath.trim().split("\t")[0] ?? "";
  if (cleaned.startsWith("a/") || cleaned.startsWith("b/")) {
    return sanitizeRelativePath(cleaned.slice(2));
  }
  return sanitizeRelativePath(cleaned);
}

function isUnifiedDiff(patch: string): boolean {
  return (
    (patch.startsWith("--- ") || patch.includes("\n--- ")) &&
    patch.includes("\n+++ ") &&
    patch.includes("\n@@ ")
  );
}

function applyUnifiedDiff(files: Map<string, string>, diffText: string): void {
  const lines = diffText.replaceAll("\r\n", "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.startsWith("--- ")) {
      i += 1;
      continue;
    }

    const oldHeader = line.slice(4).trim();
    const nextLine = lines[i + 1] ?? "";
    if (!nextLine.startsWith("+++ ")) {
      throw new Error("Malformed unified diff: missing +++ header");
    }
    const newHeader = nextLine.slice(4).trim();
    const targetPath =
      newHeader === "/dev/null"
        ? stripDiffPrefix(oldHeader)
        : stripDiffPrefix(newHeader);

    const originalText = files.get(targetPath) ?? "";
    const hasTrailingNewline = originalText.endsWith("\n");
    const sourceLines =
      originalText.length === 0
        ? []
        : (hasTrailingNewline ? originalText.slice(0, -1) : originalText).split("\n");

    const resultLines: string[] = [];
    let sourceCursor = 0;
    let sawHunk = false;
    i += 2;

    while (i < lines.length && !(lines[i] ?? "").startsWith("--- ")) {
      const hunkHeader = lines[i] ?? "";
      if (!hunkHeader.startsWith("@@ ")) {
        i += 1;
        continue;
      }
      sawHunk = true;

      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunkHeader);
      if (!match) {
        throw new Error(`Malformed unified diff hunk header: ${hunkHeader}`);
      }

      const oldStart = Number.parseInt(match[1] ?? "1", 10);
      const targetIndex = Math.max(0, oldStart - 1);

      while (sourceCursor < targetIndex) {
        const unmodified = sourceLines[sourceCursor];
        if (unmodified === undefined) {
          throw new Error(`Unified diff hunk out of range for ${targetPath}`);
        }
        resultLines.push(unmodified);
        sourceCursor += 1;
      }

      i += 1;
      while (
        i < lines.length &&
        !(lines[i] ?? "").startsWith("@@ ") &&
        !(lines[i] ?? "").startsWith("--- ") &&
        !(lines[i] ?? "").startsWith("diff --git ")
      ) {
        const hunkLine = lines[i] ?? "";
        if (hunkLine.startsWith("\\ No newline at end of file")) {
          i += 1;
          continue;
        }
        const prefix = hunkLine[0];
        const text = hunkLine.slice(1);

        if (prefix === " ") {
          if (sourceLines[sourceCursor] !== text) {
            throw new Error(`Unified diff context mismatch in ${targetPath}`);
          }
          resultLines.push(text);
          sourceCursor += 1;
        } else if (prefix === "-") {
          if (sourceLines[sourceCursor] !== text) {
            throw new Error(`Unified diff removal mismatch in ${targetPath}`);
          }
          sourceCursor += 1;
        } else if (prefix === "+") {
          resultLines.push(text);
        } else if (hunkLine.length === 0 && i === lines.length - 1) {
          // Trailing empty split line at end of diff.
        } else {
          throw new Error(`Unexpected unified diff line in ${targetPath}: ${hunkLine}`);
        }
        i += 1;
      }
    }

    if (!sawHunk) {
      throw new Error(`Unified diff contains no hunks for ${targetPath}`);
    }

    while (sourceCursor < sourceLines.length) {
      const remaining = sourceLines[sourceCursor];
      if (remaining !== undefined) {
        resultLines.push(remaining);
      }
      sourceCursor += 1;
    }

    if (newHeader === "/dev/null") {
      files.delete(targetPath);
    } else {
      const suffix = hasTrailingNewline || resultLines.length > 0 ? "\n" : "";
      files.set(targetPath, resultLines.join("\n") + suffix);
    }
  }
}

/**
 * Materializes repository snapshot, seller fix patch, and buyer test files
 * into an in-memory map of sanitized relative POSIX paths -> file contents.
 *
 * Buyer testFiles are written LAST so a seller's fixPatch cannot overwrite or
 * weaken the test suite being verified.
 */
export function materializeFiles(input: EvaluationInput): Map<string, string> {
  const files = new Map<string, string>();

  // 1. Repository snapshot.
  const snapshotMap = tryParseStringRecord(input.repositorySnapshot);
  if (snapshotMap !== null) {
    for (const [rawPath, content] of Object.entries(snapshotMap)) {
      files.set(sanitizeRelativePath(rawPath), content);
    }
  } else if (input.repositorySnapshot.length > 0) {
    files.set("solution.js", input.repositorySnapshot);
  }

  // 2. Seller fix patch (JSON file map, unified diff, or raw replacement).
  if (input.fixPatch.length > 0) {
    const patchMap = tryParseStringRecord(input.fixPatch);
    if (patchMap !== null) {
      for (const [rawPath, content] of Object.entries(patchMap)) {
        files.set(sanitizeRelativePath(rawPath), content);
      }
    } else if (isUnifiedDiff(input.fixPatch)) {
      applyUnifiedDiff(files, input.fixPatch);
    } else if (snapshotMap === null) {
      files.set("solution.js", input.fixPatch);
    } else {
      files.set("fix.patch", input.fixPatch);
    }
  }

  // 3. Buyer test files applied last to prevent seller tampering.
  input.testFiles.forEach((entry, index) => {
    for (const file of tryParseTestFileEntry(entry, index)) {
      files.set(file.path, file.content);
    }
  });

  return files;
}
