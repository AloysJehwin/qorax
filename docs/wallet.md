# Your wallet: connect, cash in and out, and every charge

Until now the console signed everything with a wallet the server holds (the **dev wallet**, from `QORE_MNEMONIC`). This adds the user's own wallet:

- You connect **QoreX**, see your balances update live, deposit and withdraw, fund your agent, and sign owner actions in your own wallet.
- A **charges ledger** lists every charge your money paid, read from the chain rather than from anything an agent reports.
- You can **approve an AI assistant's task with your own ML-DSA-87 key**, in the browser.

Where the chain needs a signature that QoreX does not produce for websites, the console says so and falls back to the dev wallet. That fallback is labelled **server-signed** everywhere it appears.

The code:

| Part | Path |
|---|---|
| Browser | `apps/web/src/wallet/` |
| Backend routes | `apps/control/src/wallet.ts`, mounted by the local control API and by the hosted function |
| Pure logic | `packages/core/src/ledger.ts`, `wallet-contracts.ts`, `qoresign.ts` |
| Browser approvals | `apps/mcp/src/authorization.ts` and `connect.ts` |

## 1. What QoreX can do for a website (research, 1 December 2026)

Sources:

- **[D1]** [Integrate a dApp with QoreX](https://docs.qorechain.io/qorex/dapp-integration/)
- **[D2]** [Browser extension](https://docs.qorechain.io/qorex/browser-extension/)
- **[D3]** [Security and recovery](https://docs.qorechain.io/qorex/security-and-recovery/)
- **[D4]** [EVM development](https://docs.qorechain.io/developer-guide/evm-development/)
- **[D5]** [QoreX integrations](https://docs.qorechain.io/developer-tools/qorex-integrations/)
- **[G]** [github.com/qorechain/qorex-integrations](https://github.com/qorechain/qorex-integrations)
- **[Q]** `@qorechain/qoresign` 0.1.0 on npm, whose source we read
- **Probe:** our own read-only probe of the testnet

The docs describe QoreX extension 0.4.6 and app 1.2.6. The `@qorechain/qorex-*` 0.1.0 packages and [G] describe the older 0.3.x extension, which could not yet sign on the EVM lane or sign messages. [D5] itself says those packages are older than the wallet. Where they disagree, we follow [D1].

| Question | Answer | Source |
|---|---|---|
| What does QoreX inject? | `window.qorex` with three providers: `evm` (EIP-1193), `native` (Keplr-style) and `svm`. | [D1], [D2] |
| Does it set `window.ethereum`? | **No.** The extension never sets it, and never overwrites another wallet's. Pick QoreX by EIP-6963. | [D1] |
| Does it announce over EIP-6963? | **Yes**, rdns `network.qore.qorex`, name "QoreX". | [D1], [D2], [G] `constants.ts` |
| Is the native provider a Keplr drop-in? | **No.** It never sets `window.keplr`, and `signAmino` and `sendTx` do not exist. It offers `enable`, `getKey`, `signAndBroadcast`, `signDirect`, `signArbitrary`, `verifyArbitrary` and `getOfflineSigner*`. | [D1] |
| Can it sign EVM transactions on chain 9800? | **Yes**: `eth_sendTransaction`, `personal_sign` and `eth_signTypedData_v4`, from a coin-60 ("Ethereum") account only. A coin-118 account gets code 4100. | [D1], [D4] |
| Does an EVM transaction need a window? | QoreX handles it. When no window covers the transaction, the approval opens one for exactly that transaction: limited to value plus maximum fee, about 10 minutes, and to the contracts called. | [D1] |
| Can a site switch the network? | **No.** Switching between testnet and mainnet answers 4100; the user switches inside QoreX (Developer mode, then "Switch to testnet (diana)"). | [D1] |
| Can it sign native or hybrid transactions for a site? | **Yes**, with `signAndBroadcast(messages)`. QoreX decodes the messages, adds the ML-DSA-87 layer and broadcasts. | [D1] |
| Can a site ask for `MsgOpenEVMWindow`? | **No.** Opening, closing and clearing windows are wallet-only and refused from any site, even inside `MsgExec`. So are registering or rotating a PQC key, spending rules, authenticators and authz grants. | [D1] |
| Can it sign arbitrary messages? | **Yes**, with `signArbitrary` (QoreSign message-signing-v1), which gives two signatures. See below. | [D1], [Q] |
| What key types sign messages? | `signArbitrary`: ADR-36 with the account's secp256k1 key (eth_secp256k1 for coin 60), **plus ML-DSA-87** over `"qorechain-msg-v1|" + chainId + "|" + data`. `personal_sign`: secp256k1 only, readable text only, and never exactly 32 bytes. | [D1], [Q] |
| How is a message signature verified? | On the server, against the key registered on chain, never one the client sends. `@qorechain/qoresign` does it: `verifyMessage`, or `verifyMessageWithChain` with the chain lookup. | [D1], [Q] |
| Is ML-DSA-44 used? | Not found in the QoreX sources. Only ML-DSA-87 appears. | |
| Wallet adapter packages | All 0.1.0 and older than the wallet [D5]: `@qorechain/qorex-types`, `qorex-rainbowkit`, `qorex-cosmos-kit`, `qorex-interchain-kit`, `qorex-wallet-mock`. Also `@qorechain/wallet-adapter` 0.6.0 (Keplr and Leap, plus QoreX `signAndBroadcast` helpers). We use none of them: the console talks to `window.qorex` and EIP-6963 directly, with no new dependency. | npm, [D5] |

### Does an EVM transaction from an account without a PQC key need a window?

**It needs both.** Since chain v3.2.0 (testnet height 5,920,000), the EVM lane admits a transaction only from an account that has:

1. a registered ML-DSA-87 key, and
2. an open window with room for the transaction.

Without both, `eth_sendRawTransaction` is refused with codespace `pqc`, codes 26, 27 or 28 ([D4]). [D3] adds that a window alone does not help: the key has to be registered first, and QoreX registers it with the account's first transaction. So **MetaMask alone cannot send on Diana.** It works only for an account whose key QoreX has registered (the same phrase, coin 60), inside a window that covers the call.

The probe was read-only and signed nothing:

- **`eth_estimateGas` from a fresh, never-funded address answered `21000`.** Simulation does not apply the window rule, so it cannot show the rule either way.
- **Every one of the 10 most recent EVM senders had a registered key and a window record** (blocks 11,108,259 to 11,108,420, checked through `/qorechain/pqc/v1/account` and the window route). This matches the documented rule.

## 2. Who signs what

| Action | Signed by | Why |
|---|---|---|
| Fund the agent's gas (QOR transfer) | **your wallet** | `eth_sendTransaction`; QoreX opens the per-transaction window. The demo wallet never does this. |
| Deposit QOR into the L2 (your account, or the agent's L2 budget) | **your wallet** | `AgentRollup.deposit(account)` on L1 |
| Vault: create, deposit (approve, then deposit), withdraw, set the mandate, revoke the executor | **your wallet** | plain EVM calls by the vault owner |
| Test-token faucet (qUSD, qETH) | **your wallet** | `faucet()` on the token |
| Close a task (refund) | **your wallet**, if you own the task | `TaskEscrow.close`. Console tasks are owned by the dev wallet, so Mission Control still closes them on the server. |
| Approve an AI assistant's task (MCP) | **your wallet** (QoreX `signArbitrary`), or the server | Only the task owner's wallet counts (see section 6). |
| Withdraw from the L2 | **your wallet** (QoreX `signArbitrary`) | AgentRollup v2 also accepts the QoreSign form, `"qorechain-msg-v1\|qorechain-diana\|" ‖ withdrawMessage`, checked with `pqcVerify` against your registered key ([docs/l2.md](l2.md) §5). QoreX signs exactly that. The Demo wallet's withdrawals stay server-signed. |
| Claim a final L2 withdrawal | **your wallet** | `AgentRollup.claim` with the Merkle proof from `GET /l2/exit/<id>`, prepared by `/api/wallet/prepare` (`l2Claim`). Anyone may relay a claim; the money goes to the recipient the account signed. Demo wallet: server-signed. |
| New mandate: create the vault, deposit, `setMandate`, cash in the agent's data budget | **your wallet** | Each step goes through `/api/wallet/prepare` and `w.run`; with the Demo wallet the server signs each step, and every step says which signer signed it. |
| Open or close a window, register a PQC key, link the agent's spending key | QoreX's own screens, or the server | QoreX refuses these from any website [D1]. |

The console shows the signer on every card, on every line of "This session", and on the wallet pill:

- **signed in your wallet** for actions your wallet signed;
- **server-signed (dev wallet)** for everything the backend signed.

**The Demo wallet (server-signed)** is the dev wallet as a wallet choice. The hosted demo needs it, because judges will not have QoreX on testnet. Nothing is signed in the browser in this mode. Its actions go to `POST /api/wallet/demo/execute`, which needs the access code online, like every other owner write.

## 3. Connect

`useWallet()` (in `WalletProvider.tsx`) gives the connected account, its network, live balances and `run(action)`. The adapters (`adapters.ts`) are:

- **QoreX.** The EIP-6963 announcement (or `window.qorex.evm`) is used for transactions; `window.qorex.native.signArbitrary` is used for ML-DSA-87 messages.
- **Other EIP-1193 wallets**, found by EIP-6963 or a bare `window.ethereum`. Each one is labelled "EVM only; needs a QoreX-registered account".
- **Demo wallet (server-signed).**

Discovery keeps listening, so a wallet that announces late still appears. The console reconnects silently to the wallet you used last time, using `eth_accounts`, which never opens a prompt.

**Addresses.** The pill and the wallet screen show both spellings of your account, `0x…` and `qor1…`. They are converted locally, in `address.ts`, with a small bech32 implementation.

**Network.** A badge shows Diana, or "Wrong network".

- For another EIP-1193 wallet, the prompt calls `wallet_switchEthereumChain`, and on 4902 `wallet_addEthereumChain` with the parameters from `GET /api/wallet/config`: chain id `0x2648`, RPC `https://evm-testnet.qore.host`, explorer `https://explore.qore.network`, currency QOR with 18 decimals.
- For QoreX, the prompt tells you how to switch inside QoreX, because a site cannot.

**Balances** refresh every 6 seconds while the tab is visible, about every second block. They are:

- L1 QOR;
- L2 pending and finalized;
- qUSD and qETH;
- each vault you own, with its holdings and mandate;
- the agent's gas balance, with a warning below 0.5 QOR.

## 4. Cash in, cash out, fund the agent

**Deposit into the L2.** This calls `AgentRollup.deposit(account)`, with `account` set to you or to the agent (its L2 budget for oracle ticks). Your wallet signs it.

**Withdraw from the L2, signed in QoreX** (`wallet/l2Withdraw.ts`). AgentRollup v2 accepts a withdrawal signed the way QoreX signs for websites, so your own L2 balance comes out without the server:

1. The console reads `GET /api/l2/info` (rollup, EVM chain id, and `cosmosChainId`, which is set only on a rollup that accepts the QoreSign form) and `GET /api/l2/nonce/<you>`.
2. It builds the withdraw message in the browser, byte for byte `withdrawMessage` of `packages/core/src/l2-codec.ts`: `abi.encodePacked("Qorax:l2withdraw:v1", chainId, rollup, account, recipient, uint128 amount, uint64 nonce)`, 135 bytes. A test checks it against the core encoder.
3. QoreX signs it: `window.qorex.native.signArbitrary("qorechain-diana", <your qor1>, messageBytes)`. That is ML-DSA-87 over `"qorechain-msg-v1|qorechain-diana|" ‖ message` (plus the ADR-36 half). The console takes the ML-DSA-87 half (`pq.signature`, base64) as 0x hex.
4. It posts `{ account, recipient, amountWei, nonce, sig }` to `POST /api/l2/withdraw`. The sequencer checks the signature with the contract's own rule (`verifyAuthorization`) and puts the withdrawal in the next batch; it answers `exitId` and `claimableAt`.
5. After the challenge window, **Claim in my wallet** reads `GET /api/l2/exit/<id>` (the Merkle proof) and your wallet sends `AgentRollup.claim` (prepared as `l2Claim`).

Every step appears in "This session" as **signed in your wallet**. The exits list merges what the sequencer reports for your address (`GET /l2/exits/<you>`, with `GET /l2/exit/<id>` for whether a final exit is paid) with the ones this browser started.

**With the Demo wallet** the withdrawal is still server-signed, for the dev wallet's own L2 account only: the backend calls the L2 client's `withdraw` and later `claim`, both labelled **server-signed (Demo wallet)**. Another EVM wallet cannot withdraw from the L2, because only QoreX makes the ML-DSA-87 signature.

**Vault.**

- Create your vault.
- Deposit: an exact-amount `approve`, then `deposit`, as two transactions your wallet signs one after the other.
- Withdraw to yourself.
- Set the mandate:
  - the executor (by default, the agent);
  - the pool;
  - the most per trade and per day, in qUSD;
  - the most slippage against the oracle;
  - a cash-out price;
  - the data budget;
  - how long it lasts.
- Revoke the executor.

With QoreX, **"Also sign it with ML-DSA-87"** signs a plain-text copy of the mandate terms with your post-quantum key, and the backend verifies it against your key on chain (`POST /api/wallet/verify-signed`). The on-chain mandate itself is an EVM transaction, and those are classical secp256k1 [D1]. This second signature is post-quantum evidence of the same terms.

**Faucet.** Buttons for qUSD and qETH call the token's own `faucet()`.

**Fund the agent.** This is a prepared plain transfer of QOR to the agent's 0x address, which you sign in your wallet. The screen shows the agent's gas balance and warns when it is low. **The server never sends this transfer**, not even in demo mode.

**How a transaction is built.** The backend prepares it (`POST /api/wallet/prepare`): target, calldata and value. Your wallet signs it. The backend never sees a signature or a key. QoreX decodes the calldata on its own approval screen, so you can check what the console prepared. A prepared transfer is capped at 50 QOR, as a guard against a typo.

## 5. The charges ledger

`GET /api/wallet/ledger?address=…` (`Ledger.tsx` in the browser) lists every charge the address's money paid:

| Kind | Read from |
|---|---|
| TaskEscrow charges | `Charged` events of tasks this address opened (`TaskOpened.owner`). Each was paid against a gateway receipt that `pqcVerify` accepted. |
| x402 payments (L1) | EVM transfers from you or your agent to a capability's x402 `payTo`, found in QoreChain's REST transaction index |
| L2 micro-payments | the rollup sequencer's receipts where you or your agent paid (oracle ticks) |
| Vault trades | `Rebalanced` and `CashedOut` events of your vaults, priced against the oracle: cost = trade size × the execution price's gap from the oracle (the pool fee plus price impact), in qUSD |
| EVM window fees | the fee of every `MsgOpenEVMWindow` you or your agent signed |
| Gas fees | the fee of every other transaction you or your agent signed. For EVM transactions this is the fee the node reports as deducted. |

**Which agents count.** The ledger counts the agent of every task you opened, plus the backend's configured agent.

**Attribution.** Charges carry no capability id. The capability is inferred from the price, and capabilities that share a price are shown together (for example "docs.outline or data.analyze"). An L2 receipt's memo names the capability when the payer set one.

**Views.** The ledger groups charges by kind, agent, capability and provider, draws a timeline of QOR per hour (or per day, over longer spans), and links every row to the explorer.

**Reads are cached and 429-aware.** They go through the Sentinel's `ChainReader`:

- at most 3 at once;
- exponential backoff on 429 and 5xx;
- finalized 10,000-block log chunks cached for the life of the process.

The ledger is cached for 60 seconds per address; Refresh asks for a new one at most every 20 seconds. Balances are cached for 4 seconds. They use a second reader, so a cold ledger scan never stalls the live balances.

**A live read on testnet** (the dev wallet, 1 December 2026, about 21:25 UTC):

- 175 charges, in 21 seconds, with 43 reads and 0 rate-limited;
- **TaskEscrow:** 25 charges, 9.25 QOR, the same 25 the Sentinel re-verified;
- **x402:** 2 payments, 0.75 QOR;
- **window fees:** 38, 4.56 QOR;
- **gas:** 110 fees.

## 6. Approvals signed in your wallet (MCP)

The approval screen (`#approve=…`) now has **"Approve with QoreX (your ML-DSA-87 key)"** next to the server button. The server button is now labelled as signing with the dev wallet's key.

1. `GET /api/proposals/approval-request?proposal=…` returns the authorization's fields and the exact text to sign. That text is `"qorax:mcp-auth:v1\n" + canonical JSON`, about 430 bytes. The fields now include `scheme: "qoresign-msg-v1"`, so the scheme is itself signed.
2. QoreX shows that text and signs it with `signArbitrary`.
3. `POST /api/proposals/approve-signed` checks the request before it issues the reference:
   - the proposal is unexpired and its terms are unchanged;
   - the signer is the task owner;
   - the times are in range;
   - both QoreSign halves verify (`verifyMessage` from `@qorechain/qoresign`), with the ML-DSA-87 half checked against the owner's key **as registered on chain**.
4. `run_task` checks the reference again with the same function, before any money moves.

The existing server-signed path is unchanged, and the two schemes sit side by side in `verifyAuthorization`.

**Why the owner's wallet, and not any wallet.** The task is funded from the escrow owner's account, which in this build is the dev wallet. So the approval must come from that account. To approve in your browser, import the dev wallet's phrase into QoreX and select its Ethereum (coin 60) account.

**Online, `approve-signed` needs no access code.** The owner's signature is the authorization, and a forged one is refused. `/api/wallet/prepare` and `/api/wallet/verify-signed` are also open, because they sign and spend nothing.

## 7. API

| Route | What | Signs |
|---|---|---|
| `GET /api/wallet/config` | network, `wallet_addEthereumChain` parameters, contract addresses and where each came from, the demo wallet, the agent, whether the L2 client is present, the signing table | nothing |
| `GET /api/wallet/balances?address=` | L1, L2, tokens, vaults, the agent's gas | nothing |
| `GET /api/wallet/ledger?address=[&fresh=1]` | the ledger and its aggregates | nothing |
| `POST /api/wallet/prepare` | `{action, …, from}` → `{steps: [{to, data, value, chainId, call, description}]}`. Actions: `fundAgentGas`, `l2Deposit`, `l2Claim`, `faucet`, `vaultCreate`, `vaultDeposit`, `vaultWithdraw`, `setMandate`, `revokeExecutor`, `closeTask` | nothing |
| `POST /api/wallet/verify-signed` | `{signer, text, signature}`: checks a QoreSign message against the signer's key on chain | nothing |
| `POST /api/wallet/demo/execute` | the dev wallet runs a prepared action: one window scoped to exactly its targets, then each call simulated, estimated and sent. Refuses `fundAgentGas`. | **server** |
| `POST /api/wallet/l2/withdraw`, `/api/wallet/l2/claim` | through the L2 client (the Demo wallet) | **server** |
| `GET /api/l2/info`, `/api/l2/nonce/<addr>`, `POST /api/l2/withdraw`, `GET /api/l2/exit/<id>` | the sequencer's own API ([docs/l2.md](l2.md)); the withdrawal carries your QoreX signature | the user's wallet |
| `GET /api/proposals/approval-request`, `POST /api/proposals/approve-signed` | browser approvals | the user's wallet |

## 8. Settings

These are optional. Nothing new is needed for the current testnet deployment.

| Name | Where | Purpose |
|---|---|---|
| `QORAX_WALLET_CONTRACTS` | control, hosted | JSON overriding wallet contract addresses, e.g. `{"rollup":"0x…","qUSD":"0x…","vaultFactory":"0x…"}`. Without it, addresses come from `L2_DEPLOYMENTS` and `DEFI_DEPLOYMENTS` in `@qorax/core`, then `ESCROW_ADDRESS`. |
| `L2_SEQUENCER_URL` | control, hosted | the sequencer the L2 client reads (balances, receipts) and writes through (withdraw, claim) |

## 9. Tests and checks

- **`packages/core/src/wallet.test.ts`** (10 tests):
  - QoreSign verification with real hybrid signatures made by `@qorechain/qoresign` (QoreX's own scheme), including Keplr-shaped fields;
  - refusals for a changed message, another chain, a classical-only signature, and a missing or different key;
  - contract resolution and prepared calldata, decoded back;
  - each ledger reader, and the aggregation.
- **`apps/mcp/src/wallet-approval.test.ts`** (3 tests):
  - a wallet-signed approval runs a task;
  - refusals for another wallet, a changed field, a classical-only signature, a reference spliced onto another proposal, and a tampered ML-DSA-87 signature at `run_task`.
- **`apps/control/src/wallet.test.ts`** (8 tests): every route against a fake chain, including the cache, the 501s without an L2 client, the refusal to fund the agent from the server, and `verify-signed`.
- **`apps/hosted/src/app.test.ts`** (+1 test): the open and guarded wallet routes.
- **`apps/web/src/wallet/l2Withdraw.test.ts`** (4 tests): the withdraw message equals `withdrawMessage` from `l2-codec.ts`; the ML-DSA-87 half of a QoreSign signature (base64, hex or bytes) as hex; nonce, QoreX signing and the POST in order; a v1 rollup and a zero amount refused.
- **`apps/web/src/data/mandateFlow.test.ts`** (5 tests): the mandate's steps, its encoding (base units, the cash-out price at 1e8, the expiry), refusals before anything is signed, the run through the wallet with the new vault found, and a stop at the first refusal.
- **`apps/web/src/wallet/wallet.test.ts`** (12 tests):
  - address conversion against the dev wallet's known pair;
  - 18-decimal parsing;
  - the EIP-1193 adapter against a mocked provider: connect, send, receipt, switch then add chain, QoreX's refusal to switch, plain-word errors, events, `signPq`;
  - EIP-6963 and `window.qorex` discovery.
- **In the built-in browser**, on localhost, with a mocked QoreX injected into the page (it signs and broadcasts nothing):
  - connect: the EIP-6963 discovery; a decline shown in plain words; a silent reconnect;
  - both spellings of the address; the network badge; the QoreX-specific wrong-network prompt;
  - live balances from the real testnet;
  - fund the agent: prepared by the real backend, sent through the mock;
  - the ledger, with the timeline and the groupings;
  - Demo wallet mode;
  - the approval screen: the mocked QoreX was asked to sign the 430-byte authorization text, and the backend refused its fake signature ("the classical key does not control qor1…");
  - wave 4, L2 withdrawal: the mocked QoreX was asked to `signArbitrary("qorechain-diana", qor1…, 135 bytes starting "Qorax:l2withdraw:v1")`, and the real sequencer (AgentRollup v2 on the testnet, mounted in a local control API) refused its fake signature: "bad signature on the withdrawal". Nothing was batched;
  - wave 4, New mandate: with the mocked QoreX, "Sign the mandate in your wallet" prepared `AgentVaultFactory.createVault` through `/api/wallet/prepare` and asked the wallet; the mock declined, so step 1 shows "You declined in your wallet. Nothing was signed." and the later steps stay pending.

No testnet transaction was sent for this work: **0 QOR spent.**

## 10. Known limits

- **The flows were not tested against the real QoreX extension.** Its behaviour is taken from its documentation, and the signature format is checked against `@qorechain/qoresign`, the library QoreX's docs name for verification.
- **L2 withdrawals signed in QoreX were tested with a mocked `window.qorex` only.** AgentRollup v2 accepts the QoreSign form, and a withdrawal signed in exactly that form was claimed on the testnet ([docs/l2.md](l2.md) §5), but by our own code, not the extension. In the browser, the mock was asked to sign the 135-byte message for `qorechain-diana`, and the sequencer refused its fake signature in plain words. On v1 (raw signatures only) the console refuses before asking QoreX.
- **Console tasks are still funded by the dev wallet.** Funding a task from your own wallet needs the gateway grant (ML-DSA-87, from the task owner) and the PolicyManager grant to come from your account too. That is the next step. The wallet already prepares `TaskEscrow.close` for tasks you own.
- **The ledger reads the latest 100 indexed transactions per account,** and TaskEscrow logs from block 10,990,000 (at most 30 chunks). The node keeps logs only from height about 8.79M. When a limit is hit, the ledger says so.
- **Vault trade costs are priced against the oracle's price in the event,** not against a separate market price.
