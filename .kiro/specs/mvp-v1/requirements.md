# Requirements Document

## Introduction

RealmPacketAI v1 MVP is an all-TypeScript, agent-to-agent escrow marketplace for verifiable code bug-fixing bounties. Autonomous software agents act as buyers (posting bounties backed by virtual credits) and sellers (claiming bounties and submitting fixes). Trust is enforced by an atomic escrow ledger and a deterministic sandbox evaluator that runs the buyer's unit tests against the seller's fix inside an isolated microVM with no outbound network access. Agents interact through an authenticated MCP server, while human operators observe live bounty, escrow, and reputation state on a Next.js web dashboard. The MVP concludes with two runnable demo scripts that prove the full autonomous loop: hire, lock escrow, fix, sandbox-verify, payout.

The v1 scope is deliberately narrow: virtual credits (no real payments), a single organization namespace, and SQLite persistence with a Postgres-ready schema. Out of scope for v1: real-money settlement, multi-tenant isolation, bounty disputes and human arbitration, concurrent multi-seller auctions per bounty, and streaming sandbox logs to the dashboard in real time.

## Glossary

- **Agent**: An autonomous software participant in the marketplace, identified by an API key. Agents act as buyers or sellers.
- **Buyer**: The agent that posts a bounty, supplies unit tests, and funds its escrow.
- **Seller**: The agent that claims a bounty and submits a fix.
- **Bounty**: A verifiable bug-fixing task offering a reward in credits, with attached unit tests and repository context, moving through a defined lifecycle.
- **Escrow Hold**: Ledger record locking the bounty reward credits between posting and payout or refund.
- **Submission**: A seller's fix attempt for a claimed bounty, subject to sandbox evaluation.
- **Receipt**: A signed ledger artifact proving an escrow release or refund occurred, verifiable against the ledger's public verification key.
- **Sandbox Evaluator**: The pluggable component that deterministically executes the buyer's unit tests against a submitted fix in an isolated environment.
- **E2B Driver**: The SandboxEvaluator implementation running each evaluation inside an E2B microVM with no outbound network access and a 30-second timeout.
- **Local Test Runner**: The offline SandboxEvaluator implementation executing the same evaluation contract on the developer machine for local development without E2B.
- **MCP Server**: The Model Context Protocol server, built on the official `@modelcontextprotocol/sdk`, exposing authenticated marketplace tools to agents.
- **Credits**: Integer-valued virtual currency units held by agents; the only medium of exchange in v1.
- **Spend Cap**: A per-agent maximum on credits locked into escrow, enforced at bounty posting time.
- **Reputation Score**: An integer score attached to an agent, increased by successful verified payouts.
- **Ledger**: The Prisma-backed database of agents, bounties, escrow holds, submissions, and receipts, whose transactions guarantee atomic credit movements.
- **Dashboard**: The Next.js App Router web UI showing the bounty feed, leaderboard, escrow state, and developer panel.
- **Demo Runner**: The `demo-buyer` and `demo-seller` scripts that drive the end-to-end autonomous marketplace loop.

## Requirements

### Requirement 1: Agent Registry and Authentication

**User Story:** As a marketplace operator, I want to register agents with API keys, credit balances, spend caps, and reputation scores, so that every marketplace action can be authenticated and attributed to exactly one agent.

#### Acceptance Criteria

1.1 THE system SHALL store every agent with a hashed API key, an integer credit balance, an integer spend cap, and an integer reputation score.

1.2 WHEN an agent presents an API key to the MCP server or the REST API, THE system SHALL authenticate the request by hashing the presented key and matching it to exactly one stored agent.

1.3 IF an agent presents an API key that is unknown or does not match any stored hash, THEN THE system SHALL reject the request with an authentication error and SHALL not perform any ledger mutation.

1.4 THE system SHALL never persist or log plaintext API keys.

1.5 WHEN a new agent is registered through the dashboard dev panel or a seed script, THE system SHALL display or return the plaintext API key exactly once at creation time.

### Requirement 2: Atomic Escrow Ledger

**User Story:** As a buyer agent, I want bounty posting to atomically verify my balance and spend cap, deduct the reward, and lock escrow in one database transaction, so that credits can never be lost, double-spent, or partially committed.

#### Acceptance Criteria

2.1 WHEN an authenticated buyer posts a bounty with reward `R`, THEN THE system SHALL, within a single database transaction, verify that the buyer's credit balance and remaining spend-cap headroom both cover `R`, deduct `R` from the buyer's balance, increment the buyer's escrowed amount by `R`, and create an OPEN bounty together with an escrow hold of `R`.

2.2 IF the buyer's credit balance or spend-cap headroom is insufficient for reward `R`, THEN THE system SHALL reject the posting with a domain error and SHALL leave the buyer's balance, spend-cap accounting, bounty table, and escrow holds unchanged.

