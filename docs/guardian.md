# Qorax Liquidity Guardian: post-quantum agents inside an on-chain mandate

The Guardian watches a treasury's liquidity and the real ETH/USD price, and acts only inside the mandate the owner signed on chain. Four roles run one session:

- the **watcher** buys signed data per call;
- the **analyst** decides;
- the **executor** asks the vault to trade;
- the **reporter** seals the session to the owner.

Everything they touch is post-quantum:

- Every data answer is ML-DSA-87 signed and checked against the provider key the chain holds.
- Every data payment is an ML-DSA-87 voucher on the QoreAgent L2.
- Every trade carries a report the vault checks with `pqcVerify`.
- The report is sealed with ML-KEM-1024 and anchored with an ML-DSA-87 signature that `pqcVerify` checks.

> **Test tokens, simulated market.** qETH and qUSD are testnet test tokens with no value. The other trades in the pool come from a simulated market bot. The ETH/USD price is real: the median of Coinbase, Kraken and Bitstamp.

Background:

- the contracts and the oracle: [defi.md](defi.md);
- the rollup and x402 over L2: [l2.md](l2.md);
- sealed deliverables: [deliverables.md](deliverables.md).

## 1. One session

```mermaid
sequenceDiagram
    participant O as Owner
    participant W as Watcher
    participant G as Gateway
    participant S as L2 sequencer
    participant A as Analyst (+ sandbox)
    participant E as Executor
    participant V as AgentVault
    participant R as DeliverableRegistry
    O->>S: AgentRollup.deposit(agent) when the agent's L2 balance is short
    O->>R: TaskEscrow.openTask(budget 0): names owner and agent for the report
    loop every tickSeconds, while the data budget lasts
      W->>G: POST /x402/oracle.price and /x402/pool.snapshot
      G-->>W: 402 (qorechain-exact, qorechain-l2)
      W->>S: voucher (ML-DSA-87), receipt (instant)
      W->>G: X-PAYMENT (receipt id): 200 + ML-DSA-87 signed answer
      W->>W: verifyPriceReport / verifyPoolSnapshot vs the provider key on chain
      A->>A: deviation, depth, impact at the cap, volatility, daily cap left: hold / rebalance / cash-out
      A->>G: every K ticks: data.analyze risk run (Docker locally, Vercel Sandbox hosted)
      E->>V: eth_call first, then rebalance(report, signature)
      V->>V: pqcVerify the report, caps, slippage: swap or refuse
    end
    S->>S: flush: the session's payments posted to L1
    E->>R: seal report to the owner's ML-KEM key, DeliverableData.post, anchor: token minted to the owner
```

### The roles, as built (`packages/guardian`)

**Watcher** (`live.ts`, `buy`). It buys `oracle.price` and `pool.snapshot` through `x402Fetch`, with `l2: { client: l2Client(net, { sequencerUrl }), prefer: "always" }`.

- **L2 only.** An L1 transfer is refused: `pay` throws. If the gateway does not offer `qorechain-l2`, nothing is paid.
- **Terms.** The terms are checked against CapabilityRegistry, using `discoverCapability` once per session and `requirementProblems` on each 402.
- **Signatures.** Each answer is verified off chain against the oracle provider's ML-DSA-87 key read from the chain (`QoreOracle.oracleProviderKey`):
  - the price with `verifyPriceReport`;
  - the snapshot with `verifyPoolSnapshot`.

  An answer that fails the check is never acted on.
- **The data budget.** The vault records `dataBudgetWei` but never sees an x402 payment, so it cannot enforce it. **The agent enforces it.**
  - Before every tick the watcher checks that two more calls fit in what is left (`DataBudget`).
  - What is left counts every paid call under the current mandate, including earlier sessions.
  - When it no longer fits, the watcher stops buying and the session ends.
  - A session whose budget is already used up starts nothing: no deposit, no task and no report, since each would cost the owner or the agent.
  - Through the control API that was checked live after the session below. `POST /api/guardian/sessions` started the guardian process, which answered "the mandate's data budget is used up (0.048 of 0.05 QOR): no session started", then `done`.
  - The gateway bounds each call by its published price; the Sentinel checks the total from the sequencer's receipts (§4).

**Analyst** (`analyst.ts`, pure). For each tick it computes:

- the pool's deviation from the oracle in bps;
- the price impact of a trade the size of the per-trade cap, each way;
- depth at 1% (from the snapshot);
- rolling volatility: the stdev of tick-to-tick log returns;
- today's cap left.

Then it decides:

- **cash-out** when the oracle is below `cashOutBelowPrice` and the vault holds qETH. It sells it all, if the pool pays at least the slippage floor;
- **hold** inside a 40 bps band (`GUARDIAN_REBALANCE_BPS`);
- otherwise **rebalance**:
  - It computes the constant-product input that moves the pool to the oracle price, fee included.
  - It clamps that input by the per-trade cap, then today's remaining cap, then the vault's balance.
  - It drops trades under 25 qUSD.
  - It sets `minOut = max(vault floor, expected − 1%)`.
  - It holds if the pool cannot pay the mandate's slippage floor.

