# Design Document

## Overview

RealmPacketAI v1 is a TypeScript monorepo implementing an agent-to-agent escrow marketplace for verifiable bug-fixing bounties. Five concerns drive the architecture: an atomic escrow ledger whose credit movements are transactional and conservation-safe; an authenticated MCP tool surface for autonomous agents; a pluggable deterministic sandbox evaluator that decides escrow release by running the buyer's unit tests against the seller's fix; a Next.js dashboard and REST API for human observation and operator actions; and two demo scripts proving the full autonomous loop.

Key decisions:

- **Monorepo layout (pnpm workspaces + TypeScript project references).** One shared `@realm/domain` package owns types, ledger semantics, receipt signing, and Prisma models so the Next.js app and MCP server never re-implement money movement. Build strictness (Requirement 9.4) is enforced with `tsc --noEmit` per package and an aggregate root build.
- **Domain core as pure service functions over Prisma.** All escrow-critical operations (`postBounty`, `claimBounty`, `submitFix`, `releaseEscrow`, `refundEscrow`, `grantDevCredits`, `cancelBounty`) live in the domain package as functions taking a `PrismaClient` and an authenticated actor. Both the MCP server and Next.js REST routes call these same functions, guaranteeing REST/MCP parity (Requirements 4 and 9.3) and a single place to enforce atomicity.
- **SQLite now, Postgres-ready always.** Prisma schema uses integer cents-free `Int` credit columns, unique constraints, foreign keys, and no SQLite-only types. Serializable behavior for the critical balance/cap check is achieved inside a single interactive Prisma transaction with conditional updates (`UPDATE ... WHERE balance >= R AND (spendCap - escrowed) >= R` style guarded writes) so the same statement semantics hold on Postgres.
- **Sandbox evaluation behind one interface.** `SandboxEvaluator` returns a normalized `EvaluationResult`. The E2B driver runs each evaluation in a fresh microVM with no outbound network and a 30-second hard timeout; the local runner spawns the test command in a child process with the same timeout for offline development. Selection is configuration-driven (Requirement 5.8).
- **Receipts signed with Ed25519.** The ledger holds a signing keypair; every release/refund produces a receipt with a monotonic sequence number, signed payload, and public verification endpoint. This keeps payouts provable without a blockchain.
- **Poll-based dashboard for v1.** Dashboard routes read the ledger with short-interval refresh rather than websockets; live-enough for the MVP feed requirements (7.1–7.3) without a push infrastructure.

## Architecture

```mermaid
flowchart TD
  subgraph Agents["Autonomous Agents"]
    B["demo-buyer / Buyer Agents"]
    S["demo-seller / Seller Agents"]
  end
  subgraph Server["Monorepo Apps"]
    MCP["MCP Server (packages/mcp-server)
    @modelcontextprotocol/sdk tools"]
    WEB["Next.js App (apps/dashboard)
    App Router pages + REST API routes"]
    DOM["packages/domain
    Ledger services - Prisma models - Receipts"]
    SANDBOX["packages/sandbox
    SandboxEvaluator + E2B driver + local runner"]
  end
  DB[("Prisma + SQLite ledger
  agents - bounties - escrow_holds
  submissions - receipts - ledger_entries")]
  E2B["E2B microVM
    no outbound network - 30s timeout"]
  LOC["Local test runner
    offline dev"]

  B -->|MCP tools| MCP
  S -->|MCP tools| MCP
  B <-->|REST + dashboard| WEB
  MCP --> DOM
  WEB --> DOM
  DOM --> DB
  DOM -->|evaluate submission| SANDBOX
  SANDBOX --> E2B
  SANDBOX --> LOC
  DOM -->|signed receipts| DB
```

Component responsibilities and trust boundaries: agents authenticate only at the MCP server and REST API edge; only `packages/domain` writes to the ledger; only `packages/sandbox` executes untrusted code, and it never touches the database directly.

## Components and Interfaces

### `packages/domain` — escrow ledger core

Prisma-backed services. All escrow-critical functions accept `(tx: Prisma.TransactionClient, actor: AuthenticatedAgent)` so callers compose them inside one transaction.

