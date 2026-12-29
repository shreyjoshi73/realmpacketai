# Draft: Ethereum Magicians Post — ERC-8183 Thread

*Target thread: **ERC-8183: Agentic Commerce***  
*Replace `[LIVE_VERIFIER_URL]` with the deployed Vercel URL before posting.*

---

We implemented an independent, deterministic **Evaluator** service for ERC-8183 software-delivery jobs and ran live settlement and adversarial rejection tests on **Base Sepolia** (`chainId: 84532`). Source code: https://github.com/shreyjoshi73/realmpacketai · Read-only verifier: `[LIVE_VERIFIER_URL]`

### Design Trade-offs

ERC-8183 intentionally leaves evaluation logic off-chain and keeps settlement calls binary (`complete(jobId, reason, optParams)` / `reject(jobId, reason, optParams)`). While building a reference evaluator for code-patch bounties, we ran into three concrete choices:

1. **Enforcing `evaluator !== client` in the evaluator service (not only by convention).**  
   Because `ERC8183Escrow.sol` allows any non-zero `evaluator` address in `createJob`, a naive setup lets the `client` self-grade. Our `ERC8183Evaluator` enforces `allowSelfEvaluation: false` by default and refuses to settle any job where `job.client === job.evaluator` or `job.evaluator !== signer`. In our Base Sepolia run, Client (`0x870a...1c2`), Provider, and Evaluator (`0x36Ae...cF`) are three distinct wallets.

2. **Canonical off-chain evidence hashing into `bytes32 deliverable` and `bytes32 reason`.**  
   Putting raw diffs or stdout logs on-chain is prohibitively expensive and makes gas costs depend on test verbosity. Instead:
   - The Provider submits `deliverable = keccak256(canonicalJson({ fixPatch }))` on-chain (non-zero enforced by `InvalidDeliverable()`).
   - Before starting a sandbox, the Evaluator recomputes `deliverable` from the off-chain patch and compares it against `job.deliverable`. If it mismatches, it rejects immediately without executing untrusted code.
   - After evaluation (or immediate hash rejection), the Evaluator signs a canonical JSON payload (`chainId`, `contractAddress`, `deliverableHash`, `jobId`, `outcome`, `exitCode`, `timedOut`, `durationMs`, `stdoutHash`, `stderrHash`, `evaluatedAt`) with **Ed25519** and commits `reason = keccak256(canonicalBundle)` on-chain. Anyone holding the bundle can independently verify the Ed25519 signature and recompute `reasonHash` without trusting the indexer.

3. **Binary on-chain settlement vs. richer off-chain attestations.**  
   Keeping `complete()` / `reject()` strictly binary keeps the escrow contract small and auditable while the Ed25519 attestation bundle preserves structured exit codes, timeout flags, and output hashes for downstream dispute review or reputation indexing. The trade-off is that consumers who want *why* a job failed must fetch the off-chain bundle matching the on-chain `bytes32 reason`.

### Execution Environment & Timings (Base Sepolia)

Each matching submission runs in a fresh **E2B Firecracker microVM** with `allowInternetAccess: false`, a hard `30s` command timeout cap, and explicit teardown (`sandbox.kill()`) in a `finally` block.

Contracts on Base Sepolia (`chainId: 84532`):
- `MockUSDC`: `0xb596d70ce5bba6910d625f239e161c4c56aad08d`
- `ERC8183Escrow`: `0x094f532586328d4b632a63d19b91d3f8688ebdc6`
- `Evaluator`: `0x36Aebcf130d82FaF4A2D40186d961ad1e33eC2cF`
- Ed25519 SPKI Public Key: `MCowBQYDK2VwAyEAB1TdcbZXEcIje3mbiXn35jHTkkKOQf8HlnvtgNwYaA8=`

Observed settlements (100 MockUSDC per job):

| Job | Scenario | Path | Exit | Sandbox Duration | `reasonHash` | BaseScan Tx |
| --- | --- | --- | --- | --- | --- | --- |
| `#1` | Passing patch | E2B microVM → `complete()` (+100 MockUSDC to Provider) | `0` | **4389 ms** | `0x8aa177606e255596c77b3858d5adf44d8c310292de7851bd11a8db9305b9f3f3` | https://sepolia.basescan.org/tx/0xac7cd28bd88128f2d2b5de899228a51e60577112098114010fa25bee00f9123a |
| `#2` | Failing patch | E2B microVM → `reject()` (100 MockUSDC refunded to Client) | `1` | **3361 ms** | `0xb64de5a88351f89e8273be1617b2a45b70fff3e9653c90400714070b080c0364` | https://sepolia.basescan.org/tx/0xdcfdf798e0fb49d274db12a4f971e63f4558e15f76a934fc411d0bd1a31243f3 |
| `#3` | Tampered deliverable hash | Pre-sandbox mismatch → `reject()` (no VM booted, 100 MockUSDC refunded) | `-1` | **0 ms** | `0x3a6bfb26316471ecdb3f8c3343f383200f9dde5a5a911907aac3c6298b0d802c` | https://sepolia.basescan.org/tx/0x0fd0201e3e3f8bf03f8ca75b8e95c89bf3f0e9737627c8cc9d527cc53ff616ca |

The pre-sandbox `keccak256` check eliminates sandbox startup latency and compute cost on spoofed or tampered submissions (`0 ms` vs. `3.3–4.4 s` cold E2B boot + test run).

### Open Questions & Invitation to Test

If anyone is building ERC-8183 clients, hooks, or competing evaluator implementations:

- You can inspect and cryptographically re-verify all three signed bundles (Ed25519 signature + canonical `reasonHash` recomputation) at `[LIVE_VERIFIER_URL]`.
- The evaluator worker (`pnpm run erc8183:worker:sepolia`) watches `JobSubmitted` events against Base Sepolia `ERC8183Escrow` (`0x094f532586328d4b632a63d19b91d3f8688ebdc6`) for jobs assigned to `0x36Aebcf130d82FaF4A2D40186d961ad1e33eC2cF`.
- Open spec question: would standardizing a minimal URI or content-addressed schema for the off-chain object behind `bytes32 reason` (without mandating a specific signature scheme) make cross-evaluator verification easier across ERC-8183 implementations?