Every K ticks it sends the session's ticks to `data.analyze` through the gateway (`/v1/invoke`, under the owner's signed grant for the session's task). The sandbox runs `RISK_PY` (numpy) and returns volatility, VaR 95, max drawdown and deviation stats. Where no sandbox exists, the analysis says so and the session goes on.

**Executor**.

- **Asks first.** It calls `dc.simulateRebalance` from the agent's address; a refusal becomes plain words with `describeRefusal()` and nothing is sent.
- **Trades.** It then sends `rebalance` in the agent's own EVM window, scoped to the vault and DeliverableRegistry only.
- **The report it carries.** It carries the tick's own paid, provider-signed report:
  - it is seconds old, against `maxAge` 600 s;
  - its round is the gateway's clock in ms, so it is newer than the oracle's stored round.
- **Limits.**
  - at most `maxTrades` per session (2);
  - a cooldown of K ticks after a trade.
- **The probe.** With `probe: "simulate" | "mine"`, the executor sends **one deliberate over-cap request** (per-trade cap + 1 qUSD), labelled as a probe everywhere. It asks by eth_call; with `mine` it also sends it, so the vault's refusal is on chain. This is a test of the mandate, not a strategy decision.

**Reporter**. At the end the sequencer is flushed (`POST /l2/flush`, or `ctx.l2.seq.flush()` hosted), and the receipts' batches are read back. The session report holds:

- every tick;
- every L2 receipt and batch;
- every decision, trade and refusal;
- the risk runs;
- the spend.

It is JSON. It is sealed to the owner's ML-KEM-1024 + X25519 key: the key published in AgentRegistry, else `OWNER_MLKEM_PUBLIC_KEY`, else derived from the owner's phrase. The owner posts it to DeliverableData. The agent anchors it in DeliverableRegistry, which `pqcVerify`s the agent's ML-DSA-87 signature and mints the token to the owner.

**The session's task.** DeliverableRegistry mints only for a TaskEscrow task with an owner and an agent. Each session therefore opens a task whose task id is the session id. Its budget is **0**, the smallest the contract accepts: nothing is deposited, so there is nothing to refund. The task only names who may deliver.

## 2. API (`apps/control` at `/api/guardian`, `apps/hosted` at `/api/guardian`)

The reads answer in the console's shapes (`apps/web/src/data/sources.ts`), re-declared in `packages/guardian/src/types.ts`.

| Route | Returns |
|---|---|
| `GET /pools` | `PoolRef[]`: the QoreAMM qETH/qUSD pool |
| `GET /mandates` | `Mandate[]`: one per owner vault, from `readVault` + its latest `MandateSet`. `id = keccak256(abi.encode(vault, mandateVersion))`; `dataSpentQor` = the paid data recorded since that `MandateSet` |
| `GET /positions` | `Position[]`: vault balances, valued at the oracle's stored price |
| `GET /ticks?pair=ETH%2FUSD&limit=200` | `OracleTick[]`, **newest last**, with `costUqor` and the extra optional fields `l2: { txId, status, batchIndex }`, `poolPrice`, `deviationBps`, `round`, `sessionId` |
| `GET /decisions?limit=100` | `Decision[]`, **newest first**. `txHash` (and `url`) for trades and the mined refusal; `tokenId` and `registry` once the session report is sealed (every decision of a session is in its report); `probe: true` marks the over-cap probe |
| `GET /agents` | `GuardianAgent[]` for watcher, analyst and executor. All three run under the agent's one key (0x0885…6219) |
| `GET /sessions` | `SessionSummary[]`, newest first (extra) |
| `GET /proposals/:token` | a mandate proposal from MCP `propose_mandate`, for the console to review (extra) |
| `POST /sessions` `{ vault?, minutes, tickSeconds }` | an NDJSON stream of `GuardianEvent` (below). One session at a time (409). Local: minutes ≤ 30; hosted: ≤ 4 (maxDuration 300 s) and behind the access code |
| `POST /sessions/stop` | local: stops the running session. The watcher stops buying, then the flush and the seal run. Hosted: 409, because a hosted session ends with its request |

**History.**

- **Locally.** History lives in the control API's store, `apps/control/data/guardian.json` (gitignored). A session runs **in its own process**: the control API spawns `packages/guardian/src/cli.ts session --json` and relays its lines. The control API never holds the agent's key; the guardian process reads the owner's and the agent's phrases from the env files, like `scripts/defi.ts` does.
- **Hosted.** History is this function instance's memory, plus what the chain rebuilds:
  - trades and cash-outs from the vault's `Rebalanced`/`CashedOut` events (`/decisions`, merged by tx hash);
  - the reports pushed to QoreOracle as ticks (`/ticks`, `verified: true` because `pqcVerify` accepted them on chain).

  The paid ticks of earlier hosted sessions are **not** rebuilt: the L2 receipts carry the payment, not the price.

