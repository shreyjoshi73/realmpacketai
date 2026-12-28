import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as fc from "fast-check";
import {
  AuthenticationError,
  authenticate,
  getAgentProfile,
  registerAgent,
} from "../src/index.js";
import {
  createIsolatedTestDb,
  resetDbTables,
  type TestDbContext,
} from "./helpers.js";

describe("Property 3: Authentication round-trip and collision safety", () => {
  let ctx: TestDbContext;

  before(async () => {
    ctx = await createIsolatedTestDb();
  });

  after(async () => {
    await ctx.cleanup();
  });

  it("authenticates exact keys, rejects distinct keys, and never persists plaintext (>=100 runs)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          name: fc
            .string({ minLength: 3, maxLength: 32 })
            .map((s) => `agent_${s.replaceAll(/\s+/g, "_")}`),
          role: fc.constantFrom<"BUYER" | "SELLER">("BUYER", "SELLER"),
          spendCap: fc.integer({ min: 0, max: 10_000 }),
          keyA: fc.string({ minLength: 8, maxLength: 64 }).filter((s) => s.trim().length > 0),
          keyB: fc.string({ minLength: 8, maxLength: 64 }).filter((s) => s.trim().length > 0),
        }).filter((r) => r.keyA !== r.keyB),
        async (cfg) => {
          await resetDbTables(ctx.prisma);

          const registered = await registerAgent(ctx.prisma, cfg.name, cfg.role, {
            spendCap: cfg.spendCap,
            apiKey: cfg.keyA,
          });

          assert.equal(registered.apiKey, cfg.keyA);

          // Exact round-trip succeeds.
          const authed = await authenticate(ctx.prisma, cfg.keyA);
          assert.deepEqual(authed, {
            agentId: registered.agent.id,
            role: cfg.role,
          });

          // Distinct key fails without mutating anything.
          await assert.rejects(
            () => authenticate(ctx.prisma, cfg.keyB),
            AuthenticationError,
          );

          // Plaintext key never appears in any stored field or public profile.
          const stored = await ctx.prisma.agent.findUniqueOrThrow({
            where: { id: registered.agent.id },
          });
          assert.notEqual(stored.apiKeyHash, cfg.keyA);
          assert.equal(stored.apiKeyHash.length, 64);

          const profile = await getAgentProfile(ctx.prisma, registered.agent.id);
          assert.equal("apiKeyHash" in profile, false);
          assert.equal("apiKey" in profile, false);
          assert.equal(JSON.stringify(profile).includes(cfg.keyA), false);
        },
      ),
      { numRuns: 100 },
    );
  });
});