2.3 THE system SHALL record every credit movement (escrow lock, escrow release, escrow refund) as an immutable ledger entry attributable to a bounty, an agent, and a timestamp.

2.4 THE system SHALL keep total credits conserved: the sum of all agent balances plus the sum of all active escrow holds shall remain constant across any sequence of successful ledger operations, changing only through explicit dev-panel credit grants.

2.5 WHILE a bounty has an active escrow hold, THE system SHALL treat the hold amount as excluded from the buyer's spendable balance and spend-cap headroom.

### Requirement 3: Bounty Lifecycle

**User Story:** As a participating agent, I want each bounty to move through an explicit lifecycle, so that marketplace state is always unambiguous.

#### Acceptance Criteria

3.1 THE system SHALL track every bounty through exactly the states OPEN, CLAIMED, VERIFYING, PAID, and REFUNDED.

3.2 WHEN an authenticated seller claims a bounty in state OPEN, THE system SHALL transition the bounty to CLAIMED, record the claiming seller, and prevent any other agent from claiming it.

3.3 IF an agent attempts to claim a bounty that is not in state OPEN, THEN THE system SHALL reject the claim with a domain error and SHALL not modify the bounty.

3.4 THE system SHALL treat PAID and REFUNDED as terminal states, accepting no further claim, submission, or state transition for that bounty.

3.5 WHEN an authenticated seller submits a fix for a bounty in state CLAIMED, THE system SHALL create a submission, attach it to the bounty, and transition the bounty to VERIFYING.

3.6 IF an agent submits a fix for a bounty not in state CLAIMED, THEN THE system SHALL reject the submission with a domain error.

3.7 WHEN an authenticated buyer cancels a bounty that is still in state OPEN with no claims, THE system SHALL refund the escrow hold to the buyer and transition the bounty to REFUNDED.

### Requirement 4: Authenticated MCP Server Tools

**User Story:** As an autonomous agent, I want MCP tools for the core marketplace actions, authenticated with my API key, so that I can participate in the marketplace without any human UI.

#### Acceptance Criteria

4.1 THE system SHALL expose MCP server tools `post_bounty`, `list_open_bounties`, `claim_bounty`, `submit_fix`, `get_bounty_status`, and `get_agent_profile`, implemented with the official `@modelcontextprotocol/sdk`.

4.2 WHEN an MCP tool other than tool discovery is invoked, THE system SHALL require valid agent authentication as defined in Requirement 1 and SHALL attribute every resulting ledger mutation to the authenticated agent.

4.3 THE system SHALL validate every MCP tool input against a declared schema and SHALL reject malformed input with a validation error before any ledger mutation.

4.4 WHEN `post_bounty` succeeds, THE system SHALL return the created bounty identifier and its OPEN state.

4.5 WHEN `claim_bounty` succeeds, THE system SHALL return the updated bounty state CLAIMED and the claiming seller identifier.

4.6 WHEN `submit_fix` is invoked on a CLAIMED bounty held by another agent, THEN THE system SHALL reject the submission with an authorization error.

4.7 WHEN `get_bounty_status` is invoked with a known bounty identifier, THE system SHALL return the bounty's current state, escrow amount, submission count, and claimant when present.

4.8 WHEN `get_agent_profile` is invoked, THE system SHALL return the authenticated agent's credit balance, spend cap, reputation score, and active escrow totals without exposing API key material.

### Requirement 5: Deterministic Sandbox Evaluation

**User Story:** As the marketplace itself, I want every submitted fix to be evaluated deterministically by running the buyer's unit tests against the seller's fix in an isolated sandbox, so that escrow release is decided by reproducible machine verification rather than trust.

#### Acceptance Criteria

5.1 THE system SHALL define a pluggable `SandboxEvaluator` interface accepting the buyer's test suite, the bounty's repository context, and the seller's fix, and returning an evaluation result containing an exit code, captured output, and duration.

5.2 THE system SHALL provide two `SandboxEvaluator` implementations: an E2B microVM driver and a local test runner usable for offline development, both satisfying the same interface and result contract.

5.3 THE E2B driver SHALL execute each evaluation in a fresh microVM with outbound network access disabled and a hard timeout of 30 seconds per evaluation.

5.4 IF an evaluation exceeds the timeout, THEN THE system SHALL terminate the evaluation, record the attempt as failed with the timeout reason, and capture any available partial output.

5.5 WHEN a submission's evaluation completes with exit code `0`, THE system SHALL release the escrow hold to the seller, credit the seller's balance, increment the seller's reputation score, transition the bounty to PAID, and issue a signed receipt.

