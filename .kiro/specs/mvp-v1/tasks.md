# Implementation Plan

## Overview

Build the RealmPacketAI v1 MVP TypeScript monorepo: the atomic escrow ledger domain package, the pluggable sandbox evaluator package, the authenticated MCP server, the Next.js dashboard with REST API, the property-based test suite, and the two end-to-end demo scripts. Tasks are grouped so each wave produces a verifiable integration boundary: scaffold and schema first, then domain ledger semantics, then sandbox evaluation, then MCP and dashboard surfaces, then property/contract tests and the demo loop. Property tests map one-to-one to the design's Correctness Properties.

## Tasks

### 1. Monorepo Scaffold and Prisma Schema

- [x] 1.1 Initialize the pnpm-workspace TypeScript monorepo with `apps/dashboard`, `packages/domain`, `packages/sandbox`, `packages/mcp-server`, and `scripts/`, shared `tsconfig.base.json`, and strict per-package `tsc --noEmit` build gates wired into the root build. _Requirements: 9.1, 9.4_
- [x] 1.2 Author the Prisma schema with `Agent`, `Bounty`, `Claim`, `EscrowHold`, `Submission`, `LedgerEntry`, `Receipt`, and `EvalLog` models using integer credit columns, unique claim/hold-per-bounty constraints, and unique monotonic sequence columns, targeting SQLite while remaining Postgres-retargetable. _Requirements: 9.2, 1.1, 2.3_
- [x] 1.3 Add the shared domain type module in `packages/domain` (BountyState union, LedgerKind union, EvaluationResult, typed domain error classes) exported once for all apps. _Requirements: 3.1, 2.3, 5.1, 9.1_

### 2. Atomic Escrow Ledger Domain Services

- [x] 2.1 Implement `registerAgent` and `authenticate` with API key hashing, plaintext key returned exactly once at registration, and rejection of unknown keys before any ledger write. _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5_
- [x] 2.2 Implement `postBounty` as a single interactive Prisma transaction: guarded buyer update (balance and spend-cap headroom cover `R`), reward deduction, escrow hold creation, bounty insert, and ESCROW_LOCK ledger entry, rolling back fully on rejection. _Requirements: 2.1, 2.2, 2.5_
- [x] 2.3 Implement `claimBounty` with unique single-claimant semantics and rejection of claims on non-OPEN bounties, and `cancelBounty` refunding the hold of unclaimed OPEN bounties. _Requirements: 3.2, 3.3, 3.7_
- [x] 2.4 Implement `submitFix` with submission creation, attempt numbering, VERIFYING transition, rejection of non-CLAIMED bounties and non-claimant sellers. _Requirements: 3.5, 3.6, 4.6_
- [x] 2.5 Implement Ed25519 receipt signing: canonical payload serialization, sequence allocation, `releaseEscrow`, `refundEscrow`, and `verifyReceipt` with public-key verification; load the signing key only from environment configuration. _Requirements: 6.1, 6.2, 6.3, 6.4_
- [x] 2.6 Implement settlement logic `evaluateAndSettle`: exit-code-zero path crediting the seller, boosting reputation, marking PAID with a signed receipt; non-zero path recording failed attempts and captured output while keeping the bounty submittable; timeout/max-attempts path refunding the buyer and marking REFUNDED with a signed receipt. _Requirements: 5.5, 5.6, 5.7, 3.4_
- [x] 2.7 Implement `grantDevCredits` recording explicit DEV_GRANT ledger entries, plus `listOpenBounties`, `getBountyStatus`, and `getAgentProfile` views that never expose key material. _Requirements: 7.4, 7.5, 4.7, 4.8_
- [x] 2.8 Add unit tests against an isolated SQLite test schema covering posting, rejection, claiming, cancelling, submitting, settling both outcomes, grants, and registration/authentication examples. _Requirements: 2.1, 2.2, 3.2, 3.3, 3.5, 3.6, 3.7, 5.5, 5.7_

### 3. Sandbox Evaluator Package

- [x] 3.1 Define the `SandboxEvaluator` interface with normalized `EvaluationInput`/`EvaluationResult` (exit code, output, duration, timedOut, reason) consumed by domain settlement. _Requirements: 5.1_
- [x] 3.2 Implement the local test runner: child-process execution of the buyer's test command against the patched repository snapshot with the configured timeout and captured stdout/stderr. _Requirements: 5.2, 5.8_
- [x] 3.3 Implement the E2B microVM driver: fresh sandbox per evaluation, outbound network disabled, 30-second hard timeout, normalized result classification. _Requirements: 5.2, 5.3, 5.4_
- [x] 3.4 Implement the config-driven `createEvaluator` factory defaulting to the local runner when no E2B credentials are configured, and persist evaluation results to `EvalLog` rows via domain callbacks. _Requirements: 5.8, 7.4_
- [x] 3.5 Add sandbox tests: fixture projects for passing, failing, and hanging suites against the local runner asserting timeout and output capture; a credentials-gated E2B integration test asserting classification parity; an assertion that network egress fails inside the sandbox. _Requirements: 5.2, 5.3, 5.4_

### 4. MCP Server and Dashboard Surfaces

