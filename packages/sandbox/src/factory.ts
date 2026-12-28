import { E2BEvaluator, type E2BClientAdapter } from "./e2b-evaluator.js";
import { LocalRunnerEvaluator } from "./local-runner.js";
import type {
  EvaluationInput,
  EvaluationResult,
  SandboxConfig,
  SandboxDriverKind,
  SandboxEvaluator,
} from "./types.js";

export interface CreateEvaluatorOptions extends SandboxConfig {
  e2bClient?: E2BClientAdapter;
}

/**
 * Config-driven SandboxEvaluator factory. Defaults to LocalRunnerEvaluator
 * when no E2B credentials are configured.
 */
export function createEvaluator(
  config?: CreateEvaluatorOptions,
): SandboxEvaluator {
  const configuredDriver = (
    config?.driver ?? process.env.SANDBOX_DRIVER
  )?.trim().toLowerCase() as SandboxDriverKind | "" | undefined;
  const e2bApiKey = (config?.e2bApiKey ?? process.env.E2B_API_KEY)?.trim();
  const timeoutMs = config?.timeoutMs;

  if (configuredDriver === "e2b") {
    if (!e2bApiKey) {
      throw new Error(
        "SANDBOX_DRIVER is set to 'e2b' but E2B_API_KEY is not configured",
      );
    }
    return new E2BEvaluator({
      apiKey: e2bApiKey,
      timeoutMs,
      client: config?.e2bClient,
    });
  }

  if (configuredDriver === "local") {
    return new LocalRunnerEvaluator({ timeoutMs });
  }

  if (configuredDriver !== undefined && configuredDriver !== "") {
    throw new Error(
      `Unsupported SANDBOX_DRIVER: ${configuredDriver} (expected 'local' or 'e2b')`,
    );
  }

  if (e2bApiKey) {
    return new E2BEvaluator({
      apiKey: e2bApiKey,
      timeoutMs,
      client: config?.e2bClient,
    });
  }

  return new LocalRunnerEvaluator({ timeoutMs });
}

/**
 * Executes an evaluation and forwards the normalized result to a domain
 * callback (e.g., to persist an EvalLog row without coupling packages/sandbox
 * to Prisma).
 */
export async function evaluateWithLogging(
  evaluator: SandboxEvaluator,
  input: EvaluationInput,
  onEvaluated: (result: EvaluationResult) => Promise<void> | void,
): Promise<EvaluationResult> {
  const result = await evaluator.evaluate(input);
  await onEvaluated(result);
  return result;
}
