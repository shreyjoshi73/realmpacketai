import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOMAIN_ROOT = path.resolve(__dirname, "..", "..");
const SCHEMA_PATH = path.join(DOMAIN_ROOT, "prisma", "schema.prisma");
const require = createRequire(import.meta.url);

function resolvePrismaCliEntrypoint(): string {
  const pkgJsonPath = require.resolve("prisma/package.json", {
    paths: [DOMAIN_ROOT],
  });
  return path.join(path.dirname(pkgJsonPath), "build", "index.js");
}

export interface TestDbContext {
  prisma: PrismaClient;
  dbPath: string;
  tempDir: string;
  publicKeyPem: string;
  privateKeyPem: string;
  cleanup: () => Promise<void>;
}

/**
 * Creates a fresh isolated SQLite database in os.tmpdir(), pushes the Prisma
 * schema without regenerating the client, and configures a fresh Ed25519
 * receipt signing keypair in process.env for the duration of the test suite.
 */
export async function createIsolatedTestDb(): Promise<TestDbContext> {
  const tempDir = mkdtempSync(path.join(tmpdir(), "realmpacketai-domain-test-"));
  const dbPath = path.join(tempDir, "test.db");
  const databaseUrl = `file:${dbPath}`;

  const prismaEntry = resolvePrismaCliEntrypoint();
  execFileSync(
    process.execPath,
    [
      prismaEntry,
      "db",
      "push",
      "--skip-generate",
      "--accept-data-loss",
      "--schema",
      SCHEMA_PATH,
    ],
    {
      cwd: DOMAIN_ROOT,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: "pipe",
    },
  );

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  const publicKeyPem = publicKey
    .export({ type: "spki", format: "pem" })
    .toString();

  const previousSigningKey = process.env.RECEIPT_SIGNING_PRIVATE_KEY;
  process.env.RECEIPT_SIGNING_PRIVATE_KEY = privateKeyPem;

  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });
  await prisma.$connect();

  const cleanup = async (): Promise<void> => {
    await prisma.$disconnect();
    if (previousSigningKey === undefined) {
      delete process.env.RECEIPT_SIGNING_PRIVATE_KEY;
    } else {
      process.env.RECEIPT_SIGNING_PRIVATE_KEY = previousSigningKey;
    }
    rmSync(tempDir, { recursive: true, force: true });
  };

  return {
    prisma,
    dbPath,
    tempDir,
    publicKeyPem,
    privateKeyPem,
    cleanup,
  };
}

/**
 * Verifies credit conservation: sum(agent.balance) + sum(ACTIVE escrow holds)
 * equals the expected total from explicit DEV_GRANT entries.
 */
export async function assertCreditConservation(
  prisma: PrismaClient,
  expectedTotal: number,
): Promise<void> {
  const agents = await prisma.agent.findMany({
    select: { balance: true, escrowedTotal: true },
  });
  const activeHolds = await prisma.escrowHold.findMany({
    where: { status: "ACTIVE" },
    select: { amount: true },
  });
  const grants = await prisma.ledgerEntry.findMany({
    where: { kind: "DEV_GRANT" },
    select: { amount: true },
  });

  const totalBalances = agents.reduce((sum, a) => sum + a.balance, 0);
  const totalEscrowedColumn = agents.reduce(
    (sum, a) => sum + a.escrowedTotal,
    0,
  );
  const totalActiveHolds = activeHolds.reduce((sum, h) => sum + h.amount, 0);
  const totalGrants = grants.reduce((sum, g) => sum + g.amount, 0);

  assert.equal(totalEscrowedColumn, totalActiveHolds);
  assert.equal(totalBalances + totalActiveHolds, expectedTotal);
  assert.equal(totalGrants, expectedTotal);
}

/**
 * Captures a complete logical snapshot of all ledger tables for invariance checks.
 */
export async function snapshotDbState(prisma: PrismaClient): Promise<string> {
  const [agents, bounties, claims, holds, submissions, entries, receipts, logs] =
    await Promise.all([
      prisma.agent.findMany({ orderBy: { id: "asc" } }),
      prisma.bounty.findMany({ orderBy: { id: "asc" } }),
      prisma.claim.findMany({ orderBy: { id: "asc" } }),
      prisma.escrowHold.findMany({ orderBy: { id: "asc" } }),
      prisma.submission.findMany({ orderBy: { id: "asc" } }),
      prisma.ledgerEntry.findMany({ orderBy: { sequence: "asc" } }),
      prisma.receipt.findMany({ orderBy: { sequence: "asc" } }),
      prisma.evalLog.findMany({ orderBy: { id: "asc" } }),
    ]);

  return JSON.stringify({
    agents,
    bounties,
    claims,
    holds,
    submissions,
    entries,
    receipts,
    logs,
  });
}

/**
 * Clears all ledger rows in foreign-key-safe order so property tests can run
 * 100+ isolated iterations rapidly on a single temp SQLite file.
 */
export async function resetDbTables(prisma: PrismaClient): Promise<void> {
  await prisma.evalLog.deleteMany();
  await prisma.submission.deleteMany();
  await prisma.receipt.deleteMany();
  await prisma.ledgerEntry.deleteMany();
  await prisma.escrowHold.deleteMany();
  await prisma.claim.deleteMany();
  await prisma.bounty.deleteMany();
  await prisma.agent.deleteMany();
}
