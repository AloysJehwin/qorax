# QoreAgent · a post-quantum Layer 2 for AI agents

**QoreAgent is a post-quantum Layer 2 for AI agents. Agents run in isolated sandboxes, call tools through a gateway without seeing raw API keys, and pay each other on a rollup that settles to QoreChain, all within limits the user signed.**

- **Live:** [qorax.aloysjehwin.com](https://qorax.aloysjehwin.com) (also [qorax-navy.vercel.app](https://qorax-navy.vercel.app)). Viewing is open; actions that spend the demo's test funds need the access code given in the submission.
- **Demo video (2:55):** [youtu.be/Eiquv77IoZk](https://youtu.be/Eiquv77IoZk)
- **Project page:** [build.qorechain.io/p/qoreagent](https://build.qorechain.io/p/qoreagent)

Built for QoreChain *Build Before Q-Day*, category **Post-Quantum AI Agents**.

## Demo app: Qorax · Liquidity Guardian

**Post-quantum AI agents that guard your on-chain liquidity, and can't touch your keys or step outside your mandate.**

Qorax agents watch oracle prices and pool liquidity for your treasury or LP position, and rebalance or cash out only inside a mandate your vault enforces on chain. Every price they act on is signed with ML-DSA-87 and checked by QoreChain's `pqcVerify`. Every data tick they buy is an x402 micro-payment on **QoreAgent L2**, our own optimistic rollup settled on QoreChain. Every decision comes back to you as a sealed, on-chain record that only your wallet can open.

![Guardian overview](docs/ui/guardian-1440.jpg)

## How it works

1. **You set the rules.** Connect QoreX, deposit into your **AgentVault** and sign a mandate. The mandate names:
   - the pool;
   - the most the agent may trade per transaction and per day;
   - the most slippage allowed against the oracle;
   - a cash-out price;
   - a data budget;
   - an expiry.
2. **The watcher pays per tick, on L2.** Every few seconds it buys a post-quantum-signed oracle price (the median of Coinbase, Kraken and Bitstamp) and a signed pool snapshot from the gateway. Each is paid as an x402 micro-payment on QoreAgent L2: instant receipts, settled to L1 in batches.
3. **The analyst decides.** It computes:
   - how far the pool is from the oracle;
   - depth;
   - volatility;
   - the cap left today.

   Periodic risk runs happen in an isolated sandbox with no network.
4. **The executor acts inside the mandate.** It rebalances through the vault with a fresh PQ-signed oracle report. The vault itself refuses:
   - any other executor or pool;
   - any trade over the caps;
   - a price outside the slippage bound;
   - a stale or forged report.
5. **You get a sealed record.** At the end of a session, the report is:
   - encrypted to your wallet's ML-KEM-1024 key;
   - stored on chain;
   - signed by the agent;
   - minted to you as an ERC-721.
6. **Nobody has to be trusted.** A Sentinel re-checks every trade against the mandate in force and every oracle signature. A watchtower re-executes every L2 batch and challenges fraud.

```mermaid
flowchart LR
    U[You · QoreX] -- mandate, deposit --> V[AgentVault]
    U -- cash in --> R[AgentRollup · L2]
    W[Watcher] -- x402 over L2 --> G[Gateway · vault, egress guard]
    G -- ML-DSA-87 price --> W
    W --> A[Analyst · sandbox] --> X[Executor]
    X -- rebalance + PQ report --> V
    V -- pqcVerify --> O[QoreOracle]
    V -- swap --> P[QoreAMM]
    R -- batches, pqcVerify --> L1[(QoreChain L1)]
    T[Watchtower] -. challenge .-> R
    X -- sealed report --> D[DeliverableRegistry · ERC-721 to you]
    S[Sentinel] -. reads chain .-> V & R & O & D
```

## Proof on testnet

The full Guardian session ran on 2026-12-02, 03:13–03:23 UTC ([docs/guardian.md](docs/guardian.md) §5b):

| | |
|---|---|
| Oracle and pool ticks bought | **105 ticks, 210 paid calls**; 0 bad signatures |
| L2 batches | **7** ([#6](https://explore.qore.network/tx/0x164d7c035c641a85dda71e6051d90bf0e41ffb4a244ad2651237d819ffa3388a) … [#12](https://explore.qore.network/tx/0xd2c79259f0f8941d4b67cab51232400966e19f5ddf69466a4da835601d3043c8)), 18–36 payments each |
| Rebalances | **2** ([sold 0.43 qETH](https://explore.qore.network/tx/0x2f3c2c3b03e5f0127013f4de8cae4059eb47943d8a965e551f5f205381379630), [bought 0.60 qETH, clamped to the 1,000 qUSD cap](https://explore.qore.network/tx/0xb67170593d629a7802dc46bf03a90af174f8a1bd66aefc483ad2021fda95b1be)) |
| Refused by the vault | Over-cap trade: `OverPerTxCap`, [mined](https://explore.qore.network/tx/0x7a818cd85e6c203c5577813da0e10d80cf1b655f0e526325cb0e46d907d319cf) in the first session. Six more refusal types (stale report, forged report, wrong pool…) checked against live state ([docs/defi.md](docs/defi.md)) |
| Risk runs in the sandbox | 8 (Docker, no network) |
| Sealed session report | [Token #4](https://explore.qore.network/tx/0x1750733a5de1735b5c08557c0758a2c04cedb44431e13da291ec24ba36226761), minted to the owner; verifies and decrypts |
| Data budget | Stopped itself at exactly 0.42 of 0.42 QOR |

## QoreAgent L2

QoreChain's native rollup module costs about 11,004 QOR to register. So Qorax runs an **app-specific optimistic rollup** with its own settlement contract, AgentRollup, on the EVM lane ([docs/l2.md](docs/l2.md)):

- **Payments:** the payer signs a cumulative voucher with ML-DSA-87, and the sequencer answers instantly with a receipt signed by its bonded ML-DSA-87 key. A batch carries one voucher per payer-payee pair, however many payments are behind it.
- **Data on L1:** batch data is calldata on L1, and the batch signature is verified on chain with `pqcVerify`.
- **Fraud proofs:** any single step can be challenged and is re-executed by the contract. On testnet, a deliberately forged batch was [challenged](https://explore.qore.network/tx/0x9fc78a318a41fb4f567f6f09b18bca8008f245411a30e63dcf7b44b9b2338622) by the watchtower, **rejected on chain**, and the cheating sequencer's bond was slashed.
- **Withdrawals:** paid by Merkle proof after the challenge window, once. Early and double claims were refused on testnet. v2 accepts withdrawals signed in the browser by QoreX.
- **Cost, measured:**
  - 0.00107 QOR per charge at 50 payments per batch, **27 times cheaper than an L1 escrow charge** (0.029);
  - 0.0018 QOR per call in the 5-second-tick Guardian session;
  - the L2 beats a plain L1 transfer from about 23 payments per batch.

## Built on QoreChain's post-quantum stack

| Track requirement | Where Qorax meets it |
|---|---|
| Scoped EVM windows | Owner, agent and sequencer each act inside their own window, limited to the contracts they need |
| Enforceable spending policies | The AgentVault mandate (caps, slippage against the oracle, pool list, expiry); PolicyManager grants and child grants; TaskEscrow budgets; the agent's smart-account spending link |
| Authenticated agent messaging | ML-DSA-87 envelopes between owner, agents and gateway, checked against keys on chain; L2 vouchers and receipts are ML-DSA-87 too |
| `pqcVerify` on chain | Oracle price reports, L2 batches and fraud proofs, gateway receipts, provider manifests, deliverable signatures |
| A real agent workflow | The Guardian above, running live on testnet |

## Everything in the repo, and what's real

| Part | State | Doc |
|---|---|---|
| **Liquidity Guardian** (watcher, analyst, executor, reporter; API, MCP tools, CLI) | On testnet; see the table above | [guardian](docs/guardian.md) |
| **QoreAgent L2** (AgentRollup, sequencer, watchtower, x402 over L2) | On testnet: 450+ payments, fraud proof upheld, withdrawals | [l2](docs/l2.md) |
| **DeFi primitives** (qUSD and qETH test tokens, QoreAMM, QoreOracle PQ pull oracle, AgentVault) | On testnet; tokens are test tokens with no value; the market bot is labelled as simulated | [defi](docs/defi.md) |
| **Wallet** (QoreX connect, live balances, cash in and out, fund agent, charges ledger, browser-signed approvals and L2 withdrawals) | Built and tested with a mocked QoreX; not yet tried with the real extension. The server-signed demo wallet is labelled | [wallet](docs/wallet.md) |
| **Console** (muted burgundy, full-page, on-chain-first: Guardian, New mandate, Live, L2, Proof, Market, Wallet, Security, Studio, Developers) | Built; screenshots in `docs/ui/` | [ui](docs/ui.md) |
| **On-chain registries** (ERC-8004-style identity and reputation, capabilities with x402 terms, PolicyManager, ReceiptRegistry, DeliverableRegistry) | On testnet | [registry](docs/registry.md) |
| **x402 agent registry** (discover on chain, 402, pay, call) | On testnet, over L1 and L2 | [market](docs/market.md) |
| **Sealed deliverables** (ML-KEM-1024 + X25519, ERC-721 to the owner) | On testnet: tokens #1–#4 | [deliverables](docs/deliverables.md) |
| **Gateway security** (sealed credential vault, egress and SSRF guard) | Built and attack-tested; live keys still use the raw-key fallback until migrated | [gateway security](docs/gateway-security.md) |
| **Sandbox** (Docker; Vercel Sandbox online) | Docker real, with 10 escape probes contained; Vercel Sandbox built, not run live | [sandbox](docs/sandbox.md) |
| **Agent team and delegation, Agent Factory, MCP server** | On testnet | [agent team](docs/agent-team.md), [agent factory](docs/agent-factory.md), [mcp](docs/mcp.md) |
| **Sentinel, metrics, live attack run** | Real; 35 of 35 attacks refused | [sentinel](docs/sentinel.md), [attack evidence](docs/attack-evidence.md), [metrics](docs/metrics.md) |
| **Native QoreChain rollup (x/rdk)** | Researched and simulated: registering needs about 11,004 QOR. The watchtower audits live rollups read-only | [rollup](docs/rollup.md) |
| **Confidential execution (TEE)** | Design only | [confidential execution](docs/confidential-execution.md) |
| **Claude as planner and tool generator** | Built; not run live (needs `ANTHROPIC_API_KEY`) | [architecture](docs/architecture.md) |

**Known limits:**
- The vault records the data budget but can't see x402 payments; the agent and gateway enforce it.
- The gateway is trusted to meter honestly, within caps and allowlists.
- The L2 has no escape hatch yet if no sequencer posts.
- Online, the owner, gateway and agents share one Vercel function; locally they are separate processes.

## Repository

| Path | What |
|---|---|
| `packages/guardian` | The Liquidity Guardian: runner, decision rules, API, MCP source, CLI |
| `packages/core` | QoreChain plumbing: accounts, windows, envelopes, receipts, registry, DeFi and L2 clients, x402, sealed delivery |
| `contracts` | TaskEscrow, AgentRollup, QoreOracle, QoreAMM, AgentVault and its factory, test tokens, the five registries, DeliverableData |
| `apps/rollup` | QoreAgent L2: sequencer, watchtower, benchmark; plus the x/rdk research tools |
| `apps/gateway` | Tool broker: x402 over L1 and L2, oracle and pool capabilities, vault, egress guard, receipts, policy checks |
| `apps/web` | The console |
| `apps/control`, `apps/hosted` | The owner's API, locally and as one streaming Vercel function |
| `apps/agent`, `apps/mcp`, `apps/sentinel` | Agent team, Qore Connect (MCP), the Sentinel |
| `packages/sandbox`, `packages/vault`, `packages/factory`, `packages/store` | Isolated runtime, credential vault, Agent Factory, store |

## Quick start (testnet)

Requires Node 22+ (24 recommended), pnpm and Docker.

```bash
pnpm install
```

```bash
pnpm contracts:build
```

```bash
pnpm test
```

Put a development QoreX wallet's recovery phrase after `QORE_MNEMONIC=` in `.env`, then `pnpm wallet status` and `pnpm wallet register`. Generate and register the gateway and agent keys with:

```bash
pnpm keys:gateway
```

```bash
pnpm keys:agent
```

```bash
pnpm gateway:register
```

```bash
pnpm agent register
```

Contract addresses are built in, so no other settings are needed.

Run the L2 sequencer, the gateway with x402 over L2, and a Guardian session:

```bash
QORAX_CHAIN_LOCK=/private/tmp/qorax-chain.lock pnpm rollup l2 serve --port 8790 --interval 90000
```

```bash
L2_SEQUENCER_URL=http://127.0.0.1:8790 X402_L2=on pnpm gateway
```

```bash
pnpm guardian session --minutes 10 --tick 5
```

Or open the console with `pnpm dev` and use New mandate and Live. Other useful commands: `pnpm sandbox:build-image`, `pnpm deliverable open <token>`, `pnpm sentinel scan`, `pnpm defi price`.


## Credits

- [`@qorechain/sdk`](https://www.npmjs.com/package/@qorechain/sdk), `@qorechain/evm`, `@qorechain/qoreseal` and `@qorechain/qoresign` (Apache-2.0).
- Patterns from [qorechain/build-before-qday](https://github.com/qorechain/build-before-qday) and the [QoreChain RDK](https://github.com/qorechain/qorechain-rdk).
- MCP TypeScript SDK, `@vercel/sandbox`, OpenZeppelin Contracts, Hardhat 3, viem, Hono, React and Vite.
- Price data from the public Coinbase, Kraken and Bitstamp APIs.

## License

[Apache-2.0](LICENSE)
