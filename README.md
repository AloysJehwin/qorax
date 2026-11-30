# Qorax

**Agents own permissions, not secrets.** Qorax lets an AI agent do paid work for you on QoreChain without ever holding your keys, a provider's API key, or unbounded spending power. Every limit is enforced by the chain or by the gateway, never by the model's promise to behave.

Built for QoreChain *Build Before Q-Day*, category **Post-Quantum AI Agents**.

**Live console:** [qorax-navy.vercel.app](https://qorax-navy.vercel.app). It runs real tasks on the QoreChain testnet: pick the services, set the budget and limits, approve, and watch the agent research, pay on chain and deliver the deck. Viewing is open; starting tasks or changing limits needs the access code given in the submission, so the demo wallet's test funds can't be drained.

| Track requirement | Where Qorax meets it |
|---|---|
| Scoped EVM window | The agent opens its **own** window, limited to the TaskEscrow contract (`pnpm agent window`) |
| Transaction, value, duration and target limits | Window bounds: max txs, max value (incl. fees), block lifetime, `allowedTargets` |
| Smart-account spending rules | The owner links the agent's ed25519 key with per-payment, per-day, denom and expiry limits (`pnpm task link`) |
| Authenticated messaging | Every owner→gateway and agent→gateway message is an ML-DSA-87 envelope, checked against the sender's key **registered on chain**, with nonce, expiry, chain id and recipient |
| `pqcVerify` | TaskEscrow pays a provider only against a gateway receipt verified on chain by the `pqcVerify` precompile |

## How it works

```mermaid
flowchart LR
    O[Owner<br/>QoreX dev wallet] -- signed grant --> G
    O -- deposit budget --> E[TaskEscrow<br/>EVM contract]
    O -- link key + spending rules --> SA[Owner smart account<br/>x/abstractaccount]
    A[Agent<br/>own keys only] -- signed invoke --> G[Gateway<br/>holds API keys]
    G -- API key --> P[Paid tool provider]
    G -- model key --> C[Claude Opus 5.5]
    G -- result + ML-DSA-87 receipt --> A
    A -- charge, inside its scoped window --> E
    E -- pqcVerify receipt --> E
    E -- pays approved provider --> P
    A -- payment inside spending rules --> SA
```

1. **Owner** deposits a task budget in TaskEscrow, signs a grant for the gateway (which tools, how many calls, until when) and links the agent's spending key with on-chain limits.
2. **Agent** calls tools through the gateway with signed messages. It never sees the provider's API key: the gateway uses its own and redacts any credential a tool tries to leak.
3. **Gateway** meters each call and signs a usage receipt with its ML-DSA-87 key.
4. **Agent** settles the receipt in TaskEscrow through its own scoped window. The contract checks the signature on chain, the provider allowlist, the per-call cap, the budget and the expiry, and settles each receipt once.
5. Whatever is left returns to the owner.

Details and the attack demo: [docs/architecture.md](docs/architecture.md). The verified chain facts this design relies on: [docs/validation-notes.md](docs/validation-notes.md).

## Repository

| Path | What |
|---|---|
| `packages/core` | Shared QoreChain plumbing: networks, accounts, hybrid-signed txs, EVM windows, agent links, ML-DSA-87 envelopes, receipts |
| `contracts` | Hardhat 3: `TaskEscrow.sol` and its tests (mock PQC precompiles at their real addresses) |
| `apps/gateway` | Hono server: grants, tool invocation, credential redaction, receipt signing, audit stream |
| `apps/agent` | The agent: planner, settlement and deliverables; holds only its own keys |
| `apps/control` | The owner's local control API (127.0.0.1 only): fund tasks, grant services, set agent limits, run the agent, refund |
| `apps/hosted` | The same backend for Vercel: one streaming serverless function (`pnpm build:vercel`). A task runs inside its request and streams its progress; writes need an access code |
| `apps/web` | The console: new task, Mission Control, wallet and limits, proof. Falls back to a recorded testnet run when no control API is reachable |
| `scripts` | Owner tools: `derive-key`, `wallet`, `task`, `new-keys` |

Each process has its own env file: the root `.env` (owner), `apps/gateway/.env` and `apps/agent/.env`. The agent never loads the others.

## Quick start (testnet)

Requires Node 22+ and pnpm.

```bash
pnpm install
pnpm test
```

**Owner wallet.** Use a QoreX wallet made only for development. Reveal its recovery phrase and put it after `QORE_MNEMONIC=` in `.env`. The phrase is all Qorax needs: it derives both the secp256k1 and the ML-DSA-87 key. A raw private key is optional (`pnpm derive-key`, only for external tools).

```bash
pnpm wallet status
```

That prints the address to fund. It's the phrase's **Ethereum account (coin 60)**, not QoreX's default "Account 1" (coin 118, a different `qor1` address). EVM transactions on QoreChain need a coin-60 account. If the faucet paid Account 1, send QOR from it to this address in QoreX. Then register the key:

```bash
pnpm wallet register
```

**Gateway and agent keys.**

```bash
pnpm keys:gateway
pnpm keys:agent
```

Fund the three accounts at https://dashboard.qorechain.io/faucet, then register their ML-DSA-87 keys:

```bash
pnpm gateway:register
pnpm agent register
```

**Run the console.** Starts the gateway (`:8787`), the control API (`127.0.0.1:8788`) and the web console (`:5173`):

```bash
pnpm dev
```

Open http://localhost:5173. Describe the task, tick the services the agent may use, set the budget, per-call cap, expiry and call limit, then approve. Mission Control shows every step, with its transaction, until the deck is ready to download. Close the task to refund what's left. Wallet & limits registers keys and sets the agent's on-chain spending limits.

The CLI equivalents and the full flow are in [docs/architecture.md](docs/architecture.md#demo-flow).

## Status

| Part | State |
|---|---|
| ML-DSA-87 envelopes (sign, verify, replay, expiry) | Implemented, 5 unit tests passing |
| TaskEscrow | Implemented, 15 tests passing against mock precompiles |
| Gateway grants, invoke, redaction, receipts, Claude capability | Implemented, 6 tests passing (offline) |
| Interactive console + control API | **On testnet through the UI**: task funded, agent run, 2 receipts settled, deck downloaded; a failed run refunded with Close. 7 API tests (lifecycle, validation, one run at a time, path traversal, CORS) |
| `derive-key` | Implemented, checked against a throwaway phrase |
| Owner, gateway, agent ML-DSA-87 keys | **On testnet**: registered, hybrid, possession proven |
| TaskEscrow with the real `pqcVerify` | **On testnet** at [`0x1ef2ab13…69c0`](https://explore.qore.network/address/0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0); two receipts settled ([1](https://explore.qore.network/tx/0x9c461617fcbda5de4cad23f1d7c08823b15e6b9bffb5ccbfdc55b1935a95d5b6), [2](https://explore.qore.network/tx/0x8def2d4b3c4f5b3a37b475ee747feab6f76b87930e586f8f52ad2b4210de278c), ~258k gas each); replay refused with `ReceiptAlreadySettled` |
| Scoped windows | **On testnet**: owner window and the agent's own window, both limited to TaskEscrow |
| Owner grant and agent calls through the gateway | **On testnet**: ML-DSA-87 envelopes verified against keys registered on chain |
| Agent spending-key link | **On testnet** ([link tx](https://explore.qore.network/tx/946FBFCB029AAF2DE3394186FCE521283F745700B4D3AD751F40F11307F2EF64)): send only, 1 QOR per payment, 3 QOR per day |
| Agent run: plan, tool calls, settlement, deck (`pnpm agent run`) | **On testnet** with the scripted plan: 2 receipts settled per run (~258k gas each), `.pptx` and report written |
| Claude planner (Opus 5.5 through the gateway's `model.claude` capability) | Implemented and unit-tested; not yet run live (needs `ANTHROPIC_API_KEY` in `apps/gateway/.env`) |
| Agent payments under those limits (`pnpm agent pay`) | Written; not yet run on testnet |
| Live competitor research (Tavily web search, key held only by the gateway) | Implemented: monthly prices extracted with the source sentence and URL, official sites preferred, unpublished prices reported as such. 5 tests; live endpoint checked. Set `TAVILY_API_KEY` in `apps/gateway/.env` (free tier, no card); without it the tool returns sample data labelled as such |
| Hosted console on Vercel | **Live on testnet**: a full task ran in the deployed function (deposit, grant, live research, 2 receipts verified with `pqcVerify`, deck streamed back). 4 tests for the access code and input checks. Online, the owner, gateway and agent share one function, each signing with its own keys; locally they are separate processes, so only there does the agent's process never hold the other keys |
| Signing in the browser with QoreX instead of a server-held dev wallet | Not built yet |

## Credits

- [`@qorechain/sdk`](https://www.npmjs.com/package/@qorechain/sdk) and [`@qorechain/evm`](https://www.npmjs.com/package/@qorechain/evm) 0.14.0 (Apache-2.0) for hybrid signing, windows, authenticators and ML-DSA-87.
- Patterns adapted from [qorechain/build-before-qday](https://github.com/qorechain/build-before-qday) (Apache-2.0): the window helper (`scripts/wallet.ts`), the `pqcVerify` vault (`TaskEscrow.sol`) and the bill-paying agent (`packages/core/src/agent-link.ts`).
- Hardhat 3, viem, Hono, React and Vite.

## License

[Apache-2.0](LICENSE)