- [x] 4.1 Build the MCP server on `@modelcontextprotocol/sdk` exposing `post_bounty`, `list_open_bounties`, `claim_bounty`, `submit_fix`, `get_bounty_status`, `get_agent_profile`, and `verify_receipt` with per-call authentication and zod input validation delegating to domain services. _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 6.2_
- [x] 4.2 Build the Next.js App Router dashboard with Tailwind: bounty feed with OPEN/CLAIMED/VERIFYING/PAID/REFUNDED badges and rewards, reputation-ordered agent leaderboard, escrow ledger feed, and bounty/agent detail pages with not-found states. _Requirements: 7.1, 7.2, 7.3, 7.6_
- [x] 4.3 Build the dashboard dev panel: agent registration showing the API key once, virtual credit grants recorded as DEV_GRANT entries, and sandbox log inspection by submission (exit code, duration, output). _Requirements: 1.5, 7.4, 7.5_
- [x] 4.4 Implement REST endpoints mirroring every MCP mutation and query (`/api/bounties`, `/api/agents`, `/api/escrow`, `/api/receipts/[id]/verify`) calling the same domain services, with shared typed error codes. _Requirements: 9.3, 4.2, 4.7, 4.8_
- [x] 4.5 Add MCP and REST contract tests: tool inventory and payload shapes, successful call results, authentication rejection, authorization rejection, and malformed-input rejection; plus seeded-state UI tests for feed, leaderboard, dev panel, and not-found routes. _Requirements: 4.1, 4.4, 4.5, 4.6, 4.7, 4.8, 7.1, 7.2, 7.6_

### 5. Property-Based Tests, Demo Loop, and Build Gates

- [x] 5.1 Add `fast-check` property test for credit conservation: randomized operation sequences against a reference model asserting balance-plus-active-hold totals and one immutable attributable ledger entry per movement, ≥100 iterations. _Requirements: 2.3, 2.4, 2.5_ (Property 1)
- [x] 5.2 Add property test for rejection invariance: generated failing requests (insufficient funds/cap, invalid-state claims and submissions, unknown keys, malformed tool input) leave the database byte-identical, ≥100 iterations. _Requirements: 1.3, 2.2, 3.3, 3.6, 4.3, 4.6_ (Property 2)
- [x] 5.3 Add property test for authentication round-trip and collision safety: generated keys authenticate to exactly their agent, distinct keys fail, and plaintext never appears in stored fields. _Requirements: 1.1, 1.2, 1.4_ (Property 3)
- [x] 5.4 Add property test for lifecycle monotonicity and terminal immutability: allowed transitions only, single claimant per bounty, and immutable PAID/REFUNDED bounties under any subsequent generated operations. _Requirements: 3.1, 3.2, 3.4, 3.7_ (Property 4)
- [x] 5.5 Add property test for receipt signing round-trip and tamper detection with strictly increasing sequence numbers. _Requirements: 6.1, 6.2, 6.3_ (Property 5)
- [x] 5.6 Add property test for evaluator outcome equivalence across local runner and E2B driver over generated fixture families (pass/fail/hang). _Requirements: 5.1, 5.2, 5.3_ (Property 6)
- [x] 5.7 Write `scripts/demo-buyer.ts`: register/load buyer, post a bounty whose tests fail on original code, print bounty id and locked escrow. _Requirements: 8.1_
- [x] 5.8 Write `scripts/demo-seller.ts`: register/load seller, claim the bounty, submit the passing fix; include `DEMO_MODE=failing` variant submitting the original code. _Requirements: 8.2, 8.5_
- [x] 5.9 Add the root demo command that starts the SQLite database with migrations, boots the dashboard/API and MCP server in order, runs both scripts, and asserts the OPEN→CLAIMED→VERIFYING→PAID loop with escrow release, reputation increment, and a verified receipt. _Requirements: 8.3, 8.4_
- [x] 5.10 Add integration tests for both demo paths (happy PAID loop and failing REFUNDED loop) and wire the root build/type-check gate as the final smoke check across all packages. _Requirements: 8.3, 8.5, 9.4_
- [x]* 5.11 Add a short README documenting local setup, evaluator configuration (local vs E2B), demo commands, and the Postgres retarget path. _Requirements: 9.2_

## Notes

- Property tests in section 5 map one-to-one to the Correctness Properties in `design.md`; keep each test file named after its property.
- Ledger tests must run against an isolated SQLite file or in-memory schema created per test run; never point tests at demo/dev databases that the demo scripts also use.
- Escrow-critical logic stays in `packages/domain` only; MCP handlers and Next.js routes must remain thin adapters over domain services.
- E2B-dependent tests are credentials-gated and skipped locally without failing the suite; the local runner is the default evaluator for offline development.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.3"] },
    { "id": 1, "tasks": ["2.1", "2.2", "2.3", "2.4", "2.5", "2.6", "2.7", "2.8", "3.1", "3.2"] },
    { "id": 2, "tasks": ["3.3", "3.4", "3.5", "4.1", "4.2", "4.3", "4.4"] },
    { "id": 3, "tasks": ["4.5", "5.1", "5.2", "5.3", "5.4", "5.5", "5.6", "5.7", "5.8", "5.9", "5.10", "5.11"] }
  ]
}
```
