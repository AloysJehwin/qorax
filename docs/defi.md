# Liquidity Guardian: DeFi primitives and the post-quantum oracle

Qorax Liquidity Guardian lets AI agents look after a user's tokens on QoreChain, but only inside rules the user signed on chain. This page covers the parts the agents trade through:

- two **test tokens**;
- a **pool**, QoreAMM;
- a **post-quantum price oracle**, QoreOracle;
- the **vault**, AgentVault, which enforces the user's mandate;
- two **paid data capabilities** at the gateway: `oracle.price` and `pool.snapshot`;
- a bot of **simulated traders** that keeps the pool moving.

Everything here runs on the QoreChain **Diana testnet** (EVM chain id 9800).

> **Test tokens only.** qUSD and qETH are testnet test tokens with no value. They are not stablecoins, not wrapped ETH and not redeemable for anything. The "traders" moving the pool are a bot, labelled as simulated everywhere. Only the oracle's ETH/USD price is real: it comes from public exchange tickers.

## How the pieces fit

```mermaid
flowchart LR
    U[User / owner] -- deposit, mandate, withdraw --> V[AgentVault]
    W[Watcher agent] -- x402, 0.002 QOR per call --> G[Gateway]
    G -- egress guard --> X[Coinbase, Kraken, Bitstamp]
    G -- ML-DSA-87 signed report --> W
    G -- reads, signs --> P[QoreAMM qETH/qUSD]
    E[Executor agent] -- rebalance(report, signature) --> V
    V -- push: pqcVerify --> O[QoreOracle]
    V -- swap within the mandate --> P
    B[Market bot, simulated] -- random swaps --> P
```

1. The owner creates a vault, deposits qETH and qUSD, and sets a mandate: who may trade, through which pool, how much per trade and per day, the worst price allowed against the oracle, when it expires, an optional cash-out price, and a data budget.
2. A watcher agent buys price reports (`oracle.price`) and pool snapshots (`pool.snapshot`) from the gateway, per call.
3. The executor agent asks the vault to trade and hands it the signed price report.
4. The vault has the oracle check the report's ML-DSA-87 signature on chain (`pqcVerify`), checks every rule of the mandate, and only then swaps.

## The contracts

All five are live on Diana. They were deployed from the owner account on 2026-12-01 with solc 0.8.28 and the optimizer at 200 runs (`pnpm defi:deploy`). The addresses are built into `@qorax/core` (`DEFI_DEPLOYMENTS`), so no settings are needed. The record with every transaction is `contracts/deployments/testnet.defi.json`.