### `GuardianEvent` (one JSON object per line)

Every event has `type`, `at` (ms epoch) and `sessionId`; the payload is flat. The TypeScript type is exported from `@qorax/guardian`.

| `type` | Payload |
|---|---|
| `setup` (extra) | `step` (`l2-balance` / `l2-deposit` / `task` / `risk-grant`), `detail`, `txHash?`, `url?` |
| `tick` | an `OracleTick` (`id`, `pair`, `price`, `signer`, `verified`, `costUqor`, `l2ReceiptId`, `l2`, `poolPrice`, `deviationBps`, `round`, `block`) + `seq` |
| `snapshot` | `seq`, `block`, `poolPrice`, `reserve0`, `reserve1`, `verified`, `costUqor`, `l2ReceiptId`, `deviationBps`, `depth1pctQeth?`, `depth1pctQusd?` |
| `analysis` | `seq`, `oraclePrice`, `poolPrice`, `deviationBps`, `impactAtCapBps {sellQeth, sellQusd}`, `volatilityBps`, `remainingDailyQusd`, `dataSpentQor`, `dataBudgetQor`, `recommendation` (hold/rebalance/cash-out), `reason`, `risk? {ok, backend, result, note}` |
| `decision` | a `Decision` (`id`, `agent`, `action`, `summary`, `withinMandate`, `oracleReportHash?`, `txHash?`, `url?`, `probe?`) |
| `trade` | `kind` (rebalance/cash-out), `txHash`, `url`, `zeroForOne`, `amountIn`, `amountOut` (wei), `oraclePrice`, `executionPrice`, `spentTodayQusd`, `round`, `gasUsed`, `costQor` |
| `refusal` | `reason` (the contract error), `plain` (`describeRefusal`), `source` (`simulation` = eth_call / `chain` = mined and reverted), `probe`, `txHash?`, `url?`, `gasUsed?`, `costQor?` |
| `l2batch` | `index`, `postedTx`, `url`, `payments`, `feeWei`, `status`, `sessionPayments`, `receiptIds` |
| `sealed` | `tokenId`, `registry`, `txHash`, `url`, `taskId`, `contentHash`, `sealedHash`, `dataTx?`, `dataUrl?`, `bytes`, `sealedBytes` |
| `error` | `stage` (watcher, mandate, setup, probe, l2, l2-flush, reporter), `message`. The session goes on where it can |
| `done` | `summary`: `SessionSummary` (ticks, paid calls, data spent and budget, trades, refusals, L2 batches, risk runs, sealed token, `stoppedBy`: time / stop / data-budget / mandate / error) |

## 3. MCP (`apps/mcp`): three tools

| Tool | What |
|---|---|
| `guardian_status` | Mandates, positions, the three agents, the latest tick and the last session (read-only) |
| `guardian_decisions` | The latest decisions, newest first, with trade transactions and the sealed report's token (read-only) |
| `propose_mandate` | Returns a permission card and an approval link (`<console>/#mandate-proposal=<token>`). The token is HMAC-sealed (`packages/guardian/src/proposal.ts`), expires in 30 minutes, and is checked by `GET /api/guardian/proposals/:token`. **It sets nothing.** As with `propose_task`, only the owner sets a mandate, by signing `setMandate` in the console or their wallet. Drafts are validated against the vault's own bounds (slippage ≤ 2,000 bps, daily ≥ per-trade, price-below cash-out only) |

## 4. Sentinel (`apps/sentinel/src/guardian.ts`)

Added to every scan, as areas `guardian` and `l2`. All checks are read-only.

- **Vault trades inside their mandate.** For every `Rebalanced`/`CashedOut`, the mandate in force at that block (the last `MandateSet` before it) is checked:
  - the executor;
  - `tradeQuote` ≤ the per-trade cap and `spentToday` ≤ the daily cap;
  - `amountOut` ≥ the slippage floor at the event's oracle price;
  - for a cash-out, the oracle price below the threshold.
- **Each trade's oracle report signed by the registered provider.**
  - The report and signature are decoded from the transaction's calldata.
  - Their round must equal the event's.
  - They are verified with ML-DSA-87 **off chain** against the provider key the chain holds. This repeats the vault's `pqcVerify` without trusting the contract.
- **L2:**
  - no batch rejected by a challenge (`BatchRejected`);
  - every `Claimed` exit claimed at or after its batch's `finalAt`;
  - **the agent's paid data under the current mandate within `dataBudgetWei`**: the sum of the agent's `oracle.price`/`pool.snapshot` receipts from the sequencer since the `MandateSet`, which needs `L2_SEQUENCER_URL`. Without it the check says "unchecked".

Run against the testnet after the session below:

| Check | Result |
|---|---|
| vault trades within their mandate | ok: 3/3 `Rebalanced` (the defi.md rebalance and this session's two) |
| oracle reports signed by the provider (ML-DSA-87, off chain) | ok: 3/3 verified |
| no batch rejected | ok: 6 batches on AgentRollup v2, none rejected |
| exits claimed after finality | ok: 1/1 |
| agent data spend within the data budget | ok: 0.048 of 0.05 QOR, 24 paid calls since the mandate |

## 5. Testnet session (qorechain-diana, 2026-12-01, 22:34 to 22:42 UTC)

**What ran.** Everything ran locally, against the testnet:

- the sequencer: `pnpm rollup l2 serve --port 8794 --interval 90000`, with `QORAX_CHAIN_LOCK`;
- the gateway: `PORT=8797 X402_L2=on L2_SEQUENCER_URL=http://127.0.0.1:8794`, with terms from CapabilityRegistry and `data.analyze` in Docker;
- the guardian:

  ```bash
  pnpm guardian session --minutes 6 --tick 30 --probe mine --probe-at 3 --max-trades 2 --cooldown 2 --risk-every 2
  ```

- the market bot, from the owner account (simulated trader): `pnpm defi:market --as-owner --trades 2 --interval 80`.

Every signing step took the shared chain lock.

**Two runs.**

- **Smoke run (22:34).** 4 ticks; trades off; no seal; the probe by eth_call only. It paid 8 calls over L2, settled in batch 2.
- **The session (22:36 to 22:41).** It ran until the mandate's data budget ran out: **0.048 of 0.05 QOR**. That budget includes the smoke run's 8 calls under the same mandate.

### Not reached: 100 paid ticks

The brief asked for a 10-minute session at 5-second ticks with at least 100 paid oracle and pool ticks. **The owner's mandate allows 0.05 QOR of paid data, which is 25 calls (12 ticks) at 0.002 QOR each.** The guardian refuses to buy past the mandate.

Raising the budget is an owner decision. The owner signs `setMandate`; everything else stays unchanged:

```bash
QORAX_CHAIN_LOCK=/private/tmp/qorax-chain.lock pnpm guardian prep --data-budget 0.42 --session-window
```

That transaction was **not** sent in this work: changing the owner's mandate is not ours to do. With it, the same command at `--minutes 11 --tick 5` buys up to 105 ticks, then stops at the new budget. The owner approved the change afterwards; the full session is in §5b.

## 5b. Full session (qorechain-diana, 2026-12-02, 03:13 to 03:23 UTC)

The owner approved raising the mandate's data budget to 0.42 QOR, everything else unchanged, and the session ran at 5-second ticks until that budget was spent.

**What ran:**
- `pnpm guardian prep --data-budget 0.42 --session-window`, owner-signed:
  - [owner window](https://explore.qore.network/tx/0C5DC6D3AF89AF4BA66855569A55BEF37065643B99B5D5CF0BB3B9A96B475BF7)
  - [setMandate](https://explore.qore.network/tx/0x1954dfa881f7161285252452df5e9c08cd71d0780ee7747651a20ee2bfc55603)
- the sequencer: `pnpm rollup l2 serve --port 8790 --interval 90000` (posts a batch every 90 s);
- the gateway: `X402_L2=on L2_SEQUENCER_URL=http://127.0.0.1:8790`, with `data.analyze` in Docker;
- the guardian:

  ```bash
  pnpm guardian session --minutes 11 --tick 5 --probe simulate --max-trades 2
  ```

- the market, simulated from the owner account and labelled as simulated: 4 random trades by `pnpm defi:market --as-owner --trades 4 --interval 120`, then one 0.5 qETH sale ([tx](https://explore.qore.network/tx/0x87e62cc92e3a3c0d4c54c27c5ec6262bebc2a95c9f2a858e80e026e5ce6ac180)) to push the pool past the 40 bps rebalance threshold.

**Result: 105 ticks, 210 paid L2 calls, 7 L2 batches, 2 rebalances, 1 refusal, 8 sandboxed risk runs, 1 sealed report. 0 bad signatures. The session stopped itself at the data budget: 0.42 of 0.42 QOR.**

**Setup:**
- [the owner deposits 0.418 QOR into AgentRollup for the agent](https://explore.qore.network/tx/0xbbcdddd701e13e2d5788f55294dc88962211fc247e8bcfb7ded0022ccbd7306f)
- [the session's TaskEscrow task, with no budget](https://explore.qore.network/tx/0x721b75cf407fec606b67a06d475757786ef41569fcd99e35922405fca1df49cc)
- [the agent's window](https://explore.qore.network/tx/E8C729C3A9CE032E5DE30375F42CB3F8F574A0F83938E90720C5FB86D4EE47DE)

**L2 batches** (AgentRollup v2). Payments per batch:

| Batch | Payments | Transaction |
|---|---:|---|
| #6 | 18 | [0x164d7c03…](https://explore.qore.network/tx/0x164d7c035c641a85dda71e6051d90bf0e41ffb4a244ad2651237d819ffa3388a) |
| #7 | 34 | [0x7e74a6f0…](https://explore.qore.network/tx/0x7e74a6f0dc3bc554dd25808bb8be074a636ca6c1cfbb87a10a9695f10fa5dda5) |
| #8 | 36 | [0xaa8ca821…](https://explore.qore.network/tx/0xaa8ca82109c90f7f297f8e2e152c3b990e30f6d2038bba44a91be159660fbe93) |
| #9 | 34 | [0x094123be…](https://explore.qore.network/tx/0x094123befc09d840bd186d694a1b3aa4ca40d8c4524e063899821b2d2e02ca42) |
| #10 | 34 | [0xa923aa00…](https://explore.qore.network/tx/0xa923aa00eb17df3b6be3aae8b608e6d005425cc20aec5c8214798892847778de) |
| #11 | 32 | [0xb2b80679…](https://explore.qore.network/tx/0xb2b8067984d3b644fb0d04c52adb9d47a4d45150e7fb6bba301b8aa1779c58a2) |
| #12 | 22 | [0xd2c79259…](https://explore.qore.network/tx/0xd2c79259f0f8941d4b67cab51232400966e19f5ddf69466a4da835601d3043c8) |

**Decisions:**
- **Rebalance 1:** the pool was above the oracle, so the executor sold 0.43 qETH for 717.51 qUSD at 1661.37 (oracle 1662.80). [tx](https://explore.qore.network/tx/0x2f3c2c3b03e5f0127013f4de8cae4059eb47943d8a965e551f5f205381379630)
- **Refusal (probe, eth_call, not mined):** 1,001 qUSD against the 1,000 qUSD per-trade cap gave `OverPerTxCap`. The mined version of this refusal is in §5.
- **Rebalance 2:** the pool was 80 bps below the oracle. The trade was clamped to the per-trade cap: 1,000 qUSD in, 0.60 qETH out at 1657.67 (oracle 1661.07). The pool came back to -21 bps. [tx](https://explore.qore.network/tx/0xb67170593d629a7802dc46bf03a90af174f8a1bd66aefc483ad2021fda95b1be)
- **Sealed session report, token #4:**
  - [anchor and mint](https://explore.qore.network/tx/0x1750733a5de1735b5c08557c0758a2c04cedb44431e13da291ec24ba36226761)
  - [sealed bytes on chain](https://explore.qore.network/tx/0x1f34060ae04d90710f5222c7adc8e38d10da212f2ec013a983537801982060b2)
  - `pnpm deliverable open 4` passed all checks (record, uri, escrow, signature, sealedBytes) and decrypted the report with the owner's seal key.

**L2 versus L1, this session.** 210 payments in 7 batches is 30 payments per batch on average.
- At about 0.0534 QOR per batch (§5 and docs/l2.md), settlement cost about **0.0018 QOR per paid call**.
- A plain L1 x402 transfer is about 0.0024 QOR, and an L1 TaskEscrow charge is about 0.029 QOR.
- So at 5-second ticks the L2 is about 1.3 times cheaper than plain L1 transfers and about 16 times cheaper than escrow charges, on top of instant, sequencer-signed receipts.
- Longer batch intervals or more feeds per tick widen the gap (docs/l2.md models 200 per batch).
- The 0.42 QOR of data fees is what the agent paid the provider, not settlement cost.

### Setup

| Step | Tx |
|---|---|
| Owner deposits 0.02 QOR into AgentRollup for the agent. Its L2 balance was 0.014, the session needed up to 0.034 | [0xdc9e0e1e…](https://explore.qore.network/tx/0xdc9e0e1e6aae806eba6a7096a57681f9d6a66020f129c0a5f11082a5031c3628) (78,901 gas) |
| Owner window for the session's task (rollup + TaskEscrow) | [96DD2007…](https://explore.qore.network/tx/96DD2007ADA27570B16375813F021E4182931456C9BD286BF29ED0AECF8581F3) |
| `TaskEscrow.openTask`: task = session `0xcf7b89cc…`, owner and agent, budget 0 | [0x46aaa7c1…](https://explore.qore.network/tx/0x46aaa7c17fd9a7a302859fc6370724517a0ccb82c4ae8ed32a73c2d0855f9354) (127,740 gas) |
| The owner's `data.analyze` grant for the session (off chain, ML-DSA-87 envelope to the gateway) | no tx |
| Agent window: the vault and DeliverableRegistry only, 6 txs | [4A0A9D19…](https://explore.qore.network/tx/4A0A9D19C09D94560DF52310FE0BEC36DF33D6217F76DE6004552122EC894027) |

### Ticks (each paid over L2, both signatures verified)

| Tick | Oracle (real ETH/USD) | Pool | Deviation | Analyst |
|---|---|---|---|---|
| 1 | 1,659.50 | 1,686.97 | +165 bps | rebalance (clamped to 1,000 qUSD) |
| 2 | 1,657.78 | 1,669.63 | +71 | hold: cooldown |
| 3 | 1,658.95 | 1,669.63 | +64 | the probe (below) |
| 4 | 1,661.03 | 1,669.63 | +51 | rebalance (863 qUSD, unclamped) |
| 5 | 1,659.66 | 1,661.02 | +8 | hold: inside the 40 bps band |
| 6 | 1,659.43 | 1,664.25 | +29 | hold |
| 7 | 1,653.44 | 1,664.25 | +65 | hold: session trade limit; the daily cap had 637 qUSD left |
| 8 | 1,654.19 | 1,664.25 | +60 | hold |
| 9 | not bought | | | **watcher stops: data budget exhausted** (0.048 + 0.004 > 0.05) |

Four sandboxed risk runs (ticks 2, 4, 6 and 8) went through the gateway in **Docker**. The last one returned: volatility 16.2 bps per tick, VaR95 28.4 bps, max drawdown −45.7 bps, mean deviation 64 bps.

### Trades, refusal, report

| What | Tx | Gas / cost |
|---|---|---|
| **Rebalance 1** (agent): sold 0.6025 qETH for 1,006.11 qUSD at 1,669.64 against the oracle's 1,659.50. 1,000 qUSD of trade value, which is the per-trade cap. The report was paid over L2 and verified on chain by `pqcVerify` | [0x88fc65a3…](https://explore.qore.network/tx/0x88fc65a3b7248a3e8ab8e6c03f2ae3caaa0e3c3d1c305aa9480f2a92176ad501) | 367,816 / 0.0414 QOR |
| **Refusal, mined** (agent's deliberate probe): 1,001 qUSD against the 1,000 cap. The vault reverted with `OverPerTxCap(1001e18, 1000e18)`, "the trade is larger than the mandate's per-transaction cap". Simulated first by eth_call (same answer) | [0x7a818cd8…](https://explore.qore.network/tx/0x7a818cd85e6c203c5577813da0e10d80cf1b655f0e526325cb0e46d907d319cf) (status: reverted) | 271,895 / 0.0306 QOR |
| **Rebalance 2** (agent): sold 0.5196 qETH for 862.73 qUSD at 1,660.33 against the oracle's 1,661.03 (4 bps under, within 150). Day total 2,363.08 qUSD | [0x96e0a870…](https://explore.qore.network/tx/0x96e0a87000581ccc44180a1c8fee22c9409daa7b1ad0c8a1e2faf3fe0b4ffe97) | 368,008 / 0.0414 QOR |
| Simulated market (owner account): sold 0.4317 qETH; sold 325.56 qUSD | [0xe7ab651f…](https://explore.qore.network/tx/0xe7ab651fc445c2ac6c5df4a0568db276734fa2a188ccf7effe689e714c937863), [0x7b9676a4…](https://explore.qore.network/tx/0x7b9676a4380631832635652d49cb1a532a4a25c5ecbf9e70849a2f486632504c) | 0.0097 QOR each |
| Sealed report posted to DeliverableData (owner; 18,290 B of JSON, sealed with ML-KEM-1024 + X25519) | [0x457168af…](https://explore.qore.network/tx/0x457168af52fd968ebe622c8e05f6a6c80dfb21a3d245e8479786ce57a06bcff2) | 147,264 / 0.0166 QOR |
| **Anchored and minted: token #3** of DeliverableRegistry [`0x79Fa…feB6`](https://explore.qore.network/address/0x79Fa108AF605bA093Dc5aa0Ad59F11a14206feB6), owned by the owner. The agent's ML-DSA-87 signature was checked by `pqcVerify` | [0x62802efe…](https://explore.qore.network/tx/0x62802efe74cb90a0082d4257fbc53b0ca71f66fd9598f6ba64db782a84f0b4f3) | 481,401 / 0.0542 QOR |

`pnpm deliverable open 3` then checked the token from the chain: record, uri, escrow, the signature (off chain, against the agent's key on chain) and the sealed bytes all **ok**. It opened the report with the owner's seal key and found 8 ticks, 16 L2 receipts, 10 decisions, 2 trades and 2 refusals.

### L2 batches (AgentRollup v2, sequencer `0xc7e1…3d28`)

| Batch | Payments | Gas | Fee | Tx |
|---|---|---|---|---|
| 2 (smoke run) | 8 | 474,970 | 0.0534 | [0x61df1997…](https://explore.qore.network/tx/0x61df1997dede3e40fa5d3bde817a591b4882c268de3dcae06b1613d5599e84b9) |
| 3 (with the owner's deposit) | 4 | 479,632 | 0.0540 | [0xa48d9041…](https://explore.qore.network/tx/0xa48d904122cccd1dca00acf89896a66b35b6efba0682031b30634d3ec8b929ed) |
| 4 | 6 | 474,718 | 0.0534 | [0xc245e64f…](https://explore.qore.network/tx/0xc245e64f073fa49f8ad3ea7bc5c2e35c313a2669d545de0801ae79f6df0cfe2a) |
| 5 (the session's final flush) | 6 | 475,066 | 0.0534 | [0xab8d6c1a…](https://explore.qore.network/tx/0xab8d6c1afcafa90f56314303317146a9aa3d18b55530b37ba759652d17fdf305) |

Each batch carries one ML-DSA-87 voucher (4,718 B), whatever the number of payments, and the sequencer's signature, checked by `pqcVerify`. All 24 paid calls are on L1.

### L2 versus L1 cost of the data, measured

| Way to pay one 0.002 QOR data call | Cost per call |
|---|---|
| **This session on the L2** (16 calls in batches 3 to 5: 0.1608 QOR of batch fees) | **0.0101 QOR** |
| … including the owner windows the batches needed (3 × 0.12, see below) | 0.0326 QOR |
| L1 x402, `qorechain-exact`: one native transfer per call, 21,000 gas at 112.5 gwei (computed) | 0.0024 QOR |
| L1 `TaskEscrow.charge` (257,989 gas, measured in [rollup.md](rollup.md)) | 0.029 QOR |
| The L2 at this session's planned rate (5 s ticks, 90 s batches: about 36 calls per batch, at the measured 0.0534 per batch) | about 0.0015 QOR |

**How to read this.**

- At 30-second ticks a batch carried only 4 to 6 payments. A batch costs about 0.053 QOR whatever it carries, so per call the L2 was **4 times dearer than a plain L1 x402 transfer**, and still 3 times cheaper than escrow settlement.
- The L2 beats an L1 transfer from about 23 payments per batch, which is the 5-second-tick session the budget did not allow.
- What the L2 gives regardless:
  - instant receipts;
  - no EVM window or gas for the agent per call: the agent spent **0 QOR** on its 24 data payments;
  - one ML-DSA-87 voucher on L1 per batch, instead of 24 transactions.

**Windows dominated the owner's cost.** Six owner windows at 0.12 QOR each, 0.72 QOR in all, came from:

- the session's task;
- the market bot;
- three batch posts;
- the data post.

The cause is two things together:

- the shared owner account's scoped windows replace each other;
- `ensureWindowFor` (in core) opens a window sized for one more transaction.

`pnpm guardian prep --session-window` opens one owner window for the whole session: the vault, the rollup, TaskEscrow, DeliverableData, the pool and the tokens, with 40 txs. It was not run here.

### QOR spent (sums of our own transactions; gas at 112.5 gwei)

| Account | Spent | What |
|---|---|---|
| Owner | **1.0135 QOR** | 6 windows: 0.72. 4 L2 batches: 0.2142. Rollup deposit: 0.02 (paid on to the gateway's L2 account as data fees). openTask: 0.0144. Data post: 0.0166. Deposit gas: 0.0089. Two simulated market trades: 0.0195. The balance went from 34.4157 to 33.4556 over the session, plus 0.0534 for the smoke batch before it |
| Agent | **0.2875 QOR** | Window: 0.12. Two rebalances: 0.0828. The mined probe: 0.0306. The anchor: 0.0542. That matches its balance going from 1.248268 to 0.960742 exactly. Its data payments came from its L2 balance: 0.048 QOR to the gateway, on L2 |
| Gateway | 0 | Signs only. It earned 0.048 QOR on L2 |

## 6. Running it

### Locally

```bash
# 1. the sequencer (owner signs batches; takes the lock per batch)
QORAX_CHAIN_LOCK=/private/tmp/qorax-chain.lock pnpm rollup l2 serve --port 8790 --interval 90000
#    (or run it inside the control API: L2_SEQUENCER=on pnpm control)
# 2. the gateway, offering qorechain-l2 next to L1 (terms from CapabilityRegistry); data.analyze needs Docker
#    and the sandbox image (pnpm sandbox:build-image)
L2_SEQUENCER_URL=http://127.0.0.1:8790 pnpm gateway
# 3a. from the console: the control API spawns the guardian process per session
L2_SEQUENCER_URL=http://127.0.0.1:8790 QORAX_CHAIN_LOCK=/private/tmp/qorax-chain.lock pnpm control
curl -N -X POST http://127.0.0.1:8788/api/guardian/sessions -H 'content-type: application/json' \
     -d '{"minutes":10,"tickSeconds":5}'
curl -X POST http://127.0.0.1:8788/api/guardian/sessions/stop -H 'content-type: application/json' -d '{}'
# 3b. or directly
QORAX_CHAIN_LOCK=/private/tmp/qorax-chain.lock pnpm guardian session --minutes 10 --tick 5 --probe simulate \
     --gateway http://127.0.0.1:8787 --sequencer http://127.0.0.1:8790
# optional: simulated market activity (test tokens) and the owner's one-window setup
QORAX_CHAIN_LOCK=/private/tmp/qorax-chain.lock pnpm defi:market --as-owner --trades 3 --interval 90
QORAX_CHAIN_LOCK=/private/tmp/qorax-chain.lock pnpm guardian prep --session-window
pnpm guardian status
```

### Hosted

On the Vercel function, the hosted session uses the in-process gateway and, with `L2_SEQUENCER=on`, the in-process sequencer. It flushes it before the stream ends, so no receipt outlives the instance.

```bash
curl -N -X POST https://<deployment>/api/guardian/sessions -H 'content-type: application/json' \
     -H 'x-qorax-access: <CONTROL_ACCESS_CODE>' -d '{"minutes":4,"tickSeconds":8}'
```

Things to know:

- **Limits.** At most 4 minutes per request. `data.analyze` runs in Vercel Sandbox, through the request's OIDC token.
- **Not yet deployed.** The hosted routes are built, typecheck and pass `pnpm build:vercel`, but **are not deployed**: Vercel settings are not ours to change. The hosted function also needs `L2_SEQUENCER=on`, or an outside `L2_SEQUENCER_URL`.

### Settings

All are optional, in the root `.env`:

| Setting | Meaning |
|---|---|
| `GUARDIAN_PROBE` | `off`, `simulate` or `mine` |
| `GUARDIAN_MAX_TRADES` | trades per session (default 2) |
| `GUARDIAN_RISK_EVERY` | a sandboxed risk run every K ticks (default 12) |
| `GUARDIAN_REBALANCE_BPS` | act when the pool is this many bps from the oracle (default 40) |
| `GUARDIAN_COOLDOWN_TICKS` | ticks to wait after a trade (default 6) |
| `GUARDIAN_HISTORY_FILE` | where the CLI writes history (default `apps/control/data/guardian.json`) |
| `OWNER_MLKEM_PUBLIC_KEY` | the owner's seal key, if not published in AgentRegistry |
| `SENTINEL_OWNER_ADDRESS` | the owner whose vaults `pnpm sentinel` checks |

The sequencer and gateway settings are in [l2.md](l2.md) §8.

## 7. Tests

| Suite | Count | Covers |
|---|---|---|
| `packages/guardian/src/analyst.test.ts` | 12 | Each boundary has its own test: hold/rebalance at 39/41 bps; the constant-product target; the per-trade cap, then the daily cap, then the vault balance; dust; minOut ≥ the vault floor; a slippage-bound hold (5 bps) against the same trade allowed at 150; cash-out just below/above the price, an empty vault, the rule off, a thin pool; paused, expired, not the executor; impact at the cap; volatility; the data budget stopping at exactly 25 calls and at "two calls must fit" |
| `packages/guardian/src/api.test.ts` | 8 | A full session against a fake vault: every event type, the per-tx clamp, the probe simulated then mined, the flush, the sealed decisions. The data-budget stop (prior spend counted, flush and seal still run), and a used-up budget starting nothing. History ordering and sealing. The GET shapes key by key against the console's interfaces. NDJSON streaming, validation and the one-session rule. The spawned (local) session relay. Mandate proposals: seal, tamper, expiry, validation |
| `apps/mcp/src/guardian-tools.test.ts` | 3 | `guardian_status`, `guardian_decisions`, `propose_mandate` (a link, sets nothing), and polite failure without a guardian |

## 8. Real, simulated, not done

| Part | Status |
|---|---|
| Paid oracle and pool ticks over x402 on the L2, ML-DSA-87 verified, budget-bound | **Real**: 24 calls (8 smoke, 16 session), batches 2 to 5 |
| The data-budget stop | **Real**: the session ended at 0.048 of 0.05 QOR; the Sentinel recomputed it from the sequencer's receipts |
| Mandated rebalances with paid, provider-signed reports | **Real**: 2, verified by `pqcVerify` on chain and by the Sentinel off chain |
| A refusal by the vault | **Real, mined**: the executor's deliberate over-cap probe, reverted with `OverPerTxCap` |
| Sandboxed risk runs (`data.analyze` through the gateway) | **Real, Docker locally** (4 runs). Vercel Sandbox (hosted) not run |
| The sealed session report, minted to the owner | **Real**: token #3; verified and opened from the chain |
| Market activity | **Simulated**: the market bot, from the owner account (the bot's own account is still unfunded), on test tokens |
| 100+ paid ticks in a 10-minute, 5 s session | **Not done**: the mandate's data budget (0.05 QOR = 25 calls) forbids it, and raising it is the owner's decision (`pnpm guardian prep --data-budget 0.42`) |
| A cash-out | **Not exercised** on testnet: ETH stayed far above 1,340.73. Covered by unit tests and the contract tests in [defi.md](defi.md) |
| Hosted sessions | **Built and tested in process, not deployed** |
| The roles as separate keys | **Not done**: watcher, analyst and executor are roles in one process under the agent's one key. Locally that process also reads the owner's phrase for the owner's steps (top-up, task, data post) |