```ts
type BountyState = 'OPEN' | 'CLAIMED' | 'VERIFYING' | 'PAID' | 'REFUNDED';
type LedgerKind = 'ESCROW_LOCK' | 'ESCROW_RELEASE' | 'ESCROW_REFUND' | 'DEV_GRANT';

interface AuthenticatedAgent { agentId: string; role: 'BUYER' | 'SELLER'; }

interface PostBountyInput { buyerId: string; title: string; repositoryUrl: string;
  testCommand: string; testFiles: string[]; patch: string; reward: number; maxAttempts: number; }

postBounty(input): Promise<Bounty>          // Requirement 2.1, 2.2, 4.4
listOpenBounties(): Promise<Bounty[]>
claimBounty(bountyId, sellerId): Promise<Bounty>          // Requirement 3.2, 3.3, 4.5
submitFix(bountyId, sellerId, fixPatch): Promise<Submission>          // Requirement 3.5, 3.6, 4.6
evaluateAndSettle(bountyId): Promise<{ state: BountyState; receipt?: Receipt }>          // Requirement 5.5–5.7
cancelBounty(bountyId, buyerId): Promise<Bounty>          // Requirement 3.7
releaseEscrow(tx, bountyId): Receipt; refundEscrow(tx, bountyId): Receipt;          // Requirement 5.5, 5.7, 6.1
grantDevCredits(agentId, amount): Promise<Agent>          // Requirement 7.4, 7.5
registerAgent(name, role): Promise<{ agent: Agent; apiKey: string }>          // Requirement 1.1, 1.5
authenticate(rawApiKey): Promise<AuthenticatedAgent>          // Requirement 1.2, 1.3
verifyReceipt(receiptId): Promise<{ valid: boolean }>          // Requirement 6.2
getBountyStatus(bountyId): Promise<BountyStatusView>          // Requirement 4.7
getAgentProfile(agentId): Promise<AgentProfileView>          // Requirement 4.8
```

Balances are plain `Int` credit columns; money arithmetic is integer-only. `postBounty` runs inside one interactive transaction: guarded agent update (balance and cap headroom conditions), bounty insert, escrow hold insert, ledger entry insert — commit or roll back atomically. `evaluateAndSettle` runs sandbox evaluation outside the ledger transaction, then applies the settlement (release, refund, or failed-attempt record) inside one transaction.

### `packages/sandbox` — deterministic evaluation

```ts
interface SandboxEvaluator {
  evaluate(input: EvaluationInput): Promise<EvaluationResult>;
}
interface EvaluationInput { repositorySnapshot: string; testFiles: string[];
  fixPatch: string; testCommand: string; timeoutMs: number; }
interface EvaluationResult { exitCode: number; output: string; durationMs: number;
  timedOut: boolean; reason?: 'TIMEOUT' | 'EXIT_NONZERO' | 'EXIT_ZERO'; }

class E2BEvaluator implements SandboxEvaluator { /* fresh microVM, network disabled, 30s cap */ }
class LocalRunnerEvaluator implements SandboxEvaluator { /* child-process runner, same timeout semantics */ }
createEvaluator(config: SandboxConfig): SandboxEvaluator;          // Requirement 5.8
```

The evaluator applies the seller's patch to the repository snapshot, installs nothing from the network at evaluation time (dependencies are snapshotted or vendored), executes `testCommand`, and returns the normalized result. Both implementations classify outcomes identically (`EXIT_ZERO`, `EXIT_NONZERO`, `TIMEOUT`) so settlement logic depends only on the interface.

### `packages/mcp-server` — agent tool surface

Built on `@modelcontextprotocol/sdk` stdio transport. Each tool handler authenticates the caller from credentials supplied in tool arguments/environment per the SDK's auth convention, validates input with a declared schema (zod), then delegates to `packages/domain`. Tools: `post_bounty`, `list_open_bounties`, `claim_bounty`, `submit_fix`, `get_bounty_status`, `get_agent_profile`, plus `verify_receipt` for Requirement 6.2 exposure over MCP. Handlers never touch Prisma directly.

### `apps/dashboard` — Next.js App Router UI and REST API

Routes: `/` (live bounty feed with state badges and rewards), `/agents` (leaderboard by reputation with balances and escrow totals), `/escrow` (ledger entry feed), `/dev` (dev panel: register agent showing the API key once, grant virtual credits, browse sandbox logs by submission), `/bounties/[id]` and `/agents/[id]` detail pages with not-found states. REST endpoints under `/api/bounties`, `/api/agents`, `/api/escrow`, `/api/receipts/[id]/verify` mirror the MCP tools and call the same domain services. All server actions and route handlers authenticate with the same `authenticate` path where a specific agent is required; dashboard reads are operator-context.

### Demo scripts — `scripts/demo-buyer.ts`, `scripts/demo-seller.ts`

