# Metrics

Measured by `pnpm metrics` on 2026-12-01 at 20:27:32 UTC, on QoreChain testnet `qorechain-diana` (EVM chain id 9800) and the development machine (macOS, Node 24.5.0). Every figure below is a measurement with its source; where nothing was measured, it says so. Blueprint section 19.

Rerun: `pnpm metrics` (add `--build` to rebuild the Vercel bundle before the leak scan). Runtime data (task store, receipts, deliverables) is read from `QORAX_DATA_ROOT` when set, and the rollup's saved runs from `SENTINEL_ROLLUP_DATA`.

## 1. Task completion and time from request to deliverable

| Measure | Value | Source and conditions |
|---|---|---|
| Tasks run through the local console | 4: 3 done, 1 closed | The control API's task store (`apps/control/data/tasks.json`) on the development machine. "closed" tasks ran and were refunded; a "failed" task stopped before its deck. |
| Completion rate, local console | **75%** (3 of 4 produced a deck) | Same store: a task counts as complete when it reached its `done` step. |
| Request to deliverable, local console | median **21 s**, range 10 s to 24 s (3 tasks) | From the console's request (`createdAt`) to the deck being written (`done`), including the deposit, the grant, research and two settlements on testnet. |
| Escrow tasks on chain | 13 opened, 11 reached the outline step | Every TaskOpened event of TaskEscrow `0x1ef2…69c0` (blocks 10990000–11106989). Includes hosted and MCP runs, which keep no server-side store, and the attack run's task (no charges by design). |
| Deposit to last settlement, on chain | median **14 s**, range 7 s to 119 s (11 tasks) | Block timestamps of the `openTask` transaction and of the task's last `Charged` event. |

## 2. Capabilities and invocations

| Measure | Value | Source and conditions |
|---|---|---|
| Capability versions on chain | **7**: research.competitors@1.0.0 (active, 0.5 QOR), docs.outline@1.0.0 (active, 0.25 QOR), model.claude@1.0.0 (active, 0.1 QOR), data.analyze@1.0.0 (active, 0.25 QOR), gen.pricing-compare@1.0.0 (active, 0.05 QOR), gen.pricing-compare@1.0.1 (revoked, 0.05 QOR), skill.competitor-pricing-deck@1.0.0 (active, 0 QOR) | CapabilityRegistry views, read at block 11106989. Every stored manifest hashes to its stored hash. Of the 3 latest versions this checkout's gateway serves, 3 carry the artifact hash of its code; the others come from other providers or workstreams and were not compared. |
| Capabilities the gateway serves | 3: research.competitors, docs.outline, model.claude | `apps/gateway/src/capabilities.ts` in this checkout. |
| Paid invocations settled in TaskEscrow | **25**: 13 docs.outline or data.analyze, 12 research.competitors | `Charged` events carry only the amount, so each is named by price; capabilities that share a price are listed together. |
| Paid invocations over x402 | **2** | Native transfers to the provider's payTo, found through the QoreChain REST index (`ethereum_tx.recipient`). |
| Cross-agent delegation | 3 delegated grant(s) on 1 task(s), 4 grants in all; 3 settled invocation(s) on those tasks | PolicyManager `GrantRecorded` events with depth > 0. TaskEscrow pays only the task's own agent, so a child agent's calls settle through the parent's receipts and cannot be attributed to the child from chain data alone. |

## 3. Unauthorized attempts blocked

| Measure | Value | Source and conditions |
|---|---|---|
| Attack attempts in the live run | **35** | `pnpm attack` on qorechain-diana, 2026-12-01 19:57 to 20:05 UTC (docs/attack-evidence.md). Setup steps and the two invalid self-payment attempts are not counted. |
| Refused | **35 of 35 (100%)** | Each refusal is a revert reason, a chain rejection or a gateway/guard refusal, listed with its transaction where one exists. |
| By layer | gateway redaction: 1; gateway grant: 1; gateway nonce: 1; gateway identity: 2; egress guard: 9; gateway x402: 1; CapabilityRegistry + manifest signature: 1; sandbox (Docker, --network none, read-only, uid 65534): 10; TaskEscrow pqcVerify: 2; TaskEscrow: 3; chain (hybrid signatures): 1; EVM window: 1; smart account spending rules: 1; smart account: 1 | |
| Documented gaps found by the run | 2 | (1) A malformed sender address makes the gateway's key lookup throw: the request is refused with HTTP 500, not 401, and leaves no audit event. (2) `agentPay` reported a payment the chain refused as paid; fixed in `packages/core/src/agent-link.ts`. See docs/sentinel.md. |
| Sentinel scan of the chain | 14/14 invariant checks held; findings: 0 critical, 0 high, 1 medium, 0 low, 8 info | `pnpm sentinel scan` at 2026-12-01T20:28:28.911Z, 12 log chunks, 79 reads, 0 rate-limited. |

## 4. Maximum spend under concurrent execution

| Test | Result | Conditions |
|---|---|---|
| TaskEscrow, one task | **3 of 20** 1-QOR charges settled in one block, 17 reverted; spent 3 QOR of a 3 QOR budget; the provider received exactly 3 QOR | `contracts/test/Concurrency.ts`, Hardhat EDR (automine off, nonces set up front, one `evm_mine`), MockQorePQC installed at the real precompile addresses. |
| TaskEscrow, two tasks in one block | 6 of 18 settled; spent 2 and 1 QOR of budgets 2 and 1 QOR; a receipt sent twice in the block settled once; a stranger's 4 charges all reverted | Same. |
| Gateway, one grant | **3 of 20** simultaneous invokes served for `maxCalls` 3; provider called 3×; receipts worth 0.3 QOR signed (allowed 0.3 QOR) | In-process gateway, real ML-DSA-87 envelopes, a model provider that answers after 50 ms so every request is in flight at once (`apps/sentinel/src/concurrency.ts`, 177 ms). |
| Gateway, before this fix | 20 of 20 served for `maxCalls` 3; 2.0 QOR of receipts signed against 0.3 QOR allowed | Same harness against the gateway at `fea704e` (the call counter was incremented after the provider answered). The money was still bounded by TaskEscrow's per-call cap and budget; the gateway's own call limit was not. Fixed by reserving the call before awaiting the provider. |

