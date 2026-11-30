# QoreChain validation notes

Checked 2026-11-29 against docs.qorechain.io, build.qorechain.io, github.com/qorechain and live testnet calls.
"Probed" = verified by a live call from this machine; everything else is what the docs state.

## Hackathon (build.qorechain.io)

- **Deadline: 2 December 2026, 23:59 UTC.** No submit button: the project becomes read-only at the deadline.
- Judging 6-15 Dec, winners 16 Dec.
- **One category per project.** Rubric (same for all categories): works as described 25%, QoreChain tech usage (verified in repo and on chain) 25%, PQ correctness and security 20%, originality 15%, clarity/UX/docs 15%.
- Required: public GitHub repo under MIT or Apache-2.0 with the licence file, README, 16:9 cover image (at least 1200x675), video up to 3 minutes, and the qor1... testnet address(es) used. Credit every library or kit in the README. Commits count from 4 Nov. Copied projects are disqualified.
- Registration: connect GitHub, X and a QoreX testnet address.

| Category | Team | Prizes | Technical requirements |
|---|---|---|---|
| Post-Quantum AI Agents | 1-4 | $1,500 / $750 | Scoped EVM window; tx, value, duration and target limits; smart-account spending rules; authenticated messaging. The agent needs its own window. |
| Protocol Builders | 2-4 | $3,000 / $1,500 | ML-DSA-signed batches, withdrawal, verified settlement receipt, watchtower, ML-KEM data protection, threat model |
| Post-Quantum dApp | 1-3 | $1,500 / $750 / $500 | Scoped window, pqcVerify, two-stage QCAI audit, Foundry or Hardhat tests |
| Encrypted Apps | 1-4 | $1,500 / $750 | ML-KEM-1024, registered recipient keys, ML-DSA key binding, client-side encrypt/decrypt |

- Special awards: Best AI-Native Build $500 (tick AI-native on the form and add `AI_USAGE.md`), Top-Quality 7 x $250 (score at least 70 and win nothing else), People's Choice, Regional, Q-Day Survivor.
- Competition: about 35 "agent spends within on-chain limits" entries already in the AI Agents category (246 projects total). Sandboxes and credential brokering weren't seen in the entries checked; MCP appears in only one (AegisQore).

## Testnet (qorechain-diana)

| Item | Value |
|---|---|
| Chain ID / EVM chain ID | `qorechain-diana` / `9800` (probed: `0x2648`) |
| EVM JSON-RPC | `https://evm-testnet.qore.host` (probed) |
| REST | `https://api-testnet.qore.host` (probed) |
| Consensus RPC | `https://rpc-testnet.qore.host` |
| Explorer | `https://explore.qore.network` (switch to Testnet) |
| Faucet | `https://dashboard.qorechain.io/faucet`, 100 QOR per 24 h |
| Token | QOR, base denom `uqor`, 6 decimals (EVM side uses 18) |

The testnet "can be reset without notice".

## What the blueprint assumed vs what exists

| Blueprint assumption | Status on testnet |
|---|---|
| `pqcVerify` | **Exists.** Precompile `0x...0a01`, `pqcVerify(bytes pubkey, bytes signature, bytes message) view returns (bool)`, about 85-90k gas. `pqcKeyStatus(address)` at `0x...0a02`. Testnet only; an inactive precompile returns empty `0x`, so check the return length. |
| Scoped EVM windows | **Exists**, as a Cosmos-lane message, not a contract. Bounds: blocks (1-17,280), max txs (1-1,000), max value, `native_only`, `allowed_targets`. CLI `qorechaind tx pqc open-evm-window`; SDK `openEvmWindowMsg` / `fetchEvmWindow` (`@qorechain/sdk` 0.9+). Errors: 26 no window or key, 27 expired or out of scope, 28 bad bounds. Caveat: `allowed_targets` limits which contracts, not amounts or approvals. |
| Smart-account spending policies | **Exists**: `x/abstractaccount` (probed `enabled: true`; disabled on mainnet). Rules: `daily_limit`, `per_tx_limit`, `allowed_denoms`, `denom_limits`, `allowed_evm_calls`. Agent keys are added as authenticators (`ed25519` or `secp256k1`) with permissions and an expiry. Errors: 5 spend limit, 6 expired, 10 permission denied, 11 replay. Workshop 2's `02-pq-agent` shows the whole flow. |
| A compromised classical key can't authorize | **True for registered accounts.** Native lane: hybrid signatures required, no classical fallback. EVM lane: a classical key can't open a window, only act inside an open one. |
| Authenticated agent messaging | **No chain API.** Build it ourselves with QoreSign (ML-DSA-87 message signing) and optionally QoreSeal. |
| QoreSeal | **Exists**, `@qorechain/qoreseal` 0.1.0, ML-KEM-1024 + X25519. Node 20+ documented; browser support not documented. |
| Agent / capability registry on chain | **Doesn't exist.** It would be our own Solidity contracts. |
| QoreAgent rollup | RDK 0.9.x with qledger-v1. Rollup txs are signed with ML-DSA-44, settlement anchors with ML-DSA-87. Needs about 12,010 test QOR (stake + bond) against a 100 QOR/day faucet. The docs said no rollup existed yet on either network. |
| x402 | Not mentioned anywhere. |

## Accounts and keys

- QoreX's default account is coin type 118 (`m/44'/118'/0'/0/0`). **It cannot sign EVM transactions.**
- The EVM lane needs an `eth_secp256k1` key (coin type 60). In QoreX: *Your accounts → Add an Ethereum account (coin 60)*. Its 0x address equals MetaMask's for the same phrase.
- ML-DSA-87 key = `SHAKE256("qorechain:pqc:v1|" + address + "|" + mnemonic)`. Deterministic, per address, no separate backup.
- QoreX has no "export private key" button. The secret it exposes is the 24-word phrase (*Reveal recovery phrase*, password required).

## Useful packages (TypeScript)

`@qorechain/sdk` / `@qorechain/evm` 0.14.0, `@qorechain/qoresign` 0.2.0, `@qorechain/qoreseal` 0.1.0, `@qorechain/mcp` 0.1.0 (read-only MCP server), `create-qorechain-dapp` 0.14.0.
Example code: github.com/qorechain/build-before-qday (workshop-2/01-qday-vault for pqcVerify, workshop-2/02-pq-agent for agent limits).

## Testnet run, 2026-11-30

- `pqcVerify` and `pqcKeyStatus` **probed live**: TaskEscrow at `0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0` verified two gateway ML-DSA-87 receipts and paid the provider.
- A `charge` with the real verification costs **~258k gas**.
- The EVM lane appears to bill **at least 50% of the gas limit**: a 1.5M limit was billed exactly 750,000. Size limits from `eth_estimateGas` (+30%), not fixed guesses.
- A failed simulation shows the contract's custom error (e.g. `ReceiptAlreadySettled`) without spending gas or a window slot. Always simulate before writing.
- `MsgOpenEVMWindow` on an account with a live window replaced it (no close needed).
- A window's value cap counts the transaction's `value` as well as fees: a 3 QOR deposit needs a cap above 3 QOR (`pnpm wallet window ... --max-qor 5`).
- Registration through `buildRegisterPqcKeyMsg` with a proof of possession gives `possession_proven: true`, which TaskEscrow requires for the gateway.