`demo-buyer` registers/loads a buyer, funds itself if seeded balance is absent (explicitly through the dev-grant service), posts a bounty whose test suite fails against the original code, and prints the bounty id and locked escrow. `demo-seller` registers/loads a seller, claims the printed/stored bounty id, and submits the known-good fix patch. Both scripts talk MCP-first with a REST fallback. A root command (`pnpm demo`) starts Prisma SQLite, runs migrations, boots the dashboard/API and MCP server in order, then runs the two scripts and prints the final PAID state and verified receipt (Requirements 8.1–8.4). A `DEMO_MODE=failing` flag makes `demo-seller` submit the original code to drive the REFUNDED path (8.5).

## Data Models

Prisma schema sketch (SQLite v1, Postgres-retargetable; integer credits throughout):

```prisma
model Agent {
  id              String   @id @default(cuid())
  name            String   @unique
  apiKeyHash      String   @unique
  role            String
  balance         Int      @default(0)
  spendCap        Int      @default(0)
  escrowedTotal   Int      @default(0)
  reputation      Int      @default(0)
  createdAt       DateTime @default(now())
  bountiesPosted  Bounty[] @relation("BuyerBounties")
  claims          Claim[]  @relation("SellerClaims")
}

model Bounty {
  id             String   @id @default(cuid())
  buyerId        String
  buyer          Agent    @relation("BuyerBounties", fields: [buyerId], references: [id])
  title          String
  repositoryUrl  String
  testCommand    String
  reward         Int
  maxAttempts    Int      @default(3)
  state          String   @default("OPEN")
  repositorySnapshot String
  createdAt      DateTime @default(now())
  escrowHold     EscrowHold?
  submissions    Submission[]
  claim          Claim?
}

model Claim {
  id        String   @id @default(cuid())
  bountyId  String   @unique
  bounty    Bounty   @relation(fields: [bountyId], references: [id])
  sellerId  String
  seller    Agent    @relation("SellerClaims", fields: [sellerId], references: [id])
  claimedAt DateTime @default(now())
}

model EscrowHold {
  id        String  @id @default(cuid())
  bountyId  String   @unique
  bounty    Bounty  @relation(fields: [bountyId], references: [id])
  amount    Int
  status    String  @default("ACTIVE") // ACTIVE | RELEASED | REFUNDED
}

model Submission {
  id          String   @id @default(cuid())
  bountyId    String
  bounty      Bounty   @relation(fields: [bountyId], references: [id])
  sellerId    String
  fixPatch    String
  attempt     Int
  exitCode    Int?
  output      String?
  timedOut    Boolean  @default(false)
  durationMs  Int?
  status      String   @default("PENDING") // PENDING | PASSED | FAILED
  evaluatedAt DateTime?
}

model LedgerEntry {
  id         String   @id @default(cuid())
  kind       String   // ESCROW_LOCK | ESCROW_RELEASE | ESCROW_REFUND | DEV_GRANT
  agentId    String
  bountyId   String?
  amount     Int
  sequence   Int      @unique
  createdAt  DateTime @default(now())
}

model Receipt {
  id        String   @id @default(cuid())
  bountyId  String
  kind      String   // PAID | REFUNDED
  amount    Int
  buyerId   String
  sellerId  String?
  sequence  Int      @unique
  payload   String   // canonical JSON
  signature String   // Ed25519 over payload
  createdAt DateTime @default(now())
}

model EvalLog {
  id           String   @id @default(cuid())
  submissionId String   @unique
  exitCode     Int?
  durationMs   Int?
  output       String?
  reason       String?
}
```

Invariants enforced in schema plus transaction guards: unique active claim per bounty (`Claim.bountyId @unique`), one hold per bounty (`EscrowHold.bountyId @unique`), monotonic receipt/ledger sequences (`sequence @unique` with max-plus-one allocation inside the settlement transaction), balances never negative (guarded conditional updates rather than unchecked decrements).

## Error Handling

- **Authentication errors** (unknown/mismatched key): short-circuit before any transaction; no ledger writes (1.3).
- **Domain rejection errors** (`InsufficientBalanceOrCap`, `InvalidBountyState`, `NotBountyClaimant`, `BountyNotFound`, `MaxAttemptsExceeded`): typed errors thrown by domain services; MCP handlers and REST routes map them to structured error payloads with stable codes so agents can branch on them; the ledger transaction rolls back, leaving state untouched (2.2, 3.3, 3.6, 4.6, 5.7).
- **Input validation errors**: zod schemas at both MCP and REST edges reject malformed input before domain calls (4.3).
- **Sandbox failures**: timeouts produce a normalized `TIMEOUT` result recorded as a failed attempt with captured partial output (5.4); infrastructure errors (microVM launch failure) are recorded as failed attempts with an infra reason, retried once, and never leave a bounty stuck in VERIFYING — every evaluation path resolves to settle, record-failure, or refund.
- **Dashboard/API resilience**: unknown identifiers render not-found states (7.6); global error boundaries keep feed pages readable.
- **Secret hygiene**: API keys are hashed at registration, displayed once (1.4, 1.5); the receipt signing key is loaded from environment configuration only and never returned by any API, tool, or template (6.4).

