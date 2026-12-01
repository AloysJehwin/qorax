# QoreAgent payment rollup

This page covers Qorax's payment rollup: what QoreChain supports today, what we built, what ran on the testnet and what is only simulated.

**Short version.** QoreChain's supported rollup path is a qledger-v1 optimistic rollup with based sequencing, run through the RDK. Registering one needs a 10,000 QOR stake plus a 1,000 QOR submitter bond. Our testnet budget was 15 QOR, so we could not register our own rollup.

- **Built:** every component, against the RDK's real formats and the chain's rules:
  - the sequencer, the batch builder and the ML-DSA-87 anchor;
  - deposits, withdrawals, the accounting rule and the watchtower.
- **Simulated:** the settlement layer (QoreChain's `x/rdk` module) runs locally, labelled as a simulation, behind the same interface as the real RDK client.
- **Real on testnet:** the watchtower, read-only, rebuilt real rollups' states from QoreChain data and checked their batches.
- **Measured:** the benchmark uses real testnet transactions.

## 1. What QoreChain supports today (research, 2026-12-01)

Sources:

- [S1] Workshop 4 guide: https://docs.qorechain.io/build-before-qday/workshop-4/
- [S2] Workshop 4 code: https://github.com/qorechain/build-before-qday/tree/main/workshop-4/01-rollup (`rollup.mjs`, pinned to `@qorechain/rdk` 0.9.0)
- [S3] RDK repository: https://github.com/qorechain/qorechain-rdk. README, `docs/docs/guides/rollup-data.md`, `withdrawals.md`, `stake-and-burn.md`, `watchtower.md`, and the TypeScript sources in `packages/ts/src/qledger/*`, `inbox/`, `tx/client.ts`.
- [S4] npm. `npm view @qorechain/rdk` gives 0.9.0 as the latest published version (the repository README already says 0.9.1). Also on npm: `@qorechain/rdk-cli` 0.9.0 (`qorollup`) and `create-qorechain-rollup` 0.9.0.
- [S5] Live chain queries on `qorechain-diana`, 2026-12-01:
  - `GET https://api-testnet.qore.host/qorechain/rdk/v1/params`, `/rollups`, `/batches/{id}`, `/inbox/{id}`;
  - `/cosmos/tx/v1beta1/txs?query=rdk_data_posted.rollup_id=...`;
  - `eth_gasPrice` and `eth_getBlockByNumber` on the EVM RPC.

### How a rollup is registered, and what it costs

`MsgCreateRollup` (RDK `createRollup`) registers a rollup. For qledger-v1 the workshop uses `profile: "nft"`, `executionVm: "qledger-v1"` and `sequencing: "based"`. Since chain v3.2.8, every new optimistic rollup must use qledger-v1 and based sequencing [S3 rollup-data].

Live parameters [S5]:

| Parameter | Live value |
|---|---|
| `min_stake_for_rollup` | 10,000,000,000 uqor = **10,000 QOR** |
| `rollup_creation_burn_rate` | 0.01: 1% of the stake (100 QOR) is burned, 9,900 QOR stay escrowed |
| `min_submitter_bond` | 1,000,000,000 uqor = **1,000 QOR** per batch submitter |
| `default_challenge_window` | **3,600 s** (each rollup lists `challenge_window_sec: 3600`) |
| `max_rollups` | 200 (24 exist) |
| `posted_data_fee_per_byte` | 10 uqor, with at least 1 KiB billed per post |
| `max_posted_data_bytes` / `_per_block` | 131,072 / 524,288 bytes |
| `posted_data_retention_blocks` | 648,000 |

The workshop budgets about **12,010 QOR** for the operator: 10,000 stake, 1,000 "for the sidechain slot", 1,000 bond, plus deposits and fees [S1]. The faucet gives 100 QOR a day; the guide tells teams to ask the organisers for a larger grant [S1].

### What qledger-v1 executes

qledger-v1 is a uqor account ledger that the chain itself can re-execute [S3 `qledger/exec.ts`].

- **Inputs** are the rollup's inbox entries:
  - user posts (`MsgPostRollupData`), **one signed transaction per post**;
  - deposit entries that the chain appends for `MsgDepositToRollup` (at least 1 QOR, credited to a 32-byte L2 account id).
- **Transaction kinds:** only **transfer** (to a 32-byte account id) and **withdraw** (to a canonical `qor1` address). There are no contracts and no memo field.
- **Encoding:** `0x01 | scheme | public_key | kind | be64(nonce) | body | be64(amount) | signature`. A transfer is 3,783 bytes, because every transaction carries its 1,312-byte public key and 2,420-byte signature.
- **Invalid entries:** anything that is malformed, badly signed, has the wrong nonce, a zero amount, an amount above the balance, or a non-canonical recipient is a no-op. It never makes a batch invalid.
- **State:** a depth-256 sparse Merkle tree over account ids (SHA-256).

### Signature schemes

| What | Scheme | Source |
|---|---|---|
| L2 user transactions | **ML-DSA-44**, FIPS 204 context `"qledger/v1"`, deterministic, over `SHA-256("qledger/v1/tx" \| lp(chain_id) \| lp(rollup_id) \| unsigned)` | [S3 `qledger/tx.ts`] |
| Batch anchor (settlement) | **ML-DSA-87** by the rollup **creator**, over the v2 anchor sign bytes. The chain checks it against the creator's registered key; "a refused anchor refuses the batch". Only anchored batches can produce settlement receipts | [S3 `tx/client.ts` `submitBatch`], [S1 step 4] |
| Every L1 transaction (post, batch, challenge, withdrawal) | Hybrid secp256k1 + ML-DSA-87 | [S3 README] |

### Batches and data availability

- **Based sequencing:** anyone may post to a based rollup's inbox. Order comes from inclusion on QoreChain, so the operator cannot reorder or drop posted entries [S1], [S3 rollup-data].
- **Inbox accumulator:** the chain keeps a commitment of each post, not the data:
  `acc_n = SHA-256("qorechain/rdk/inbox/v1" | lp(chain) | lp(rollup) | acc_{n-1} | be64(n) | be64(height) | lp(poster) | SHA-256(data))`.
  The payload bytes stay in the block's transaction. Commitments are pruned after the retention period, or once a finalized batch covers them; only every 64th post is kept as a checkpoint.
- **Batch admission:**
  - the submitter must hold the bond and have fewer than 1,024 batches pending;
  - a batch consumes 1 to 64 entries;
  - `data_hash` is the inbox range commitment;
  - the first batch starts from the empty root and every later one from the latest root;
  - a short batch must take every post older than 20 blocks.

  Any bonded account may submit [S3 `qledger/batch.ts`].
- **DA backends:** `native` (on-chain) is live. `celestia` is selectable but **not active** [S3 README].
- **Private rollups:** ML-KEM-1024 envelopes exist only for zk rollups with a Groth16 key, not for qledger-v1 [S3 rollup-data]. A qledger-v1 rollup's data must stay public so that anyone can re-execute it.

### Challenge and fraud proof

- **Who and when:** anyone may send `MsgChallengeBatch`, with a `QLFP` proof, while the batch is inside its challenge window. The proof carries the inbox entries and SMT witnesses of every account the batch touched.
- **Re-execution:** the chain re-executes the batch from the parent root. If the published state root or withdrawals root differs, the batch **and every batch built on it** are rejected.
- **Slashing:** the submitter's bond is slashed. **Half is burned and half goes to the challenger** [S1 step 9], [S3 `qledger/fraud.ts`, rollup-data].
- **Window:** **one hour** on the testnet [S1], [S5]. The RDK's generic README mentions a 7-day default for optimistic rollups, but the live parameter and every qledger-v1 rollup use 3,600 s.
- **Competition:** the testnet already runs independent watchtowers, which can catch a fraud within a block [S1].

### How withdrawals finalize

1. An L2 `withdraw` transaction, once included in a batch, gets a global index. It is committed in the batch's `withdrawals_root`: a SHAKE-256 binary tree of v2 leaves bound to the chain id and the rollup id.
2. A batch is final once its challenge window has passed **and** every earlier batch is final [S3 withdrawals].
3. `MsgExecuteWithdrawal` must then carry a Merkle proof against the stored root. It is paid once, from the rollup's deposit pool. A second attempt is refused [S1 step 6].
4. Withdrawals of a rejected batch are never payable.

### What we checked on the testnet ourselves

[S5], 2026-12-01:

- 24 rollups are registered, 18 of them active and qledger-v1/based, for example `vigil-1` with 37 batches, `veil-pay-1` and `coherence-diana`. Each holds the 9,900 QOR net stake.
- Finalization takes about 2,520 blocks after submission for the 3,600 s window, so a block is about 1.43 s.
- A real 3,783-byte transfer post (`coherence-diana`, sequence 55, tx `D81449F8…5363`) used 329,889 gas. It paid **71,392 uqor in fees plus a 37,830 uqor posted-data fee, 0.109 QOR in all**.
- The chain stops serving inbox commitments once a finalized batch covers them. A watcher that audits old batches must check the entries against each **batch's own `data_hash`**, not against the chain's accumulator. The RDK's `fetchQledgerEntries` refuses in that case, so our watchtower reads posts itself.
- A rejected batch disappears from the batch list, and the inbox's consumed position rolls back. In `qday-w4-zvtdw`, entries 6 to 8 are unconsumed again after its workshop "cheat" batch was rejected.

### What this means for Qorax

- **Registration (10,000 QOR) and a submitter bond (1,000 QOR) are out of reach** of the 15 QOR budget, and of the whole 51 QOR demo wallet. Without a registered rollup, nothing can be deposited, posted, batched, challenged or withdrawn on the testnet *for our rollup*. We did not deposit into, or post to, other teams' rollups: their operators would have to settle our entries, and a deposit there would block them from stopping their rollup.
- Agent registries and policies stay on L1, as the blueprint says (§11.3): qledger-v1 runs no contracts.
- A task charge can only be a plain transfer. The link between a gateway receipt and an L2 transfer has to live outside the transaction, in the sequencer's mapping (§3).

## 2. What we built (`apps/rollup`, `@qorax/rollup`)

```mermaid
flowchart LR
    G[Gateway] -- "ML-DSA-87 receipt<br/>Qorax:l2charge:v1" --> A[Agent]
    A -- "receipt + ML-DSA-44 transfer" --> S[Sequencer<br/>admission + mapping]
    S -- "MsgPostRollupData<br/>one transfer per post" --> I[(Inbox on L1)]
    O[Owner] -- MsgDepositToRollup --> I
    B[Batch builder] -- reads --> I
    B -- "MsgSubmitBatch<br/>root + ML-DSA-87 anchor" --> L[x/rdk on L1]
    W[Watchtower<br/>own key, L1 reads only] -- "replays inbox,<br/>checks data_hash" --> I
    W -- MsgChallengeBatch --> L
    L -- "after 1 h: MsgExecuteWithdrawal<br/>Merkle proof" --> P[Provider qor1]
```

| File | What it does |
|---|---|
| `l1.ts` | The settlement-layer interface: `RollupReader` holds reads only, which is all a watchtower gets; `RollupWriter` holds one signer's writes. Method shapes follow the RDK's `RdkTxClient` and `RestClient`. |
| `rdk-l1.ts` | **Real** implementations:<br>• `RdkL1`: reads through the RDK `RestClient`.<br>• `EthRdkWriter`: signs as a Qorax (coin-60) account with `@qorechain/sdk`'s `EthNativeSigner` and the RDK message registry. It has a no-broadcast `simulate`.<br>• `RdkL1Writer`: the RDK's own signer. |
| `sim-l1.ts` | **`SimulatedL1`: a local simulation** of `x/rdk` for one qledger-v1, based rollup. It covers stake and burn, bonds, deposits, the inbox, batch admission, the ML-DSA-87 anchor check, challenges, slashing, in-order finality and withdrawals. Every transaction hash it returns starts with `SIM-`. |
| `charges.ts` | L2 charge receipts. The gateway signs them with ML-DSA-87 over `Qorax:l2charge:v1`, bound to the chain and rollup ids. The agent pays them with ML-DSA-44 transfers; its L2 key is derived as `SHA-256("qorax:qledger:v1\|" + address + "\|" + mnemonic)`. |
| `accounting.ts` | The no-double-counting rule (§3) and the receipt-to-payment mapping. |
| `sequencer.ts` | Admission control: it checks the receipt signature, the TaskEscrow status, the transfer's signature, payer, payee, amount and nonce, and the accounting rule. It then queues the charge and posts it. |
| `batcher.ts` | Builds batches by the chain's rules (1 to 64 entries, inbox range commitment, parent root), signs the anchor, submits, tracks finality and rejection, and produces withdrawal proofs. `corrupt: true` makes the dishonest test batch. |
| `watchtower.ts` | The independent watchtower (`scan`, and `auditHistory` for past batches). |
| `entries.ts` | Reads inbox entries back from the transactions that posted them, and checks them against a batch's `data_hash`. |
| `demo.ts`, `cli.ts`, `bench.ts` | The end-to-end scenario, the commands and the benchmark. |

What runs inside the simulation is the RDK's own code for every qledger-v1 rule the chain applies: `executeQledger`, the sparse Merkle state tree, `inboxAccumulate` and `inboxRangeHash`, `qledgerBatchErrors`, `checkQledgerFraud`, `qledgerWithdrawalLeaf`, `anchorSignBytesForBatch`. The ML-DSA-44 and ML-DSA-87 signatures are real too. What is simulated is the chain around them: blocks, time, balances, fees (charged at the gas we measured on the testnet) and the module's bookkeeping.

**Swapping in the real chain.** Use `new RdkL1(net)` for reads and `new EthRdkWriter(account, net)` for writes, in place of `SimulatedL1`. The sequencer, batcher and watchtower take these through their options and do not change.

## 3. The accounting rule (blueprint Q6)

This rule keeps TaskEscrow budgets on L1 and rollup balances on L2 from counting the same money, or the same charge, twice. `accounting.ts` enforces it and `accounting.test.ts` tests it.

1. **One venue per task, for life.**
   - A task opens either in TaskEscrow or on the rollup, and never changes venue.
   - An escrow task's money is its TaskEscrow budget. A rollup task's money is what was deposited into the rollup for its payer account.
   - `recordDeposit` refuses an escrow task.
2. **Receipts are bound to their venue by signature.**
   - Escrow receipts are signed over `Qorax:receipt:v1` plus the EVM chain id and the escrow address. Rollup receipts are signed over `Qorax:l2charge:v1` plus the chain id and the rollup id.
   - A receipt never verifies in the other venue. Tests cover both directions, and the demo tries it live.
3. **A receipt id is paid once, across both venues.**
   - The book keeps one link per receipt id, whatever the venue.
   - The sequencer also asks TaskEscrow whether the id is already settled (`escrowSettled`, which reads `TaskEscrow.receiptSettled`).
4. **L2 spending never exceeds L2 funds.** A charge is reserved only if *spent + withdrawn + amount ≤ deposited* for that task, before anything is posted. The stated budget is informational; the deposit is the limit.
5. **Withdrawals are counted once.**
   - Money leaving L2 goes through *requested* (posted), *pending* (in a batch), *final* (window over) and *paid* (executed on L1). It counts as L1 money only once paid.
   - If a batch is rejected, its charges and withdrawals go back to *posted*. The inbox rolls back and the next batch includes them again.
6. **The mapping is explicit.** Each `ChargeLink` records:
   - `taskId` and `receiptId`;
   - `l2TxId`, the SHA-256 of the posted transaction, which is the chain's `data_hash` for the post;
   - `inboxSequence` and the L1 post transaction;
   - `batchIndex` and the status.

   `book.linkByL2Tx(l2TxId)` goes from a payment back to its receipt.

`violations()` checks the invariants: for each task, the links sum to the amount spent; deposits cover spending plus withdrawals; no L2 transaction settles two receipts; every link is in its task's venue.

## 4. Data availability and privacy (blueprint Q7)

- A qledger-v1 rollup's inputs **must stay public**: the watchtower and the chain's own fraud check re-execute them. Each post carries the payer's public key, the payee account id, the amount and the nonce.
- **Nothing private goes on chain.** No prompt, tool result or credential is posted. A charge carries only an amount and two account ids. The gateway receipt, with its `resultHash` and task id, stays off chain, held by the sequencer and the agent.
- ML-KEM-1024 encrypted posts exist only for zk rollups ([S3] rollup-data), not for qledger-v1. Encrypting the inbox would make the batches unverifiable, so we do not.

## 5. Evidence

### On the testnet: real, read-only

All of this ran against `qorechain-diana` on 2026-12-01. Nothing was signed for broadcast, so **0 QOR was spent**.

**1. Registration cost, from the chain itself.**

- `pnpm rollup params` and `pnpm rollup register qorax-pay-1` (preflight only): 11,004 QOR needed; the owner `qor1uc824fpypvht8gafxf0gz000zte7vvk5puphaw` held 50.88 QOR.
- `pnpm rollup simulate` signed `MsgCreateRollup` from the owner's own account and had the node simulate it, without broadcasting. The chain refused it with:
  `failed to escrow stake: spendable balance 48868474uqor is smaller than 10000000000uqor: insufficient funds`.
- `MsgBondRollupSubmitter` was refused in the same way: `submitter bond required`.

**2. The real write path, from the owner's account, without broadcasting.**

`EthRdkWriter.simulate` signed Qorax charge transfers (3,783-byte ML-DSA-44 transactions) as `MsgPostRollupData` to the based rollup `coherence-diana`. Anyone may post there. The node accepted them in simulation:

| Posts per L1 tx | Gas | Tx bytes | Cost per transfer (tx fee + 10 uqor/byte data fee) |
|---|---|---|---|
| 1 | 350,655 | 8,754 | 0.1062 QOR |
| 4 | 906,709 | 20,425 | 0.0820 QOR |
| 16 | 3,131,077 | 67,105 | 0.0760 QOR |

**3. The watchtower, on live rollups** (`pnpm rollup audit <id>`). It rebuilt each rollup's state only from QoreChain data: the posting transactions and the deposit events. It checked every batch's entries against the batch's `data_hash` and replayed them:

- `veil-pay-1`: 8/8 batches valid, 7.2 s.
- `coherence-diana`: 4/4 valid, including batch 3, which was still inside its challenge window. That is a live check of a pending batch.
- `qday-w4-zvtdw`: 1/1 valid.

**4. Real invalid batches, detected** (`pnpm rollup history <id>`).

- **What it does:** it reads every `MsgSubmitBatch` ever sent, including the rejected ones the batch list no longer shows. For each, it replays the inbox range from L1 data on the verified parent state, builds the QLFP fraud proof and decides it with the chain's rule.
- **Result:** it read the full history of 4 rollups: `qday-w4-zvtdw`, `coherence-diana`, `exit-kit-diana` and `augury-oracle`. Every submission that is not live today was an invalid batch, **4 in all**. For each one our proof decides "fraud", matching the challenge the chain upheld:

| Rollup | Invalid batch (submitted) | Published root | Honest root (our replay) | Challenge the chain upheld |
|---|---|---|---|---|
| qday-w4-zvtdw | [#1 at 10864875](https://explore.qore.network/tx/9B3745AD2FA3E7168FD171FD1024FB0467265C30F54728B4153BEBF40CCE6137) | …bc4b2144bce1 | …bc4b2144bce0 | [slashed 1,000 QOR](https://explore.qore.network/tx/E5CA77A792210EA7D5D8F75457D122A3C01572035ADC32B1E63631AA133A8FA9) |
| qday-w4-zvtdw | [#1 at 10865777](https://explore.qore.network/tx/896F0BAA461B4DF9B325B9B2A736FC130CB55A1C2EDB5A06657E16BD1FC657A3) | …47112d118cda | …47112d118cdb | [slashed 1,000 QOR](https://explore.qore.network/tx/E97838D81F46081159131836169B57D683248911A352CE7969A95504B183D277) |
| qday-w4-zvtdw | [#1 at 10865813](https://explore.qore.network/tx/42C9220E9A649D5254E286A0FFD9F015DF352C86BE2A82554920424ADB1DBD7C) | …48e29232c08c | …48e29232c08d | [slashed 1,000 QOR](https://explore.qore.network/tx/4598867D19BCA3407176832FE32A263AE52FE44507C473E4AFDB152E65A81B40) |
| coherence-diana | [#2 at 11082609](https://explore.qore.network/tx/1F9FB3842D34E12D386E9A4B7A38D7495A31DB43DB03C97D679E88491BD73074) | …e630e67cbe66 | …e630e67cbe67 | [slashed 1,000 QOR](https://explore.qore.network/tx/5B69550941EBFB177C2D6AB0405FA47E2B184B486752F790A816A0C7297BE1A8) |

Those challenges were sent by other teams' watchtowers, not by ours. Our watchtower reached the same verdict independently, from L1 data alone. It found no fraudulent batch still inside its window to challenge. The public node returned HTTP 429 (rate limit) before we could audit the remaining rollups' history.

**5. Settlement receipt.** `pnpm rollup receipt coherence-diana 2` checked a real batch's ML-DSA-87 anchor against the chain. The receipt is VALID, and all six checks pass: layer binding, state root, anchor on chain, creator authority, PQC signature and chain binding. With one hex digit changed it is NOT VALID.

### Simulated: the full flow (`pnpm rollup demo`)

> **This is a local simulation of `x/rdk`. No network is used, no funds move, and every transaction hash starts with `SIM-`.** The keys are throwaway keys made for each run.

One run with 8 charges (`apps/rollup/data/demo-<id>.json` holds every step):

1. `createRollup` (stake 10,000 QOR, 100 QOR burned) and the honest submitter's 1,000 QOR bond.
2. The owner deposits 1.08 QOR for the task's L2 payer account.
3. The sequencer accepts 8 charges. For each one it checks the gateway's ML-DSA-87 receipt and the agent's ML-DSA-44 transfer.
   - A **replayed receipt** is refused ("already charged").
   - A **TaskEscrow-domain receipt** presented on L2 is refused ("bad ML-DSA-87 receipt signature").
4. The 8 charges are posted, one L1 transaction each. Batch 0 (the deposit plus 8 transfers) is submitted with its **ML-DSA-87 anchor checked against the creator's key**.
5. The provider withdraws its 0.08 QOR earnings. The withdrawal is posted, and batch 1 commits it in its withdrawals root. Executing it early is refused: "not final: withdrawals are paid only after the challenge window".
6. One more charge is posted. A **test sequencer key** bonds 1,000 QOR and submits batch 2 with one bit of the state root flipped, unanchored.
7. **The watchtower** replays batches 0 and 1 (valid) and finds batch 2 fraudulent. It builds a fraud proof of about 4.1 KB (4,136 to 4,168 bytes across runs), decides it locally and sends `challengeBatch`. The module re-executes the batch, rejects it and rolls the inbox back. It slashes the bond: **500 QOR burned and 500 QOR to the watchtower**.
8. The honest submitter batches the same entry again as batch 2, anchored. A watchtower re-scan finds 3/3 batches valid.
9. After 3,601 simulated seconds, batches 0 to 2 are final. **Withdrawal #0 is paid** with its Merkle proof, raising the provider's L1 balance from 0 to 0.08 QOR. Paying it again is refused ("already paid").
10. The books show 1.08 QOR deposited, 0.09 QOR spent and 0.08 QOR paid out. **All invariants hold.**

## 6. Benchmark: N charges on L1 TaskEscrow vs. on the rollup

The script is `pnpm --filter @qorax/rollup bench 64 --days 3` (`apps/rollup/src/bench.ts`). It is read-only and spends nothing. Run on 2026-12-01 at about 19:00 UTC, on `qorechain-diana`.

**Test conditions:**

- **L1 side:** every `Charged` event TaskEscrow emitted in the last 3 days (177,104 blocks, 20 charges), with each receipt's `gasUsed × effectiveGasPrice`, plus the median `openTask` funding transaction.
- **Rollup side:** the latest real qledger-v1 transactions of other teams' rollups:
  - 43 single 3,783-byte transfer posts and 78 posts that packed several per transaction;
  - 100 `submitBatch`, 100 deposits and 100 withdrawals;
  - finality from 48 real batches' submitted-to-finalized distance.

  Qorax has no rollup of its own, so the cost of our exact transaction is taken from identical 3,783-byte transfers posted by others, and confirmed by the owner-account simulation above.
- **Local timings:** measured on the development MacBook, with real ML-DSA code and the simulated L1.

| N = 64 charges | L1 `TaskEscrow.charge` | Rollup, one post per tx | Rollup, 2 posts per tx (observed median) |
|---|---|---|---|
| L1 transactions | 65 (openTask + charges) | 66 (deposit + posts + 1 batch) | 34 |
| Cost for 64 charges | **1.876 QOR** | 7.171 QOR | 5.519 QOR |
| Cost per charge, all txs included | **0.0293 QOR** | 0.1121 QOR | 0.0862 QOR |
| Provider's money final after | **1 block (~1.5 s)** | batch + 1 h challenge window (2,520 blocks = 61.5 min), then a withdrawal tx (0.09 QOR) | same |
| L1 capacity | ~1,938 charges per block by gas (258k gas each, 500M block limit); 1,000 transactions per EVM window | 138 transfer posts per block (512 KiB posted data per block, shared by all rollups); 64 entries per batch, 10 batches per block | same |
| Per-payment signature | secp256k1 inside an ML-DSA-87-authorised window; receipt ML-DSA-87 checked by `pqcVerify` | **ML-DSA-44 on every transfer**; batch anchor ML-DSA-87 | same |

Real component costs, as medians:

| Transaction | Measured cost |
|---|---|
| `TaskEscrow.charge` | 257,989 gas, 0.02902 QOR. Example: [0x8def2d4b…](https://explore.qore.network/tx/0x8def2d4b3c4f5b3a37b475ee747feab6f76b87930e586f8f52ad2b4210de278c) |
| Transfer post | 327,973 gas, 0.1088 QOR, of which 0.0378 QOR is the posted-data fee. Example: [1E9E3308…](https://explore.qore.network/tx/1E9E3308696DF6EBA9A765AD0256E04B75BB162F4BCB84298D3BD2AE2B314325) |
| `submitBatch` | 729,399 gas, 0.1537 QOR. Example: [929C7A21…](https://explore.qore.network/tx/929C7A21066A88C5EBEE432B2B0B8E9F176D08A27A4D9D49FA6246330A5A63CD) |
| Deposit | 0.0532 QOR. Example: [300A5683…](https://explore.qore.network/tx/300A56838FDBC7BAA9D1A9436BD2A8F2B16926824D6DF22616D6D07455DF6EC6) |
| `executeWithdrawal` | 0.0900 QOR. Example: [1BF34D8D…](https://explore.qore.network/tx/1BF34D8DD5A543FC7DFAFF81EE86A1FAB9C39A59850CF36F08C5EB7117BB4005) |

Local throughput for 64 charges, over two runs:

- **Creating and admitting the charges** took 3.4 to 4.0 s, about 16 to 19 charges/s. That includes the gateway's ML-DSA-87 signing and the agent's ML-DSA-44 signing of every charge, not just the sequencer's checks.
- **Building and anchoring the batch** took 0.28 to 0.37 s.
- **The watchtower replay** took 0.2 to 0.3 s.

**What the numbers say.** On today's testnet, the rollup does **not** make a task charge cheaper or faster than TaskEscrow on L1. It is about 3 to 4 times more expensive per charge, and payment is final after an hour instead of a block.

- **Why it costs more:**
  - each qledger-v1 transfer carries its 1,312-byte public key and 2,420-byte signature;
  - every transfer is posted on L1 at 10 uqor per byte, plus the gas of a hybrid-signed transaction;
  - the batch amortises only the settlement, not the data.
- **Packing helps but cannot win:** with 16 posts per transaction the cost per transfer floors at about 0.076 QOR, still 2.6 times an L1 charge.
- **What the rollup does give:**
  - a post-quantum ML-DSA-44 signature on *every individual payment*, not just on the window that authorises them;
  - payments that need no EVM window slot;
  - an independent, permissionless fraud check.
- **When it would pay off:** a cheaper data price or a more compact qledger transaction format, for example key registration instead of a public key in every transaction. Neither exists today. We report these figures instead of the blueprint's hoped-for saving (§11.1).

## 7. Running it

```bash
pnpm rollup demo 8                 # simulated end-to-end flow (no network)
pnpm rollup params                 # live params + what registering would cost the owner
pnpm rollup register qorax-pay-1   # preflight; refuses before sending when funds are short
pnpm rollup simulate coherence-diana   # owner-signed, NOT broadcast: real gas for posting Qorax charges
pnpm rollup audit veil-pay-1 coherence-diana   # watchtower on live rollups, read-only
pnpm rollup history qday-w4-zvtdw  # re-judge every batch ever submitted, including rejected ones
pnpm rollup receipt coherence-diana 2          # verify a real ML-DSA-87 settlement receipt
pnpm rollup status                 # one JSON object for a console: registration gap, last demo, audits, frauds found
pnpm --filter @qorax/rollup bench 64 --days 3  # the benchmark above
pnpm --filter @qorax/rollup test   # 21 tests
```

Evidence and reports are written to `apps/rollup/data/`, which git ignores.

**With a testnet grant of about 11,004 QOR on the owner account.** Workshop 4 tells teams to ask the organisers on the build.qorechain.io channels. Every signing command must run under the shared chain lock.

```bash
pnpm rollup register qorax-pay-1 --yes   # MsgCreateRollup + MsgBondRollupSubmitter, signed by the owner
# then ROLLUP_ID=qorax-pay-1 in .env, and in code: RdkL1 for reads, EthRdkWriter for writes
pnpm rollup audit qorax-pay-1 --challenge   # with ROLLUP_WATCHER_MNEMONIC: a separate, funded watchtower account
```

## 8. What is real, what is simulated, what is missing

| Part | Status |
|---|---|
| Research: costs, formats, rules, DA, challenge and finality | **Done**, from official sources and live chain queries (§1) |
| Rollup registration | **Not possible on the testnet with our funds.** Live params confirmed; the chain itself refused a simulated `MsgCreateRollup` for insufficient funds. Code path ready (`register --yes`) |
| Deposits, posts, batches, anchors, challenges, withdrawals *for Qorax's rollup* | **Simulated locally** (`SimulatedL1`), behind the same interface as the real writers. The rules come from the RDK's own code |
| Posting a Qorax charge from the owner's account | **Real write path checked by node simulation**: signed, not broadcast |
| Watchtower: rebuild from L1 data, `data_hash` check, replay, fraud proof | **Real on the testnet**, read-only, on live rollups and their whole history: 4 real invalid batches detected |
| Watchtower challenge transaction | **Simulated** (upheld, bond slashed 50/50). On the testnet it found nothing still challengeable, and it holds no funded key of its own (`ROLLUP_WATCHER_MNEMONIC` is empty) |
| ML-DSA-87 settlement receipt verification | **Real on the testnet** (a third party's batch) |
| Accounting rule and receipt-to-payment mapping | **Implemented and tested**; exercised in the simulated flow |
| Wiring into the agent and gateway | **Not done.** The gateway does not yet sign `Qorax:l2charge:v1` receipts, and the agent does not yet choose the rollup venue. `signL2ChargeReceipt` and `payReceipt` are ready for it |
| L2 balance privacy (ML-KEM) | **Not supported** for qledger-v1 (zk rollups only), and would break public verification |

The watchtower is independent in code: it is built only from a `RollupReader` and its own optional writer, and it shares no state with the sequencer or the batcher. In the demo it runs in the same process; on the testnet it runs alone (`audit`, `history`).