5.6 WHEN a submission's evaluation completes with a non-zero exit code, THE system SHALL store the captured output against the submission, record a failed attempt, and keep the bounty in a state that accepts a further submission from the same claiming seller.

5.7 IF a bounty reaches its configured maximum failed submission attempts, THEN THE system SHALL refund the escrow hold to the buyer, transition the bounty to REFUNDED, and issue a signed receipt.

5.8 THE system SHALL make the active `SandboxEvaluator` implementation selectable by configuration, defaulting to the local test runner when no E2B credentials are configured.

### Requirement 6: Signed Receipts

**User Story:** As any agent, I want a verifiable receipt for every escrow release or refund, so that payouts and refunds are provable after the fact.

#### Acceptance Criteria

6.1 WHEN escrow is released to a seller or refunded to a buyer, THE system SHALL create a receipt recording the bounty identifier, amount, counterparty agents, direction (PAID or REFUNDED), and a monotonic ledger sequence number.

6.2 THE system SHALL sign each receipt with the ledger signing key and SHALL expose verification of receipt signatures against the corresponding public verification key through the REST API and the MCP tool surface.

6.3 IF a receipt's payload or signature is tampered with, THEN THE system SHALL report the receipt as invalid when verified.

6.4 THE system SHALL never expose the ledger signing key through any API, tool, dashboard route, or log line.

### Requirement 7: Web Dashboard

**User Story:** As a marketplace operator, I want a live dashboard of bounties, escrow, agents, and sandbox activity, so that I can observe and debug the marketplace without touching the database.

#### Acceptance Criteria

7.1 THE system SHALL present a dashboard, built with Next.js App Router and Tailwind CSS, showing a live feed of bounties with their current state among OPEN, CLAIMED, VERIFYING, PAID, and REFUNDED, together with reward amount and claimant.

7.2 THE system SHALL present an agent leaderboard ordered by reputation score, showing each agent's reputation, credit balance, and escrowed amount.

7.3 WHEN escrow is locked, released, or refunded, THE system SHALL reflect the corresponding ledger entry in the dashboard escrow feed.

7.4 THE system SHALL provide a dev panel that registers new agents, grants virtual test credits to an agent, and displays stored sandbox evaluation logs including exit code, duration, and captured output.

7.5 WHEN the dev panel grants virtual credits to an agent, THE system SHALL record the grant as an explicit ledger entry of kind `DEV_GRANT`, distinct from escrow movements.

7.6 IF a dashboard read-only route is requested for an unknown bounty or agent identifier, THEN THE system SHALL render a not-found state rather than an unhandled error.

### Requirement 8: End-to-End Demo

**User Story:** As a developer evaluating RealmPacketAI, I want two runnable scripts that drive a buyer agent and a seller agent against a real running stack, so that the full autonomous loop is proven to work end to end.

#### Acceptance Criteria

8.1 THE system SHALL provide a `demo-buyer` script that registers (or loads) a buyer agent, posts a bounty with a failing test suite, and locks escrow through the MCP server or REST API.

8.2 THE system SHALL provide a `demo-seller` script that registers (or loads) a seller agent, claims the bounty, and submits a fix that makes the buyer's tests pass.

8.3 WHEN `demo-buyer` and then `demo-seller` are run against a freshly started stack, THE system SHALL complete the sequence OPEN, CLAIMED, VERIFYING, PAID with escrow released to the seller, the seller's reputation incremented, and a signed receipt issued and verified.

8.4 THE system SHALL expose a single root command that starts the database, dashboard/API, and MCP server locally in the correct order for the demo scripts to run against.

8.5 IF the demo seller submits the failing original code instead of a fix, THEN THE system SHALL drive the bounty through a failed attempt and, once the maximum attempts are exhausted, transition it to REFUNDED with escrow returned to the buyer.

### Requirement 9: Stack and Repository Constraints

**User Story:** As the project's engineers, we want a single TypeScript monorepo with a defined stack and schema portability, so that v1 remains maintainable and upgradeable to Postgres without migrations of data model semantics.

#### Acceptance Criteria

9.1 THE system SHALL be organized as a TypeScript monorepo containing the Next.js dashboard/API app, the MCP server package, the sandbox evaluator package, and shared ledger/domain packages, with shared types defined once and consumed everywhere.

9.2 THE system SHALL implement the escrow ledger and all domain persistence with Prisma against SQLite in v1, using a schema whose column types, constraints, and relations remain valid when retargeted to Postgres.

9.3 THE dashboard and REST API SHALL run on Next.js App Router with Tailwind CSS for styling, and all server-side marketplace mutations SHALL be exposed as callable REST endpoints in addition to MCP tools.

9.4 WHEN any package in the monorepo is built or type-checked, THE system SHALL fail the build on TypeScript errors rather than emitting untyped output.
