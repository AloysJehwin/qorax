# Qorax

**Agents own permissions, not secrets.** Qorax lets AI agents do paid work for you on QoreChain without ever holding your keys, a provider's API key, or unbounded spending power. Every limit is enforced by the chain, the gateway or an isolated runtime, never by the model's promise to behave.

Built for QoreChain *Build Before Q-Day*, category **Post-Quantum AI Agents**, as an implementation of the QoreOS blueprint: secretless execution, post-quantum authorization, an x402 agent registry, sealed on-chain deliverables, an Agent Factory and an independent Sentinel.

**Live console:** [qorax-navy.vercel.app](https://qorax-navy.vercel.app). It runs real tasks on the QoreChain testnet. Viewing is open; starting tasks or changing limits needs the access code given in the submission, so the demo wallet's test funds can't be drained.

| Track requirement | Where Qorax meets it |
|---|---|
| Scoped EVM windows | Owner and agent each open their own window, limited to the contracts they need (`allowedTargets`, max txs, max value, block lifetime) |
| Enforceable spending policies | TaskEscrow budgets and per-call caps; PolicyManager grants whose child grants can never exceed the parent; the agent's smart-account spending link (1 QOR per payment, 3 QOR per day) |
| Authenticated agent messaging | Every owner→gateway, agent→gateway and child-agent message is an ML-DSA-87 envelope, checked against a key registered on chain (or committed in an on-chain child grant), with nonce, expiry, chain id and recipient |
| `pqcVerify` on chain | TaskEscrow pays only against gateway receipts verified by `pqcVerify`; the registries verify provider manifests, identity consent and deliverable signatures the same way |
| A real agent workflow | A lead agent delegates to research, analysis and presentation agents; research is live web search, analysis runs your spreadsheet in a sandbox, and the deck is minted to your wallet |

## How it works

```mermaid
flowchart LR
    O[Owner<br/>QoreX wallet] -- deposit budget --> E[TaskEscrow]
    O -- task grant --> PM[PolicyManager]
    O -- signed grant --> G
    L[Lead agent] -- child grants --> PM
    L --> R[Research agent] & A[Analysis agent] & P[Presentation agent]
    R & A & P -- signed calls --> G[Gateway<br/>vault, egress guard]
    G -- sealed credential --> T[Tavily, Claude]
    G -- spreadsheet --> S[Sandbox<br/>no network]
    CR[CapabilityRegistry<br/>x402 terms] -. discover, 402, pay .-> G
    G -- ML-DSA-87 receipt --> L
    L -- settle, pqcVerify --> E
    L -- sealed deck + report --> D[DeliverableRegistry<br/>ERC-721 to owner]
    SN[Sentinel] -. reads chain only .-> E & PM & CR & D
```

1. **Owner** deposits a task budget in TaskEscrow, records the grant in PolicyManager and signs a grant for the gateway.
2. **Lead agent** plans, then gives each child agent its own ML-DSA-87 key and an on-chain child grant for exactly one capability and price. The chain refuses a child grant larger than what the parent has left.
3. **Gateway** checks each call against the envelope, the on-chain grant and an atomic budget reservation, uses its own sealed credential upstream, refuses any destination outside the capability's manifest, and signs a usage receipt.
4. **Analysis** runs your spreadsheet in an isolated sandbox with no network; the presentation agent sees only the aggregates.
5. **Lead** settles the receipts in TaskEscrow, where `pqcVerify` checks each one.
6. **Delivery:** the deck and report are encrypted to your wallet's ML-KEM-1024 key, stored on chain, signed by the agent and minted to your wallet as ERC-721 tokens. Only you can open them.
7. Whatever budget is left returns to you when the task closes.

Any capability can also be bought per call: an agent finds it in CapabilityRegistry, verifies the signed manifest on chain, gets an HTTP 402, pays on QoreChain and calls it (x402 HTTP shapes with a custom QoreChain scheme).

## What's built, and what's real on testnet

Every row below says whether it ran on the Diana testnet, ran only locally, or is a design. Explorer links are in the linked docs.

| Part | State | Evidence |
|---|---|---|
| **TaskEscrow + `pqcVerify` receipts** | On testnet at [`0x1ef2ab13…69c0`](https://explore.qore.network/address/0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0); 25 settled receipts re-verified off chain by the Sentinel; replays refused | [architecture](docs/architecture.md), [metrics](docs/metrics.md) |
| **On-chain registries** (agent identity with reputation, capabilities, policy, receipts, deliverables) | On testnet; owner, gateway and agent identities; the gateway's 4 capabilities plus factory-made ones published with ML-DSA-87 signatures verified on chain; tampered manifest and replayed publish refused | [registry](docs/registry.md) |
| **x402 agent registry** | On testnet: discover in the registry → verify manifest (9/9 checks) → 402 → pay → call; usage receipt anchored in ReceiptRegistry; payment replay refused | [market](docs/market.md), [gateway security](docs/gateway-security.md) |
| **Sealed deliverables** (ML-KEM-1024 + X25519, content-addressed, agent-signed, ERC-721 to the owner) | On testnet: tokens minted to the owner, verified over MCP, decrypted, accepted on chain | [deliverables](docs/deliverables.md) |
| **Agent team and delegation** | On testnet: three child grants, an over-budget child grant refused on chain (`ExceedsParentBudget`), a revoked child refused by the gateway, receipts settled | [agent team](docs/agent-team.md) |
| **Spreadsheet analysis in a sandbox** (`data.analyze`) | Runs in Docker (`--network none`, read-only, capped); published on chain. Vercel Sandbox backend built but not run live | [sandbox](docs/sandbox.md) |
| **Agent Factory and workflow-to-skill** | On testnet: a generated tool published, run only inside the sandbox after artifact-hash and pin checks, revoked version refused, rollback; a workflow skill published and offered as an MCP prompt. Tools came from the labelled template generator (no Anthropic key) | [agent factory](docs/agent-factory.md) |
| **Qore Connect (MCP)** | All blueprint tools plus `verify_deliverable`; approvals only on the console, owner-signed. One task run end to end from the official MCP client on testnet. Claude Code/Desktop config snippets not yet tested | [mcp](docs/mcp.md) |
| **Credential vault and egress guard** | Vault seals provider keys with QoreSeal; egress allows only manifest destinations and blocks private, metadata and rebinding addresses. Live runs used the raw-key fallback until the keys are migrated | [gateway security](docs/gateway-security.md) |
| **Sentinel, Security Center, Developer Console** | Real scans of the chain: escrow invariants, every receipt re-verified, registry, grants, windows; screens in the console | [sentinel](docs/sentinel.md) |
| **Live attack run** | 35 of 35 attempts refused on testnet (poisoned tool, SSRF, sandbox escape, tampered receipts and manifests, over-limit and post-revoke payments, out-of-window tx) | [attack evidence](docs/attack-evidence.md) |
| **Metrics (blueprint §19)** | Measured, with conditions: completion rate, time to deck, receipts re-verified, concurrency caps held, no credential leaks found | [metrics](docs/metrics.md) |
| **QoreAgent payment rollup and watchtower** | **Simulated:** registering a rollup needs ~11,004 QOR of stake and bond. The watchtower is real and read-only: it rebuilt live rollups from L1 data and found 4 invalid batches (each later rejected on chain). Benchmark: L1 escrow 0.029 QOR per charge vs 0.112 on a rollup today | [rollup](docs/rollup.md) |
| **Confidential execution (TEE)** | **Design only:** no attested hardware is available here | [confidential execution](docs/confidential-execution.md) |
| **Claude as planner** | Built and tested against a stand-in model; not run live (needs `ANTHROPIC_API_KEY`). Live runs use the labelled scripted plan | [architecture](docs/architecture.md) |

**Tests:** 454 passing: 65 contract tests (Hardhat, against mock PQC precompiles at their real addresses) and 389 package tests, including the sandbox's escape probes run for real in Docker.

Known limits are listed in each doc: the gateway is trusted to meter honestly (bounded by caps, budgets and allowlists), its grants, nonces and reservations live in memory, and online the owner, gateway and agents share one Vercel function (locally they are separate processes).

## Repository

| Path | What |
|---|---|
| `packages/core` | QoreChain plumbing: accounts, hybrid-signed txs, EVM windows, agent links, ML-DSA-87 envelopes, receipts, registry clients, manifests, x402 client, sealed delivery |
| `packages/vault` | Sealed provider credentials with scoped release and audit |
| `packages/sandbox` | Isolated runtime (Docker, Vercel Sandbox) and `data.analyze` |
| `packages/factory` | Agent Factory: generate, check, quarantine-test, review, sign, publish |
| `packages/store` | Small key-value and blob store (filesystem, optional encrypted Vercel Blob) |
| `contracts` | Hardhat 3: TaskEscrow, AgentRegistry, CapabilityRegistry, PolicyManager, ReceiptRegistry, DeliverableRegistry, DeliverableData |
| `apps/gateway` | Tool broker: grants, policy checks, budgets, vault, egress guard, x402, receipts, generated-tool executor, audit stream |
| `apps/agent` | Lead agent and team: planner, delegation, settlement, deck, sealed delivery |
| `apps/control` | The owner's local control API (127.0.0.1 only) |
| `apps/hosted` | The same backend as one streaming Vercel function (`pnpm build:vercel`) |
| `apps/mcp` | Qore Connect: MCP server over stdio and Streamable HTTP |
| `apps/sentinel` | Independent monitor, metrics and the attack script |
| `apps/rollup` | QoreAgent rollup: sequencer, batcher, watchtower, benchmark |
| `apps/web` | The console: New task, Mission Control, Explore, Studio, Wallet & limits, Proof, Security Center, Developers |
| `scripts` | Owner CLIs: wallet, task, registry, deliverable, factory, vault |

Each process has its own env file: the root `.env` (owner), `apps/gateway/.env` and `apps/agent/.env`. The agent never loads the others. Registry addresses are built in; no new settings are needed for the testnet deployment.

## Quick start (testnet)

Requires Node 22+ (24 recommended), pnpm and, for the sandbox, Docker.

```bash
pnpm install
pnpm contracts:build
pnpm test
```

**Owner wallet.** Use a QoreX wallet made only for development. Put its recovery phrase after `QORE_MNEMONIC=` in `.env`; the phrase gives both the secp256k1 and the ML-DSA-87 key.

```bash
pnpm wallet status
```

That prints the address to fund: the phrase's **Ethereum account (coin 60)**, not QoreX's default "Account 1" (coin 118). Then register the key:

```bash
pnpm wallet register
```

**Gateway and agent keys.** Generate, fund at https://dashboard.qorechain.io/faucet, then register:

```bash
pnpm keys:gateway
pnpm keys:agent
pnpm gateway:register
pnpm agent register
```

**Sandbox image** (for `data.analyze` and the Agent Factory):

```bash
pnpm sandbox:build-image
```

**Seal key for deliverables.** Publishes your wallet's ML-KEM-1024 public key in AgentRegistry, so agents can encrypt deliverables to you:

```bash
pnpm deliverable publish-key
```

**Run the console.** Starts the gateway (`:8787`), the control API (`127.0.0.1:8788`) and the console (`:5173`):

```bash
pnpm dev
```

Open http://localhost:5173, describe the task, attach a spreadsheet if you like, pick the services and limits, and approve. Mission Control shows the agent team, every grant, call, refusal and transaction until the deliverables are minted to your wallet.

Other entry points:

```bash
pnpm agent discover-and-call docs.outline '{"findings":["Acme Pro is $12/month"]}'
```

```bash
pnpm mcp
```

```bash
pnpm sentinel scan
```

```bash
pnpm deliverable open 1
```

The full demo flow and the CLI equivalents are in [docs/architecture.md](docs/architecture.md#demo-flow).

## Credits

- [`@qorechain/sdk`](https://www.npmjs.com/package/@qorechain/sdk), [`@qorechain/evm`](https://www.npmjs.com/package/@qorechain/evm) and [`@qorechain/qoreseal`](https://www.npmjs.com/package/@qorechain/qoreseal) (Apache-2.0) for hybrid signing, windows, authenticators, ML-DSA-87 and ML-KEM-1024.
- Patterns adapted from [qorechain/build-before-qday](https://github.com/qorechain/build-before-qday) (Apache-2.0) and the [QoreChain RDK](https://github.com/qorechain/qorechain-rdk) rules for the rollup.
- [Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), [`@vercel/sandbox`](https://www.npmjs.com/package/@vercel/sandbox), OpenZeppelin Contracts, Hardhat 3, viem, Hono, React and Vite.

## License

[Apache-2.0](LICENSE)
