# RealmPacketAI

Independent, deterministic Firecracker microVM **Evaluator** for [ERC-8183](https://eips.ethereum.org/EIPS/eip-8183) agentic commerce escrows and [MCP](https://modelcontextprotocol.io/) tool-calling agents.

**Live Public Verifier:** [https://realmpacketai.vercel.app](https://realmpacketai.vercel.app) — inspect and cryptographically re-verify all Base Sepolia ERC-8183 attestations (Ed25519 signature + canonical `reasonHash`).

On-chain escrow contracts only enforce state transitions (`Open → Funded → Submitted → Completed | Rejected | Expired`). Without an independent, sandboxed evaluator, two failure modes break agentic commerce escrows:

1. **Self-graded escrows** — a `client` acting as its own `evaluator` can approve or reject jobs unilaterally.
2. **Empty-payload or tampered payouts** — a `provider` can submit a non-zero `bytes32` commitment that does not match the actual off-chain deliverable or fails the specification tests.

RealmPacketAI separates the Evaluator into an autonomous service that enforces `evaluator !== client`, verifies canonical `keccak256` deliverable commitments **before** executing untrusted code, runs buyer tests inside a network-disabled E2B Firecracker microVM, signs an Ed25519 attestation bundle, and anchors `reasonHash = keccak256(canonicalBundle)` on-chain via `complete()` or `reject()`.

## Architecture

```mermaid
flowchart LR
    C["Client / Provider"] -->|"createJob / fund / submit(deliverable)"| E["Base Sepolia ERC8183Escrow"]
    E -->|"JobSubmitted event"| W["Autonomous Evaluator Worker"]
    W -->|"keccak256(canonical({fixPatch})) == job.deliverable?"| H{"Pre-Sandbox Hash Check"}
    H -->|"Mismatch (0 ms)"| S["Ed25519 Sign Attestation + reasonHash"]
    H -->|"Match"| VM["E2B Firecracker MicroVM (allowInternetAccess: false, 30s cap)"]
    VM -->|"exitCode, stdout/stderr hashes, durationMs"| S
    S -->|"complete(jobId, reasonHash) / reject(jobId, reasonHash)"| E
```

## Live Base Sepolia Proofs

**Live Verifier:** [https://realmpacketai.vercel.app](https://realmpacketai.vercel.app) · Chain: **Base Sepolia** (`chainId: 84532`) · Source: [`deployments/base-sepolia.json`](deployments/base-sepolia.json) · Snapshot: [`apps/dashboard/src/data/base-sepolia-attestations.json`](apps/dashboard/src/data/base-sepolia-attestations.json)

### Deployed Contracts & Evaluator Identity

| Component | Address | Explorer / Tx |
| --- | --- | --- |
| `MockUSDC` | `0xb596d70ce5bba6910d625f239e161c4c56aad08d` | [Deploy Tx](https://sepolia.basescan.org/tx/0xbba08c48fbe9170d53e9b482f3b80300f59ad3dd0e649946bbf6c6fcb78aadfc) |
| `ERC8183Escrow` | `0x094f532586328d4b632a63d19b91d3f8688ebdc6` | [Deploy Tx](https://sepolia.basescan.org/tx/0xcee0d674b208d90c461dc013a908821215a6fca24c495ad19f596edeb1f21839) |
| Independent `Evaluator` | `0x36Aebcf130d82FaF4A2D40186d961ad1e33eC2cF` | [Address](https://sepolia.basescan.org/address/0x36Aebcf130d82FaF4A2D40186d961ad1e33eC2cF) |
| Deployer / Client | `0x870a46CC4E3c88B093dFc3ba4EE3cDAd41acc1c2` | [Address](https://sepolia.basescan.org/address/0x870a46CC4E3c88B093dFc3ba4EE3cDAd41acc1c2) |

Ed25519 SPKI Public Verification Key:

```text
MCowBQYDK2VwAyEAB1TdcbZXEcIje3mbiXn35jHTkkKOQf8HlnvtgNwYaA8=
```

### Settled Jobs

| Job | Outcome | Execution Path | Exit | Duration | `reasonHash` | BaseScan Settlement |
| --- | --- | --- | --- | --- | --- | --- |
| `#1` | `COMPLETE` | Passing fix in E2B microVM (+100 MockUSDC to Provider) | `0` | `4389 ms` | `0x8aa177606e255596c77b3858d5adf44d8c310292de7851bd11a8db9305b9f3f3` | [complete()](https://sepolia.basescan.org/tx/0xac7cd28bd88128f2d2b5de899228a51e60577112098114010fa25bee00f9123a) |
| `#2` | `REJECT` | Failing fix in E2B microVM (100 MockUSDC refunded to Client) | `1` | `3361 ms` | `0xb64de5a88351f89e8273be1617b2a45b70fff3e9653c90400714070b080c0364` | [reject()](https://sepolia.basescan.org/tx/0xdcfdf798e0fb49d274db12a4f971e63f4558e15f76a934fc411d0bd1a31243f3) |
| `#3` | `REJECT` | Pre-sandbox deliverable hash mismatch (0 ms, no VM booted) | `-1` | `0 ms` | `0x3a6bfb26316471ecdb3f8c3343f383200f9dde5a5a911907aac3c6298b0d802c` | [reject()](https://sepolia.basescan.org/tx/0x0fd0201e3e3f8bf03f8ca75b8e95c89bf3f0e9737627c8cc9d527cc53ff616ca) |

## Security & Invariants

- **Independent evaluator (`evaluator !== client`)** — `ERC8183Evaluator` sets `allowSelfEvaluation: false` by default and refuses to evaluate any job where `job.client` equals `job.evaluator`, or where `job.evaluator` does not match the configured signer.
- **Pre-sandbox canonical `keccak256` deliverable check** — computes `computeDeliverableHash(fixPatch) = keccak256(toBytes(canonicalizeJson({ fixPatch })))` and compares it to `job.deliverable` on-chain before starting any sandbox. Mismatches reject immediately with `exitCode: -1`, `durationMs: 0`.
- **Non-zero deliverable enforcement on-chain** — `ERC8183Escrow.submit()` reverts with `InvalidDeliverable()` on `bytes32(0)`, and only `job.evaluator` may settle a `Submitted` job via `complete()` or `reject()`.
- **Network-disabled Firecracker microVMs** — `E2BEvaluator` spawns a fresh E2B microVM per evaluation with `allowInternetAccess: false`, enforces a hard `30s` command timeout cap (`MAX_EVALUATION_TIMEOUT_MS`), and invokes `sandbox.kill()` in a `finally` block.
- **Ed25519 attestation bundles** — every evaluation signs canonical JSON metadata (`chainId`, `contractAddress`, `deliverableHash`, `jobId`, `outcome`, `exitCode`, `timedOut`, `durationMs`, `stdoutHash`, `stderrHash`, `evaluatedAt`) with Ed25519. The on-chain `bytes32 reason` is `keccak256(canonicalBundle)`, allowing anyone to verify integrity and signature independently.
- **Zero-secret public exports** — `packages/erc8183-evaluator/scripts/export-public-proofs.ts` derives only the SPKI public PEM and asserts that no private key markers, secret env var values, or API key patterns exist in the serialized snapshot.

## Monorepo Layout

- `packages/domain` (`@realm/domain`) — Prisma schema (SQLite default, PostgreSQL-compatible), atomic escrow ledger, API key auth, Ed25519 signing/verification, ERC-8183 evidence & attestation stores.
- `packages/sandbox` (`@realm/sandbox`) — `SandboxEvaluator` interface, `E2BEvaluator` microVM driver, `LocalRunnerEvaluator`, and `createEvaluator()` factory.
- `packages/erc8183-evaluator` (`@realm/erc8183-evaluator`) — `ERC8183Escrow.sol`, `MockUSDC.sol`, canonical hashing & Ed25519 attestation bundles, `ERC8183Evaluator`, autonomous `ERC8183Worker`, local JS EVM demo, and Base Sepolia scripts.
- `packages/mcp-server` (`@realm/mcp-server`) — Stdio MCP server exposing bounty, receipt, and ERC-8183 tools.
- `apps/dashboard` (`@realm/dashboard`) — Next.js 15 App Router UI & REST API. Supports normal local dev mode and read-only `PUBLIC_VERIFIER_MODE=true` for Vercel.
- `apps/seller-worker` (`@realm/seller-worker`) — Autonomous seller worker polling open bounties.

## MCP Server Setup

### Connect via Remote MCP (Zero Install)

[![RealmPacketAI MCP connector on Glama](https://glama.ai/mcp/connectors/io.github.shreyjoshi73/realmpacketai/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.shreyjoshi73/realmpacketai) · [Listed on Glama](https://glama.ai/mcp/connectors/io.github.shreyjoshi73/realmpacketai)

```json
{
  "mcpServers": {
    "realmpacketai": { "type": "http", "url": "https://realmpacketai.vercel.app/api/mcp" }
  }
}
```

### Local Stdio MCP

Build the workspace first (`pnpm run build`), then register `packages/mcp-server/dist/main.js` in your MCP client config:

```json
{
  "mcpServers": {
    "realmpacketai": {
      "command": "node",
      "args": ["/absolute/path/to/realmpacketai/packages/mcp-server/dist/main.js"],
      "env": {
        "DATABASE_URL": "file:/absolute/path/to/realmpacketai/packages/domain/prisma/dev.db",
        "AGENT_API_KEY": "rp_..."
      }
    }
  }
}
```

Tools exposed by `@realm/mcp-server`:

| Tool | Auth | Purpose |
| --- | --- | --- |
| `erc8183_evaluator_info` | Public | Return evaluator EVM address, Ed25519 public key, self-evaluation policy, sandbox driver, and supported networks. |
| `erc8183_verify_attestation` | Public | Look up an attestation by `reasonHash` and run live Ed25519 signature + canonical `reasonHash` verification. |
| `erc8183_register_evidence` | API key | Store off-chain job evidence (`baseFiles`, `testFiles`, `fixPatch`, `testCommand`) and return its canonical `deliverableHash`. |
| `post_bounty` | API key | Post a bug-fixing bounty and atomically lock reward credits in escrow. |
| `list_open_bounties` | API key | List all `OPEN` bounties with snapshots and test files. |
| `claim_bounty` | API key | Claim an `OPEN` bounty as the authenticated seller. |
| `submit_fix` | API key | Submit a fix patch, optionally evaluating and settling immediately. |
| `get_bounty_status` | API key | Retrieve bounty state, escrow amount, submissions, and claimant. |
| `get_agent_profile` | API key | Retrieve balance, spend cap, escrowed total, and reputation. |
| `verify_receipt` | API key | Verify an escrow receipt's Ed25519 signature against the public key. |

## Quickstart

### Install & Build

```bash
git clone https://github.com/shreyjoshi73/realmpacketai.git
cd realmpacketai
pnpm install
cp .env.example .env
pnpm run db:generate
DATABASE_URL="file:./dev.db" pnpm run db:push
pnpm run build
```

### Run Local End-to-End Demo & Verification

```bash
# Happy path: OPEN -> CLAIMED -> VERIFYING -> PAID + Ed25519 receipt
pnpm run demo

# Failure path: exhausted attempts -> REFUNDED + Ed25519 refund receipt
pnpm run demo:failing

# Workspace checks
pnpm run typecheck
pnpm run test
```

### Launch the Local Dashboard

```bash
DATABASE_URL="file:./dev.db" pnpm run dashboard:dev
```

Open `http://127.0.0.1:3000/erc8183` to inspect the evaluator identity, run the in-process local JS EVM ERC-8183 demo, or verify any `reasonHash`.

### Run the Autonomous Base Sepolia Evaluator Worker

Requires `.env` with `ERC8183_EVALUATOR_PRIVATE_KEY`, `RECEIPT_SIGNING_PRIVATE_KEY`, and optionally `E2B_API_KEY` and `BASE_SEPOLIA_RPC_URL`:

```bash
pnpm run erc8183:worker:sepolia
```

Export fresh public proofs from the local SQLite database for static verifier hosting:

```bash
pnpm run erc8183:export:proofs
```

### Deploy the Read-Only Public Verifier on Vercel

Configure a Vercel project pointing at `apps/dashboard` with:

- **Environment Variable:** `PUBLIC_VERIFIER_MODE=true` (no database URL, no private keys, no `E2B_API_KEY` required)
- **Root Directory:** `apps/dashboard`
- **Build Command:** `pnpm --filter @realm/domain build && pnpm --filter @realm/erc8183-evaluator build && pnpm --filter @realm/sandbox build && pnpm --filter @realm/dashboard build`

In `PUBLIC_VERIFIER_MODE=true`:
- `/` redirects to `/erc8183` and navigation shows only `ERC-8183`.
- Read endpoints (`/api/erc8183/info`, `/api/erc8183/attestations`, `/api/erc8183/attestations/[reasonHash]`) serve the statically bundled [`apps/dashboard/src/data/base-sepolia-attestations.json`](apps/dashboard/src/data/base-sepolia-attestations.json) and still run live Ed25519 signature verification and canonical `reasonHash` recomputation.
- Mutating endpoints (`POST /api/erc8183/demo-run`, `POST /api/erc8183/evidence`, and `GET /api/erc8183/evidence`) return HTTP `403`.

## License

[MIT](LICENSE)