## 5. Credential leakage

**No leak found** in 54 files (7.4 MB), checked for 17 secret values (every secret in the root, gateway and agent env files, the secp256k1 and ML-DSA-87 keys derived from each recovery phrase, and the gateway vault's credentials, compared in memory and never printed) and 11 key formats (Anthropic API key (sk-ant-…), OpenAI-style secret key (sk-…), Tavily API key (tvly-…), PEM private key, AWS access key id, GitHub token, Vercel Blob token, QoreChain PQC recovery code (QRC1-…), private key field, Bearer credential, BIP-39 recovery phrase).

| Target | Files | Hits | Notes |
|---|---|---|---|
| logs and evidence | 20 | 0 | `<data>/.claude/worktrees/agent-a75db0e266c96380e/apps/rollup/data`, `apps/sentinel/data`, `<data>/apps/sentinel/data`, `<data>/apps/control/data/connect` |
| receipts | 2 | 0 | `<data>/apps/agent/.receipts` |
| task files | 1 | 0 | `<data>/apps/control/data/tasks.json` |
| deliverables | 8 | 0 | `<data>/apps/agent/out`, `<data>/.deliverables` |
| built Vercel bundle | 6 | 0 | `.vercel/output` |
| published docs | 13 | 0 | `docs`, `README.md` |
| attack run evidence (gateway audit lines included) | 1 | 0 |  |
| live console assets | 3 | 0 | `https://qorax-navy.vercel.app` |

Prompts: the agent's planner prompt is built from the goal and tool results only, and the model turn goes through the gateway, whose response is scrubbed like any tool's. The tool responses of the attack run (a provider that echoes its key) reached the agent with 0 credential values (docs/attack-evidence.md).

## 6. Token usage and latency of model turns

**Not measured: Claude has not run on testnet.** 0 of 25 settled invocations were `model.claude` turns, and the gateway has no Anthropic key configured, so every run used the scripted plan. The gateway's model capability returns the API's `usage` block with each turn and the planner is unit-tested; with a key set, each turn's tokens would be in the receipts' results and its latency in the audit stream. No before/after comparison of deterministic compilation exists yet.

## 7. L1 versus rollup: cost, throughput, finality

From the rollup benchmark (`pnpm --filter @qorax/rollup bench 64 --days 3`, run 2026-12-01T19:02:46.345Z, read-only; method in docs/rollup.md §6). L1 figures are medians of 20 real `TaskEscrow.charge` transactions; rollup figures are medians of other teams' real qledger-v1 transactions (Qorax has no registered rollup: 10,000 QOR stake).

| N = 64 charges | L1 TaskEscrow.charge | Rollup, one post per tx | Rollup, 2 posts per tx (observed median) |
|---|---|---|---|
| L1 txs for N charges | 65 (openTask + charges) | 66 (deposit + posts + batches) | 34 |
| Cost for N charges (QOR) | 1.8764 | 7.1713 | 5.5185 |
| Cost per charge, all txs included (QOR) | 0.029318 | 0.112052 | 0.086227 |
| Provider paid (final) after | 1 block (1.5 s) | batch + challenge window: 61 min, then a withdrawal tx | same |
| L1 capacity per block | 1938 charges by gas; 1,000 per window | 138 transfer posts (512 KiB/block, all rollups); 64 entries/batch, 10 batches/block | same |
| Per-payment signature | secp256k1 inside an ML-DSA-87-authorised window; receipt ML-DSA-87 (pqcVerify) | ML-DSA-44 per transfer; batch anchor ML-DSA-87 | same |

Local throughput on the development machine (real ML-DSA code, simulated L1): admitting 64 charges took 4021 ms, building and anchoring the batch 374 ms, the watchtower replay 291 ms.

## 8. Verified receipts, withdrawals and invalid-batch detection

| Measure | Value | Source and conditions |
|---|---|---|
| Gateway receipts re-verified off chain | **25 of 25** settled charges (0 failed, 0 not checked) | The Sentinel decodes each `charge` call's calldata and checks the gateway's ML-DSA-87 signature itself against the key in `pqcKeyStatus`, independently of the contract's `pqcVerify`. |
| Saved receipts verified | 2 of 2 (2 settled) | `apps/agent/.receipts` on the development machine. |
| Settlements the console recorded that exist on chain | 6/6 found | Control task store cross-checked against `Charged` events. |
| Accounting invariants | all hold (10 checks) | Spent ≤ budget, per-call cap, approved providers, refunds, contract state, one payment per receipt across TaskEscrow / ReceiptRegistry / rollup, and a replay through `@qorax/rollup`'s accounting rule. |
| Rollup withdrawals | 20/20 steps of the last run passed, including a paid withdrawal and a refused second payment (simulated L1) | `pnpm rollup demo`, local simulation of x/rdk (docs/rollup.md §5). |
| Invalid batches detected | 4 real invalid batches in other teams' rollups re-judged as fraud; 3 live audits, verdicts qday-w4-zvtdw: {"valid":1}; coherence-diana: {"valid":4}; veil-pay-1: {"valid":8} | The watchtower's saved history and audits (docs/rollup.md §5); read by the Sentinel. |