| Contract | Address | What it does |
|---|---|---|
| qUSD (QoraxTestToken) | [`0x9B2C181a2d2790292C21b248237b131AfDd7ebE1`](https://explore.qore.network/address/0x9B2C181a2d2790292C21b248237b131AfDd7ebE1) | "Qorax Test USD (testnet, no value)", 18 decimals |
| qETH (QoraxTestToken) | [`0x752645E62F049D17a95eba7A6E5c38D50dd14090`](https://explore.qore.network/address/0x752645E62F049D17a95eba7A6E5c38D50dd14090) | "Qorax Test ETH (testnet, no value)", 18 decimals |
| QoreAMM | [`0xA0b6DDF5900D983BcEC923198244c4c46B5a4505`](https://explore.qore.network/address/0xA0b6DDF5900D983BcEC923198244c4c46B5a4505) | qETH/qUSD constant-product pool and its LP token "qLP" |
| QoreOracle | [`0x8537015645c1e47F36038d13199093a39aD92Ea4`](https://explore.qore.network/address/0x8537015645c1e47F36038d13199093a39aD92Ea4) | Post-quantum pull oracle; provider = AgentRegistry identity #2; reports go stale after 600 s |
| AgentVaultFactory | [`0xE38758E5711f8e50125A94e5eEE47152f95eBC77`](https://explore.qore.network/address/0xE38758E5711f8e50125A94e5eEE47152f95eBC77) | Deploys one AgentVault per call, owned by the caller |
| The owner's AgentVault | [`0x2deF20F3914cd43A665FC32Cf575908e0241e123`](https://explore.qore.network/address/0x2deF20F3914cd43A665FC32Cf575908e0241e123) | Created by the factory for the owner account |

The sources are in `contracts/contracts/defi/`.

### Test tokens (QoraxTestToken)

- **Faucet.** Anyone can call `faucet()`. It gives 1,000 qUSD or 1 qETH per call. Each address can take at most 10,000 qUSD or 5 qETH per UTC day. `faucetRemaining(address)` says what is left today.
- **Minting.** Only the deployer (`minter`) can mint other amounts. That is how the pool was seeded.
- **Labels.** The name says "testnet, no value", and `NOTICE()` says it on chain too.

### QoreAMM

A constant-product pool (x × y = k), like Uniswap v2, for one pair.

- **Prices.** token0 is the base (qETH) and token1 the quote (qUSD). Prices are qUSD per qETH, scaled by 1e8, the same as the oracle's.
- **Fee.** Every swap pays 0.3%. The fee stays in the pool, so liquidity providers earn it.
- **Liquidity.** `addLiquidity` takes the amounts at the pool's ratio and mints LP tokens; the first deposit locks 1,000 LP units forever. `removeLiquidity` burns LP tokens for a proportional share of both reserves.
- **Swaps.** `swap(zeroForOne, amountIn, minOut, to)` reverts with `InsufficientOutput` when less than `minOut` would come out.

Views for monitoring:

| View | Answers |
|---|---|
| `getReserves()` | both reserves and when they last changed |
| `spotPrice()` | qUSD per qETH now, 1e8 |
| `getAmountOut(zeroForOne, amountIn)` | what a swap returns now, after the fee |
| `quote(zeroForOne, amountIn)` | what comes out, the execution price, how much worse than spot that is (fee included, in bps), and the spot price after |
| `depth(zeroForOne, impactBps)` | how much of the input token moves the price by `impactBps` |

Events: `Sync(reserve0, reserve1, spotPrice)` on every change, `Swap(sender, to, zeroForOne, amountIn, amountOut, reserve0, reserve1, spotPrice)`, `Mint` and `Burn`. A watcher can rebuild the pool's history from Sync alone.

### QoreOracle: a post-quantum pull oracle

The oracle provider signs price reports off chain. Whoever needs a price carries the latest report and its signature into their own transaction, and the contract checks the signature there. That is what "pull" means: nobody has to keep pushing prices on a schedule.

**A report** is five fields:

| Field | Meaning |
|---|---|
| `pair` | `keccak256("ETH/USD")` |
| `price` | USD per ETH, scaled by 1e8 |
| `timestamp` | when the provider observed it (unix seconds) |
| `round` | a number that only goes up; the gateway uses its clock in milliseconds |
| `sourcesHash` | `keccak256` of the canonical JSON of what each source answered |

**What is signed.** The provider signs these exact bytes with ML-DSA-87:

```
abi.encode(keccak256("qorax:oracle-report:v1"), chainid, oracle address, pair, price, timestamp, round, sourcesHash)
```

The domain tag, the chain id and the oracle's own address are inside, so a report signed for another chain, another oracle or another purpose is worthless here. `reportMessage(report)` returns the bytes from the contract. The TypeScript twin is `oracleReportMessage` in `packages/core/src/defi-messages.ts`. A Hardhat test checks both agree byte for byte, and on testnet the live contract returned the same bytes as the gateway's code.

**Who may sign.** The provider is an identity in AgentRegistry: #2, the gateway (`qor1srjnl4tw8fqe2ly740ghs9agh24k3a50jr9c87`). For each report the oracle:

1. reads the identity's EVM address from AgentRegistry and refuses a revoked identity (`ProviderInactive`);
2. reads that address's ML-DSA-87 key from the chain's PQC module (`pqcKeyStatus`, precompile `0x…0a02`). The key never comes from the caller. A key that isn't registered and proven is refused;
3. checks the signature with `pqcVerify` (precompile `0x…0a01`). A missing precompile makes the call revert, so the check fails closed;
4. refuses a key that differs from the one the identity recorded (`ProviderKeyRotated`).

We reused the gateway's identity rather than registering a new one. The gateway is what sells `oracle.price`, it already has a proven ML-DSA-87 key and an identity, and signing costs no gas, so its small balance (0.88 QOR) is never touched.

**Freshness and order.**

- A report older than `maxAge` (600 s) is refused (`StaleReport`), and so is one dated more than 120 s ahead (`ReportFromFuture`).
- `verifyReport(report, signature)` is a view: any contract can call it to use a price, and it stores nothing.
- `push(report, signature)` also stores the report as the pair's latest. Rounds only go forward:
  - an older round is refused (`OldRound`);
  - the current round is accepted again only if it is exactly the same report (`RoundConflict` otherwise), so contracts can pass the latest report through;
  - a newer round with an older timestamp is refused too (`OlderThanLatest`).
- `freshPrice(pair)` returns the stored price, or reverts once it is stale.

### AgentVault: the mandate, enforced on chain

Each owner gets their own vault from the factory (`createVault`). The agent never holds the funds: it can only ask the vault to swap, and the vault refuses anything outside the mandate.

**The mandate** (`setMandate(mandate, pools)`, owner only):

| Field | Meaning |
|---|---|
| `executor` | the agent's EVM address, the only account that can trade |
| `expiresAt` | no trade after this |
| `pair` | the oracle pair the pools trade |
| `maxTradeQuotePerTx` | the largest trade, valued in qUSD at the oracle price |
| `maxTradeQuotePerDay` | the most the executor can trade per UTC day, in qUSD |
| `maxSlippageBps` | the worst execution allowed, in basis points below the oracle price (at most 2,000) |
| `cashOutBelowPrice` | optional: once the oracle price is below this, the executor may sell all qETH for qUSD (0 = off) |
| `dataBudgetWei` | what the owner lets the agents spend on paid data. Recorded for the agents and the UI; those payments don't go through the vault |
| `pools` | up to 8 allowed pools |

**What `rebalance(pool, zeroForOne, amountIn, minOut, report, signature)` checks, in order:**

1. the vault isn't paused (`VaultPaused`);
2. the caller is the executor (`NotExecutor`) and the mandate hasn't expired (`MandateExpired`);
3. the pool is allowed (`PoolNotAllowed`);
4. the report is for the mandate's pair (`WrongPair`);
5. `QoreOracle.push`: the report is signed by the provider, fresh and not an older round (the oracle's errors, above);
6. the trade's qUSD value is within the per-trade cap (`OverPerTxCap`) and today's total within the daily cap (`OverDailyCap`);
7. the pool pays at least the oracle value minus `maxSlippageBps` (`SlippageTooHigh`). The vault then swaps with a minimum of whichever is higher, that floor or the executor's `minOut`.

It emits `Rebalanced(executor, pool, zeroForOne, amountIn, amountOut, oraclePrice, executionPrice, round, tradeQuote, spentToday)`.

**Cash-out rule.** `cashOut(pool, minOut, report, signature)` sells all of the vault's qETH, but only when the verified oracle price is below `cashOutBelowPrice`. It obeys the slippage bound but not the trade caps, because getting out is the point of the rule. It emits `CashedOut`.

**The owner's controls:**

- `deposit`;
- `withdraw`, at any time, paused or not;
- `setMandate`;
- `revokeExecutor`;
- `setPaused`.

## The gateway's data capabilities

Both live in `apps/gateway/src/defi.ts`. The gateway sells them per call over x402 (`POST /x402/oracle.price`, `POST /x402/pool.snapshot`) or through a task grant (`/v1/invoke`). Both are published in CapabilityRegistry at **0.002 QOR** per call.

### `oracle.price`

1. It fetches **real** ETH/USD prices from three public tickers that need no key:
   - Coinbase: `api.coinbase.com/v2/prices/ETH-USD/spot`;
   - Kraken: `api.kraken.com/0/public/Ticker?pair=ETHUSD`, the last trade;
   - Bitstamp: `www.bitstamp.net/api/v2/ticker/ethusd/`, the last trade.
2. Every request goes through the egress guard. Those three hosts are the capability's whole `allowedDestinations`, so any other host is refused before it is contacted.
3. A source more than 200 bps from the first median is left out. At least two sources must remain, or nothing is signed (502).
4. It takes the median and builds a QoreOracle report in the contract's exact encoding.
5. It signs the report with the gateway's ML-DSA-87 key.

The answer carries:

- `report`, with the numbers as decimal strings;
- `message`, the exact signed bytes;
- `signature`;
- `oracle`, `evmChainId` and `signer`;
- each source's answer (`sources`) and the spread between them.

Anyone can check the report on chain with `QoreOracle.verifyReport`, or off chain with `verifyPriceReport` in `@qorax/core`.

### `pool.snapshot`

It reads the pool through the egress guard: viem's transport is given a guarded fetch, and `evm-testnet.qore.host` is the only allowed host. It returns:

- the reserves, the spot price, the LP supply and the swap count;
- the depth at a few sizes (`sizes`, in qETH; default 0.1, 1 and 5), both ways;
- how much it takes to move the price 0.5%, 1% and 2%;
- the oracle's stored price and how far the pool is from it, in bps;
- the latest Sync and Swap events (`recentBlocks`, at most 10,000; `maxEvents`, at most 50).

The answer is signed with the gateway's ML-DSA-87 key under the domain `qorax:pool-snapshot:v1`, over its canonical JSON. Check it with `verifyPoolSnapshot` in `@qorax/core`, against the gateway key read from the chain. This signature is checked off chain only: no contract consumes snapshots.

### Published manifests

`pnpm registry:publish --only oracle.price,pool.snapshot` published both. The owner relayed them, and the gateway's signature over each was verified on chain. The new `--only` flag publishes just the named capabilities.

The artifact hash pins:

- for `oracle.price`: `apps/gateway/src/defi.ts` and `packages/core/src/defi-messages.ts`;
- for `pool.snapshot`: `apps/gateway/src/defi.ts` and `packages/core/src/defi.ts`.

The signed manifests are in `contracts/deployments/manifests/`.

## Simulated market activity: `pnpm defi:market`

A bot that swaps random sizes in random directions, so the pool drifts away from the real price and there is liquidity to watch. Its trades are labelled "simulated" in the output and in the evidence record.

```bash
pnpm defi:market init                 # creates market-bot.env (gitignored), prints the bot's address
pnpm defi:market fund --qor 1         # YOU run this: sends the bot 1 test QOR for gas from the owner
pnpm defi:market fund --qor 1 --dry-run   # signs it and asks the node to simulate it; sends nothing
pnpm defi:market --trades 20 --interval 30 --max-qeth 0.5
```

**The bot's account.** The bot's address is `0xb8EF6516EEAb6c04A420F15263aF3fD57456c533` (`qor1hrhk29hw4dkqffpq79fx8tel6469d3fn6p70g8`). Its key file is `market-bot.env` in the main checkout (gitignored, mode 600).

**Funding.** It is **not funded yet**: we never send QOR between wallets ourselves. Either run the `fund` command above, or use the faucet at https://dashboard.qorechain.io/faucet with the qor1 address. The dry run of `fund` passed the node's simulation.

**Its first funded run** sets the bot up:

1. it registers the bot's ML-DSA-87 key;
2. it takes test tokens from the faucet (5 × 1 qETH and 5 × 1,000 qUSD);
3. it approves the pool;
4. then it trades.

**Until it is funded**, or with `--as-owner`, it trades from the owner account, 3 trades by default.

**The lock.** Each transaction takes the shared testnet lock (`QORAX_CHAIN_LOCK`, default `/tmp/qorax-chain.lock`) for that transaction only, never for the whole run. The bot reuses its window while it still admits the pool and both tokens.

## Commands

| Command | Signs | What it does |
|---|---|---|
| `pnpm defi:deploy` | owner | Production build, an unscoped window (contract creation needs one), deploys the five contracts, writes `contracts/deployments/testnet.defi.json` |
| `pnpm defi seed` | owner | Scoped window; mints test tokens, seeds the pool at the live ETH/USD price, pushes that report, creates the owner's vault (its address predicted for the window), deposits, sets the mandate with the agent as executor |
| `pnpm defi price [--push]` | with `--push` | A live `oracle.price` report (the gateway's code and key), checked with `verifyReport` by eth_call and compared to the contract's `reportMessage`; `--push` relays it |
| `pnpm defi snapshot` | no | A live `pool.snapshot`, checked against the gateway's key on chain |
| `pnpm defi status` | no | Pool, oracle and the owner's vault |
| `pnpm defi rebalance [--qusd N \| --qeth N] [--send]` | agent, with `--send` | Picks a trade toward the oracle price (half the per-trade cap), simulates it as the agent, and with `--send` opens an agent window limited to the vault and sends it |
| `pnpm defi refusals [--send-over-cap]` | agent, with `--send-over-cap` | Simulates seven refusals against live state, as eth_call |
| `pnpm defi:abi` | no | Regenerates `packages/core/src/defi-abi.ts` (a core test fails when it drifts) |

## Using it from TypeScript

```ts
import { defiClient, qoreNetwork, signPriceReport, verifyPriceReport, reportFromJson, describeRefusal } from "@qorax/core";

const dc = defiClient(qoreNetwork());               // testnet addresses built in
const pool = await dc.readPool();                    // reserves, spot, depth (one block)
const oracle = await dc.readOracle();                // latest price, round, fresh?, provider
const vault = await dc.readVault((await dc.vaultsOf(owner))[0]!);
const refusal = await dc.simulateRebalance(agentEvm, vault.address, { pool: pool.address, zeroForOne: false, amountIn, minOut, report, signature });
if (refusal) console.log(describeRefusal(refusal));  // "the trade is larger than the mandate's per-transaction cap"
const tx = await dc.rebalance(agentAccount, vault.address, { ... });
const events = await dc.vaultEvents(vault.address);  // MandateSet, Rebalanced, CashedOut, Deposited, ...
```

What `packages/core/src/defi.ts` exports:

- **Addresses:** `DEFI_DEPLOYMENTS`, `defiAddresses` (env overrides: `QUSD_ADDRESS`, `QETH_ADDRESS`, `QORE_AMM_ADDRESS`, `QORE_ORACLE_ADDRESS`, `AGENT_VAULT_FACTORY_ADDRESS`).
- **Reads:** `readPool`, `readOracle`, `readVault`, `vaultsOf`, `quoteSwap`, `verifyReportOnChain`, `oracleProviderKey`.
- **Writes:**
  - `createVault`, `deposit` (approves when short), `setMandate`, `rebalance`, `cashOut`, `withdraw`, `revokeExecutor`, `setPaused`;
  - `pushReport`, `faucet`, `approve`, `mint`, `addLiquidity`, `removeLiquidity`, `swap`.
  
  Each is simulated first, estimated, and sent with the estimate ×1.3. A sender is a `UnifiedAccount` or a viem `WalletClient`.
- **For browser wallets:** `defiCalldata.*` gives the calldata of every write.
- **Events for the UI:** `poolEvents` (Swap, Sync, Mint, Burn), `oracleUpdates`, `vaultEvents`. They read in windows of at most 10,000 blocks and never before the deployment block.
- **Signing:** `signPriceReport`, `verifyPriceReport`, `signPoolSnapshot`, `verifyPoolSnapshot`, `reportToJson`, `reportFromJson`.
- **Refusals:** `defiRevertReason` and `decodeDefiRevert` decode a vault refusal even when it comes from the oracle. `describeRefusal` and `DEFI_REFUSALS` give it in plain words.
- **Math** (`defi-messages.ts`, viem only): `oracleReportMessage`, `pairId`, `priceToE8`, `formatE8`, `medianE8`, `ammAmountOut`, `slippageFloor`, `tradeQuoteValue`, `deviationBps`.

## Testnet evidence (qorechain-diana, 2026-12-01 UTC)

Everything below ran for real from this branch, each signing command under the shared chain lock. Gas was 112.5 gwei, and every EVM window cost 0.12 QOR.

### Deployment (owner)

The owner opened an unscoped window, needed for contract creation: [`F6F5708C…`](https://explore.qore.network/tx/F6F5708C908DA85E3DDA20B50BF3D88237AF8764AEF5E5E519F73E8096C441E0).

| Contract | Gas | Tx |
|---|---|---|
| qUSD | 796,747 | [0xd1530f26…](https://explore.qore.network/tx/0xd1530f26770ecba7ca7b0c01395bc5d00eec3f6492bfd15e5034fec70b5f2133) |
| qETH | 796,711 | [0x36918b4b…](https://explore.qore.network/tx/0x36918b4b5c212497fa55a9891679b0dba97f2bfdecc8fec184833e239affee3d) |
| QoreAMM | 1,559,977 | [0x4ac6e674…](https://explore.qore.network/tx/0x4ac6e674ae12890577873535ea157f7560274948d76de6dcb0beba95e607b304) |
| QoreOracle | 1,137,311 | [0xb812d9d0…](https://explore.qore.network/tx/0xb812d9d00a9d50cb78ea944eab0a606dc7746404df390b4f8ea80699e1273739) |
| AgentVaultFactory | 2,063,751 | [0x179278ad…](https://explore.qore.network/tx/0x179278ad58f23b60b4792f93a4fb8117be0b1468cd91391c2306c0d9db2d750c) |

### Seeding, the first live report, the vault and the mandate (owner)

The owner opened a window scoped to the two tokens, the pool, the oracle, the factory and the predicted vault: [`765E4F49…`](https://explore.qore.network/tx/765E4F4913B0AE64E9F5842344811C33169454964ED12CCB64C1047161232EF4).

| Step | Gas | Tx |
|---|---|---|
| Mint qETH to the owner (test token) | 68,556 | [0x78794cd1…](https://explore.qore.network/tx/0x78794cd194c8e0fa7c600d07a0302d1812128b695c76e3f52f5f88bcaa5dea51) |
| Mint qUSD to the owner (test token) | 68,568 | [0x90fde627…](https://explore.qore.network/tx/0x90fde62794ff41ca9431639e989f92757463b6ba30e981d812dc029e284d4353) |
| Approve the pool, qETH | 46,723 | [0xedbb0995…](https://explore.qore.network/tx/0xedbb09952bcb793f093264ed0f30caad670fb30a402a70e84d8c02869d764749) |
| Approve the pool, qUSD | 46,723 | [0x2709eb7f…](https://explore.qore.network/tx/0x2709eb7f6547d4b72cc13fffbb02f5d29970431c34d68a47ec1b8ff9b634e866) |
| `addLiquidity`: 200 qETH + 335,182 qUSD, at the live price of 1,675.91 | 239,152 | [0x26e8e973…](https://explore.qore.network/tx/0x26e8e9733ca120c46b072b788cad2c15b54dfc2804c3ae0688dab7772afd20f7) |
| **`push` of a live report**: ETH/USD 1,675.91, the median of Coinbase 1,675.76, Kraken 1,676.76 and Bitstamp 1,675.91; the gateway's ML-DSA-87 signature verified on chain with `pqcVerify` | 317,149 | [0x7ba02187…](https://explore.qore.network/tx/0x7ba02187180d1e3e205b35d712155a5509c2a93b88ef03849b48c4c1573c32da) |
| `createVault` → `0x2deF20F3…e123` | 1,804,214 | [0xc81eebab…](https://explore.qore.network/tx/0xc81eebabb4bfa2e3364d89edec976f519ae9afc9522267babd4bc688401bb745) |
| Approve the vault, qETH | 46,411 | [0xfa0dd0c4…](https://explore.qore.network/tx/0xfa0dd0c4aa6d438892f5db1136c62b480e273f47f0ced89e17ce1a2f85151fcd) |
| Deposit 5 qETH | 60,123 | [0x30e18e06…](https://explore.qore.network/tx/0x30e18e061280a87dbd08d3458207ba1a9347e143ed6283b53e3407e5c25c74a3) |
| Approve the vault, qUSD | 46,435 | [0x6a1a67ee…](https://explore.qore.network/tx/0x6a1a67eefd2fca3faaff66961bc6e5a7701fbba7318d756c37a884fede7355d6) |
| Deposit 10,000 qUSD | 60,147 | [0xe6a3b405…](https://explore.qore.network/tx/0xe6a3b405e5897d552b3516176fa93ba4011a59e9a60e6921a80df6e9f9bee2a4) |
| `setMandate` | 276,664 | [0xbf58ee4b…](https://explore.qore.network/tx/0xbf58ee4ba5fbce7548f24a3ea4c868e3201c1fd13a7289d618f1be57242da310) |

The mandate:

- **executor:** the agent `0x08859398f6A192e38Be5197fD51cceBF81e56219`;
- **caps:** 1,000 qUSD per trade and 3,000 qUSD per day;
- **slippage:** 150 bps;
- **cash-out:** below 1,340.73, which is 80% of the seed price;
- **data budget:** 0.05 QOR;
- **expiry:** 2026-12-08.

Before any of this, `pnpm defi price` checked a gateway-signed report with `QoreOracle.verifyReport` by eth_call: OK, with the ML-DSA-87 signature verified by the live precompile. The contract's `reportMessage` bytes equalled the gateway's.

### Simulated market trades (owner account, because the bot is not funded)

The first trade reused the rest of the seed window. The other two needed a new owner window, scoped to the pool and the tokens: [`BAB0C052…`](https://explore.qore.network/tx/BAB0C05251FF2DCD62543BA7889272B2FA781318BA538F82DE806259BB67ACF1).

| Trade (simulated) | Pool price | Gas | Tx |
|---|---|---|---|
| Sell 494.73 qUSD for 0.2939 qETH | 1,675.91 → 1,680.85 | 103,689 | [0xac0b3c59…](https://explore.qore.network/tx/0xac0b3c596597ccabbd74d656d1947b5981cf8e7d31b69e0a675dca1df507721d) |
| Sell 0.4412 qETH for 737.74 qUSD | 1,680.85 → 1,673.46 | 86,580 | [0xd9c29007…](https://explore.qore.network/tx/0xd9c29007b0ae5ff5589d56c58f9e5a3642d86383d428c3090dec80d4d3963dc4) |
| Sell 1,854.70 qUSD for 1.0989 qETH | 1,673.46 → 1,692.02 | 86,601 | [0x3374d6ff…](https://explore.qore.network/tx/0x3374d6ff8579267d1e4b87374d4ff75a23cc3cef37c5503e8b10d1bb1792cf60) |

That left the pool 79 bps above the oracle.

### The agent's mandated rebalance

The agent account opened a window limited to its vault: [`61D84E52…`](https://explore.qore.network/tx/61D84E52A4E21EC443B639B6AD908455A640B3C83C9B974F5C565AC6729FA93F).

The pool was above the oracle, so the agent sold 0.2978 qETH, worth 500 qUSD, half the per-trade cap. It handed the vault a fresh report signed by the gateway: 1,678.65, round 1796160083357.

- **Tx:** [0xfad8a3d1…](https://explore.qore.network/tx/0xfad8a3d1e57c2fea622643f8e7fa55a6d2f13df06e418ebb7ab5c3ad7c140ddb), 422,384 gas. That gas includes the oracle's `pqcVerify` of the ML-DSA-87 signature and the swap.
- **Result:** 501.71 qUSD out, an execution price of 1,684.43 against the oracle's 1,678.65. 499.99 qUSD of the daily cap was used.
- **Agent's cost:** 0.1675 QOR (0.12 for the window, 0.0475 for gas).

### Refusals by the live contracts (eth_call against block ~11,109,370, no gas)

**The over-cap refusal was simulated, not mined.** A mined one needs a second agent window plus at least half its gas limit, about 0.14 QOR more. That would take the agent past the ~0.2 QOR it was allowed to spend.

`pnpm defi refusals` signed fresh reports and asked the live vault from the given address:

| Attempt | From | Answer |
|---|---|---|
| 1,001 qUSD, over the 1,000 per-trade cap | agent | `OverPerTxCap(1001e18, 1000e18)` |
| The owner trading through the executor path | owner | `NotExecutor(0xE60EAAa4…32d4)` |
| A pool outside the mandate | agent | `PoolNotAllowed(0x9B2C181a…ebE1)` |
| A report signed with the agent's own registered ML-DSA-87 key | agent | `BadPqcSignature(0x80E53fd5…F68f)`: not the provider's key |
| The provider's signature, but the price doubled | agent | `BadPqcSignature(0x80E53fd5…F68f)` |
| A correctly signed report an hour old | agent | `StaleReport(…, 600)` |
| A correctly signed report one round older than the oracle's latest | agent | `OldRound(1796160083356, 1796160083357)` |

### The capabilities on chain and at the gateway

Owner window for the publish: [`F5BB4DF5…`](https://explore.qore.network/tx/F5BB4DF5CF9873E03572B51AF29A4FFCC2CB96431FF2512EE670B8699DB6A170).

| Version | Price | Manifest hash | Gas | Tx |
|---|---|---|---|---|
| oracle.price@1.0.0 | 0.002 QOR | `0xcaebdfc9…822a` | 1,184,352 | [0x98bf72dd…](https://explore.qore.network/tx/0x98bf72dd92e9cebba73f6c31cf3a55ff8836115a40281d9fb5c94dfab818b7af) |
| pool.snapshot@1.0.0 | 0.002 QOR | `0x9c6712ea…88c5` | 1,161,784 | [0x22ca6beb…](https://explore.qore.network/tx/0x22ca6beb0bf918cfe6c32a4a95d939821bd5b5c58fb2bb54abb520f659387a1c) |

Both then verified from a fresh read.

**The 402 answers.** The local gateway (`pnpm gateway` on this branch) answered `POST /x402/oracle.price` and `POST /x402/pool.snapshot` without payment with a 402. Each 402 asked for `2000000000000000` wei, to the provider, with the published manifest hash and CapabilityRegistry address. So the terms came from the chain.

**No paid call on testnet.** A paid call would mean sending QOR from one of our wallets to another, which this work doesn't do. The full paid x402 flow for `oracle.price` is covered by a gateway test. The L2 x402 scheme (agent A) is meant to carry these per-call payments.

`pnpm defi snapshot` ran `pool.snapshot` against the live pool through the egress guard. It returned the reserves, the depth both ways, 5 Syncs and 4 Swaps, and the pool 49 bps above the oracle. The signature verified under the key the chain holds for the gateway.

### What it cost

| Account | Spent | On what |
|---|---|---|
| Owner | 1.837 QOR | Windows 0.48. Deployment 0.715. Seeding, the push, the vault and the mandate 0.347. Three simulated trades 0.031. Publishing 0.264 |
| Agent | 0.168 QOR | One window, one rebalance |
| Gateway | 0 | Signs only |

Each row is in `contracts/deployments/testnet.defi.json`.

## Tests

| Suite | Count | Covers |
|---|---|---|
| `contracts/test/Defi.ts` | 30 | Faucet cap and daily reset. AMM liquidity, fee, `minOut`, events, quote and depth. Oracle encoding byte for byte. Push, idempotent rounds and conflicts. Refusals: a foreign key, a tampered price, another oracle or chain, stale, future, zero, older round, a revoked provider, a rotated key, the owner-only `maxAge`. Vault: factory and ownership, mandated trades both ways, then each required refusal: executor, pool, per-trade cap, daily cap and its reset, slippage (also a depth-limited case), stale, non-oracle key, replayed round, wrong pair, expiry, withdrawal while paused, revocation, the cash-out rule, mandate validation |
| `packages/core/src/defi.test.ts` | 16 | Report layout. Price math. AMM and vault math. Real ML-DSA-87 sign and verify, refusing another key, price, round, chain, oracle or a malformed signature. Snapshot signatures. Env overrides. Error decoding. Calldata. Refusal texts. `readPool` at one block. ABI drift against the artifacts |
| `apps/gateway/src/defi.test.ts` | 9 | Listing, price and allowlist. Median and contract encoding with a real ML-DSA-87 signature. Outliers. Fewer than two sources. A source outside the allowlist never fetched. 503 without a deployment. Snapshot contents and signature. Bad sizes. A paid x402 call end to end |

## Limits

- **Test tokens and a simulated market.** Nothing here has value. The pool's depth and moves come from the owner's seed and the bot, not from real traders.
- **One oracle provider.** The gateway is the only signer QoreOracle accepts. It is bounded by its sources and by what it signs: the median of three public tickers, outliers left out, every answer committed in `sourcesHash`. It is still one party. A quorum of providers would be the next step.
- **Freshness is 600 s.** It is set at deploy time and the oracle's owner can change it (30 s to 1 day). The slippage bound against the oracle is what keeps a trade near the real price.
- **Rounds are the provider's clock in milliseconds.** Two gateway instances with skewed clocks could refuse each other's reports (`OldRound`) until time catches up. Nothing worse can happen: an older round never replaces a newer one.
- **The cash-out rule ignores the trade caps by design.** It still needs a price below the threshold signed by the provider, and it obeys the slippage bound.
- **The data budget is recorded, not enforced, by the vault.** The agents' x402 payments happen elsewhere (the L2 or the agent's spending link).
- **Both tokens have 18 decimals.** The vault's math assumes the pool's token0 is the pair's base and token1 its quote, both with 18 decimals. Only allow such pools.
- **Not audited.** The AMM follows Uniswap v2's formulas but is a new contract. The vault uses OpenZeppelin's SafeERC20 and ReentrancyGuard.
- **No paid x402 call on testnet**, and the market bot is not funded yet (see above). The hosted deployment was not redeployed, so qorax-navy.vercel.app doesn't serve these capabilities until it is.
- **The published versions pin the code.** Version 1.0.0 of each capability pins `apps/gateway/src/defi.ts`, `packages/core/src/defi.ts` and `packages/core/src/defi-messages.ts` as of this branch. Any change to them makes 1.0.0 out of date. Then bump the version in `capabilities.ts` and publish again (`pnpm registry:publish --only …`).
- **Logs.** The public node serves logs only from height ~8.79M and at most 10,000 blocks per query. The event readers chunk accordingly and start at the deployment block, 11,109,066.
