import { PrismaClient, type SandboxEvaluatorLike } from "@realm/domain";
import { createEvaluator } from "@realm/sandbox";

const globalForRealm = globalThis as unknown as {
  __realmPrisma?: PrismaClient;
  __realmEvaluator?: SandboxEvaluatorLike;
};

let prismaOverride: PrismaClient | undefined;
let evaluatorOverride: SandboxEvaluatorLike | undefined;

export function getPrisma(): PrismaClient {
  if (prismaOverride !== undefined) {
    return prismaOverride;
  }
  if (!globalForRealm.__realmPrisma) {
    globalForRealm.__realmPrisma = new PrismaClient();
  }
  return globalForRealm.__realmPrisma;
}

export function getEvaluator(): SandboxEvaluatorLike {
  if (evaluatorOverride !== undefined) {
    return evaluatorOverride;
  }
  if (!globalForRealm.__realmEvaluator) {
    globalForRealm.__realmEvaluator = createEvaluator();
  }
  return globalForRealm.__realmEvaluator;
}

/**
 * Allows contract tests to inject an isolated SQLite PrismaClient and
 * evaluator without mutating process-wide dev database state.
 */
export function setServerDepsForTest(deps: {
  prisma?: PrismaClient;
  evaluator?: SandboxEvaluatorLike;
}): void {
  prismaOverride = deps.prisma;
  evaluatorOverride = deps.evaluator;
}

export function resetServerDepsForTest(): void {
  prismaOverride = undefined;
  evaluatorOverride = undefined;
}
