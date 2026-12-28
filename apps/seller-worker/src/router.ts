export type SpecialistId = "node-ts-fixer" | "python-pytest-fixer";

export interface SpecialistBot {
  id: SpecialistId;
  label: string;
  apiKey: string;
  /** Command tokens handled by this specialist (matched case-insensitively). */
  commandTokens: readonly string[];
}

export interface SpecialistMatch {
  specialist: SpecialistBot;
  fallback: boolean;
}

const NODE_COMMAND_TOKENS = [
  "node",
  "npm",
  "pnpm",
  "npx",
  "tsx",
  "vitest",
  "jest",
] as const;

const PYTHON_COMMAND_TOKENS = ["python", "python3", "pytest"] as const;

/**
 * Loads configured house specialist seller bots from environment variables.
 * Never logs or exposes API key values in error messages.
 */
export function loadSpecialistsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SpecialistBot[] {
  const specialists: SpecialistBot[] = [];

  const nodeKey = env.SELLER_NODE_API_KEY?.trim();
  if (nodeKey) {
    specialists.push({
      id: "node-ts-fixer",
      label: "Node/TS Fixer",
      apiKey: nodeKey,
      commandTokens: NODE_COMMAND_TOKENS,
    });
  }

  const pythonKey = env.SELLER_PYTHON_API_KEY?.trim();
  if (pythonKey) {
    specialists.push({
      id: "python-pytest-fixer",
      label: "Python/Pytest Fixer",
      apiKey: pythonKey,
      commandTokens: PYTHON_COMMAND_TOKENS,
    });
  }

  return specialists;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractLeadingExecutable(testCommand: string): string | null {
  const trimmed = testCommand.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const firstToken = trimmed.split(/\s+/)[0];
  if (!firstToken) {
    return null;
  }
  // Strip any surrounding quotes and directory prefix (e.g. /usr/bin/python3 or ./node_modules/.bin/vitest).
  const unquoted = firstToken.replace(/^['"]|['"]$/g, "");
  const segments = unquoted.split(/[\\/]/);
  const basename = (segments[segments.length - 1] ?? unquoted).toLowerCase();
  return basename.replace(/\.(exe|cmd|bat|ps1)$/i, "");
}

function matchesToken(command: string, token: string): boolean {
  const pattern = new RegExp(`(?:^|[\\s;&|()])${escapeRegExp(token)}(?:$|[\\s;&|()])`, "i");
  return pattern.test(command);
}

/**
 * Routes a bounty's testCommand to the best matching specialist bot.
 * Checks the leading executable first so filenames containing another runtime
 * keyword (e.g. `python3 test_node_parser.py`) do not misroute.
 * Falls back to the sole configured specialist when only one bot key is set.
 */
export function matchSpecialist(
  testCommand: string,
  specialists: readonly SpecialistBot[],
): SpecialistMatch | null {
  if (specialists.length === 0) {
    return null;
  }

  const normalizedCommand = testCommand.trim().toLowerCase();
  const executable = extractLeadingExecutable(normalizedCommand);

  if (executable !== null) {
    // 1. Exact leading executable match (e.g. `node`, `pnpm`, `pytest`, `python3`).
    for (const specialist of specialists) {
      if (specialist.commandTokens.includes(executable)) {
        return { specialist, fallback: false };
      }
    }
    // 2. Prefix match for versioned binaries like `python3.12`.
    if (/^python\d/.test(executable)) {
      const py = specialists.find((s) => s.id === "python-pytest-fixer");
      if (py) {
        return { specialist: py, fallback: false };
      }
    }
  }

  // 3. Compound commands (e.g. `cd app && vitest run` or `FOO=1 pytest -q`).
  for (const specialist of specialists) {
    if (specialist.commandTokens.some((token) => matchesToken(normalizedCommand, token))) {
      return { specialist, fallback: false };
    }
  }

  // 4. Fallback if only one specialist bot is configured.
  if (specialists.length === 1) {
    const only = specialists[0];
    if (only) {
      return { specialist: only, fallback: true };
    }
  }

  return null;
}