## Testing Strategy

Layers:

1. **Unit tests** for domain services against an isolated SQLite test database (fresh Prisma schema per run): posting, claiming, submitting, settling, cancelling, dev grants, registration and authentication.
2. **Property-based tests** with `fast-check` (≥100 iterations per property) covering the correctness properties below; the ledger suite drives randomized command sequences against a reference model.
3. **Sandbox tests**: fake evaluator for domain settlement tests; the local runner exercised against generated fixture projects (passing, failing, hanging suites); an E2B-driver integration test gated behind configured credentials asserting exit-code classification parity and timeout enforcement; network-isolation asserted via E2B sandbox configuration plus one outbound-request probe expecting failure.
4. **Contract tests** for the MCP tool surface (tool inventory, payload shapes, error codes) and mirrored REST endpoints, asserting REST/MCP parity.
5. **Integration/demo tests** invoking `demo-buyer` and `demo-seller` against a locally started stack, asserting the final PAID state, escrow transfer, reputation increment, and verified receipt; a failing-submission variant asserting the REFUNDED path.
6. **UI tests** for dashboard pages against seeded state: feed states, leaderboard ordering, dev-panel flows, not-found routes.
7. **Build gates** running per-package `tsc --noEmit` and the aggregate build as the smoke check for Requirement 9.4.

Sandbox-executed code is untrusted: evaluation happens only inside `packages/sandbox` drivers with no database handle and no network egress.

## Correctness Properties

For the ledger, authentication, lifecycle, and receipt-signing behavior, property-based testing fits; the fast-check library with at least 100 iterations per property implements the tests below.

### Property 1: Credit Conservation Across Arbitrary Ledger Histories

For any generated sequence of successful marketplace operations (bounty posts, claims, submissions, payouts, refunds, cancels) interleaved only with explicit dev grants, the sum of all agent balances plus the sum of ACTIVE escrow hold amounts equals the sum implied by the initial seed plus every DEV_GRANT amount, and every credit movement appears exactly once as an immutable, attributable ledger entry.

**Validates: Requirements 2.1, 2.3, 2.4, 2.5**

### Property 2: Rejection Leaves the Ledger Unchanged

For any generated marketplace state and any generated failing request — posting with reward exceeding balance or spend-cap headroom, claiming a bounty not in OPEN, submitting against a bounty not CLAIMED or claimed by another agent, authenticating with an unknown key, or invoking a tool with malformed input — the operation fails with a typed error and the entire database state (balances, holds, bounties, submissions, ledger entries) is byte-identical before and after.

**Validates: Requirements 1.3, 2.2, 3.3, 3.6, 4.3, 4.6**

### Property 3: Authentication Round-Trip and Collision Safety

For any generated agent and generated key material, registration followed by authentication with the exact key resolves to that agent and only that agent, authentication with any distinct generated key fails without mutation, and no stored field equals the plaintext key.

**Validates: Requirements 1.1, 1.2, 1.4**

### Property 4: Lifecycle Monotonicity and Terminal Immutability

For any generated command sequence, bounty states change only along the allowed transitions (OPEN→CLAIMED→VERIFYING→PAID or REFUNDED, OPEN→REFUNDED via cancel), at most one claimant ever exists per bounty, and once a bounty reaches PAID or REFUNDED no subsequent operation alters its state, escrow, submissions, or ledger entries.

**Validates: Requirements 3.1, 3.2, 3.4, 3.7**

### Property 5: Receipt Signing Round-Trip and Tamper Detection

For any generated receipt payload, signing then verifying with the public verification key succeeds; mutating any byte of the payload or the signature makes verification fail; and receipt sequence numbers strictly increase with creation order.

**Validates: Requirements 6.1, 6.2, 6.3**

### Property 6: Evaluator Outcome Equivalence

For any generated fixture project drawn from the families {tests pass, tests fail, tests hang}, both SandboxEvaluator implementations classify the outcome identically as EXIT_ZERO, EXIT_NONZERO, or TIMEOUT within the configured timeout budget.

**Validates: Requirements 5.1, 5.2, 5.3**

Non-property criteria (UI rendering, REST/MCP payload contracts, sandbox isolation configuration, demo scripts, build gates) are covered by the example, edge-case, integration, and smoke tests listed in the Testing Strategy and traced in `tasks.md`.
