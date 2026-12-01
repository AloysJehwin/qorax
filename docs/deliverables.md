# Sealed, anchored deliverables

Until now the agent finished a task by handing over two files, a deck and a report, which the browser downloaded. That works, but it is a web2 delivery: you trust our server for what you got and who made it.

With sealed delivery switched on, the agent's output is a **token in your wallet**, not a download:

1. **Sealed to you.** Each file is encrypted to your post-quantum key (ML-KEM-1024 combined with X25519). Only your recovery phrase opens it.
2. **Content-addressed.** The file has a fingerprint (`contentHash`, the SHA-256 of the file) and so does its sealed copy (`sealedHash`, the SHA-256 of the encrypted bytes). The token points to `qorax://<sealedHash>`.
3. **Signed by the agent.** The agent signs the task, both fingerprints and the address with its ML-DSA-87 key.
4. **Checked and minted on chain.** `DeliverableRegistry` checks that signature with QoreChain's `pqcVerify` precompile against the key the agent registered on chain, and mints an ERC-721 token to the task's owner, as TaskEscrow records it.
5. **Verifiable by anyone, openable by you.** From the chain alone, anyone can confirm who delivered what for which task. Whoever holds your phrase can fetch the sealed bytes, check them against the token and decrypt them. Our server is not trusted at any step.

It is **on by default**. DeliverableRegistry, DeliverableData and AgentRegistry default to the testnet deployment built into `@qorax/core` (`deliveryAddresses` in `packages/core/src/deliver-config.ts`), and the env variables override them. `SEALED_DELIVERY=off` switches it off, and Qorax then writes plain files as before. If sealing cannot start in a run (for example, no seal key is published and none is configured), the run still finishes with the plain files and says why. It has run end to end on testnet: see [Testnet run](#testnet-run-2026-12-01-utc).

## What happens in a run

After the agent has settled its receipts and written `report.md` and `presentation.pptx`:

| Step | Who | What |
|---|---|---|
| Find your key | agent | Reads your seal key from your identity in `AgentRegistry`. If you have not published one, it falls back to `OWNER_MLKEM_PUBLIC_KEY`. |
| Seal | agent | Compresses each file, then encrypts it to your key. |
| Store | agent | Posts the sealed bytes on chain to `DeliverableData` (if they are 96 KiB or less) and also keeps a copy in a local content-addressed folder. |
| Sign and anchor | agent | Signs with ML-DSA-87 and calls `DeliverableRegistry.anchor` through its own scoped window. That window now admits TaskEscrow, DeliverableRegistry and DeliverableData, and nothing else. |
| Mint | chain | Checks the signature with `pqcVerify` and mints token #N to you. |
| Report | agent | Emits a `deliverable` event: token id, both hashes, uri, anchor tx and explorer link. The console shows it. |

You then open a token:

```bash
pnpm deliverable open <tokenId>      # verify, fetch, decrypt, write the file
pnpm deliverable accept <tokenId>    # optional: accept the delivery on chain
```

## Exact construction

**Your seal key.** It is derived from your recovery phrase in the same way the chain derives your ML-DSA-87 key, so there is nothing new to back up:

```
seed  = SHAKE256("qorax:mlkem:v1|" + <qor1 address> + "|" + <mnemonic>, 32 bytes)
keys  = QoreSeal sealKeysFromSeed(seed)
        ML-KEM-1024 keypair: KeyGen(HKDF-SHA-256(seed, "", "qorechain-qoreseal-keys-v1|ml-kem-1024", 64))
        X25519 secret:       HKDF-SHA-256(seed, "", "qorechain-qoreseal-keys-v1|x25519", 32)
published key = ML-KEM-1024 public key (1,568 bytes) || X25519 public key (32 bytes) = 1,600 bytes
```

`pnpm deliverable key` prints the published key. `pnpm deliverable publish-key` stores it in your `AgentRegistry` identity (`mlkemPublicKey`). A bare 1,568-byte ML-KEM-1024 key is also accepted; it seals in ML-KEM-only mode.

**Sealing** uses [`@qorechain/qoreseal`](https://www.npmjs.com/package/@qorechain/qoreseal) 0.1.0, envelope v1, hybrid mode, one recipient:

```
frame      = "QXD1" | codec (1 byte, 1 = brotli) | meta length (2 bytes) | meta JSON {name, mime, size} | brotli(file)
salt, dek  = 16 and 32 random bytes
(ctK, ssK) = ML-KEM-1024.Encaps(owner ML-KEM key)
ctX        = X25519 ephemeral public key;  ssX = X25519(ephemeral secret, owner X25519 key)
shared     = SHA3-256("qorechain-qoreseal-hybrid-v1" || ssK || ssX || ctX || owner X25519 key)
kek        = HKDF-SHA-256(shared, salt, "qorechain-kem-v1|<chain id>|qorax-deliverable", 32)
wrapped    = AES-256-GCM(kek, zero nonce, aad = header fields of this entry).encrypt(dek)
payload    = AES-256-GCM(dek, random 12-byte nonce, aad = envelope header || "qorax:deliverable:v1").encrypt(frame)
sealed     = header (fixed fields, recipient hint, ctK, ctX, wrapped, nonce) || payload
```

The file is safe if either ML-KEM-1024 or X25519 holds. The chain id is bound into the key derivation and the purpose string, so a sealed file cannot be replayed into another context. Compressing before encrypting matters: pptxgenjs stores its zip uncompressed, so a 138 KB deck seals to about 10 KB.

**Fingerprints and address.**

```
contentHash = sha256(file)
sealedHash  = sha256(sealed)
uri         = "qorax://" + sealedHash
```

**The agent's signature** is ML-DSA-87 (FIPS 204, 4,627 bytes) over exactly what `DeliverableRegistry.deliverableMessage` returns:

```
abi.encodePacked("qorax:deliverable:v1", block.chainid, registry address, taskId, contentHash, sealedHash, keccak256(uri))
```

This binds the signature to one chain, one registry, one task and both fingerprints. Before sending, the agent compares its own bytes with the contract's view and stops if they differ. The contract reads the agent's key from the chain (`pqcKeyStatus`, which requires proof of possession), never from the caller. It accepts only the task's agent as TaskEscrow records it, mints only to the task's owner, and anchors each (task, content) once.

## Where the sealed bytes live

We measured both options on testnet with a real report and deck from an earlier run.

| File | Plain | Sealed | Gas billed | Fee at 112.5 gwei | Transaction |
|---|---:|---:|---:|---:|---|
| `report.md` | 2,993 B | 2,896 B | 94,914 | 0.0107 QOR | [0xc96e73eb…](https://explore.qore.network/tx/0xc96e73ebcb6ff48f7fcf667aeff6735c6fbcb34e3e8feabf4f12dde6c0e59bed) |
| `presentation.pptx` | 137,758 B | 10,099 B | 276,107 | 0.0311 QOR | [0x97a68928…](https://explore.qore.network/tx/0x97a68928808fd232037483a73d3bb5f96341c39d1ddce22080aebd3345511125) |
| Deploy `DeliverableData` | | | 271,809 | 0.0306 QOR | [0x145d3552…](https://explore.qore.network/tx/0x145d3552f00c57c651804ab24791375b6e8ebbcb3fd7a91676586222cad8e8f3) |

`DeliverableData` is at [`0x9a9d641e03bb98bd3fe78f64820a667b027ba606`](https://explore.qore.network/address/0x9a9d641e03bb98bd3fe78f64820a667b027ba606). Both posts came from the agent's own account, through its own window scoped to TaskEscrow and DeliverableData ([window](https://explore.qore.network/tx/0732A35E816E87EA98E52F595DCD4592288AE695F739C182DA579DD65534844B)). Both files were then fetched back from the chain with the local store disabled, decrypted with the owner's phrase, and matched the originals byte for byte (same SHA-256).

The deck's fee is the chain's minimum charge, not its real use. `eth_estimateGas` returned 424,780 for it; with the ×1.3 margin the limit was 552,214, and the chain billed exactly half of that.

**Decision: both files go on chain.** We expected the deck to be too large, but compressed and sealed it is about 10 KB. That is about 0.03 test QOR, roughly one TaskEscrow settlement. On-chain bytes need nobody to host them. The off-chain store is kept as a cache and as the fallback for anything over 96 KiB sealed, about 1.6M gas or 0.18 QOR. That keeps each transaction under the 128 KiB size Ethereum nodes accept by default. For files that go to the store, the token still anchors their hash, so whoever holds the bytes can prove they are the right ones.

**How DeliverableData works.** `post(bytes)` takes the sealed bytes as calldata only. The contract hashes them with the SHA-256 precompile and records, under that hash, the block that first carried them. Because the key is computed on chain, nobody can register a hash for other bytes. A reader:

1. reads `postedAt(sealedHash)` from the current state;
2. reads that block's transactions;
3. takes the `post` call whose bytes hash to `sealedHash`.

No event index is needed. That matters on this testnet: `eth_getLogs` accepts at most 10,000 blocks per query.

**Durability, honestly.** Calldata lives in block history, not in state. The public RPC currently serves blocks and logs only from height about 8,790,000 (we probed: older blocks return `null`). The bytes therefore stay fetchable for as long as some node keeps that history: an archive node, or the public RPC within its retention. The fully permanent alternative is to store the bytes as contract code (SSTORE2). That costs about 200 gas per byte more: an estimated 2.2M gas for the deck instead of 0.28M. We did not measure it. The testnet itself "can be reset without notice".

**What stays public.** The size of each sealed file, when it was posted, the task id, both hashes and the token's owner. The envelope's recipient hint can be matched against your published key, which adds nothing, since the token is minted to you anyway. `contentHash` is an unsalted hash of the file. Anyone who can guess the exact file can confirm their guess. Our decks and reports are not guessable, but low-entropy deliverables (a yes/no, a number) would need a salted commitment, as blueprint §10 warns.

## Verifying

`pnpm deliverable verify <tokenId>` needs no key. Behind it, `verifyDeliverable(net, registry, tokenId, fetchSealedDeliverable?)` checks:

- **record**: the token exists; its record holds the task id, owner, agent, `contentHash`, `sealedHash` and uri;
- **uri**: the uri is `qorax://<sealedHash>`;
- **escrow**: TaskEscrow agrees on the task's owner and agent;
- **signature**: the agent's ML-DSA-87 signature, taken from the anchor transaction's calldata (found via the ERC-721 mint log), verifies *off chain* against the key the agent has registered on chain. This repeats the contract's `pqcVerify` check without trusting the contract code. If the agent has since rotated its key, the check fails and says so.
- **sealed bytes**: when given or fetchable, they hash to `sealedHash`.

`pnpm deliverable open` runs the same checks, then decrypts and checks the result against `contentHash`. It writes nothing unless every check passes.

As blueprint §10 says, a signature proves who attested to a file. It does not prove the file is true or good. The token proves that the task's agent delivered exactly these bytes, sealed to you, for this task.

## Where your key lives

- **Locally** (`pnpm dev`, `pnpm deliverable open`): your seal key is derived from your phrase on your machine and never leaves it. The console shows the command for each token.
- **In the hosted demo** the owner's phrase is a server-side demo wallet. There, the console's **Verify and open** asks the backend to verify and decrypt (`POST /api/deliverables/<tokenId>/open`, behind the access code). Verifying alone (`GET /api/deliverables/<tokenId>`) is public. The console says plainly that local mode is where the key stays with you.

## Commands

| Command | What |
|---|---|
| `pnpm deliverable key` | Print your seal public key (`OWNER_MLKEM_PUBLIC_KEY=...`, public) |
| `pnpm deliverable publish-key` | Publish it in your AgentRegistry identity (opens a one-transaction window limited to AgentRegistry) |
| `pnpm deliverable verify <tokenId>` | Verify a token from the chain |
| `pnpm deliverable open <tokenId> [--out dir]` | Verify, fetch, decrypt, write `<tokenId>-<name>` (default `.deliverables/opened/`) |
| `pnpm deliverable accept <tokenId>` | Accept the delivery on chain |
| `pnpm deliverable fetch <sealedHash>` | Fetch sealed bytes by hash (chain, then store) and decrypt them |
| `pnpm deliverable deploy-data [--write-env]` | Deploy DeliverableData from the owner account |
| `pnpm agent deliver <file...> [--no-anchor]` | Agent side: seal files to the owner, post them, anchor them (`--no-anchor` only seals and posts) |

## Settings

All three addresses are optional: the testnet deployment is built in.

| Name | Where | What |
|---|---|---|
| `SEALED_DELIVERY` | `.env`, `apps/agent/.env`, hosted | `off` switches sealed delivery off (plain files) |
| `DELIVERABLE_REGISTRY_ADDRESS` | same | DeliverableRegistry (default `0x79Fa108A…feB6`). `off` also switches delivery off |
| `DELIVERABLE_DATA_ADDRESS` | same | DeliverableData (default `0x9a9d641e…a606`). `off`: sealed bytes go only to the store |
| `AGENT_REGISTRY_ADDRESS` | same | Where owners publish their seal key (default `0x2349cDDF…a749`) |
| `OWNER_MLKEM_PUBLIC_KEY` | `apps/agent/.env`, hosted | Fallback seal key (public) when AgentRegistry has none |
| `DELIVERABLE_STORE_DIR` | optional | Content-addressed folder (default `<repo>/.deliverables`; hosted: the function's `/tmp`) |
| `DELIVERABLE_ONCHAIN_MAX_BYTES` | optional, agent | Largest sealed file posted on chain (default and maximum 98,304) |
| `DELIVERABLE_REGISTRY_FROM_BLOCK` | optional, owner | Where to start searching for a token's mint log |

## Status

| Part | State |
|---|---|
| Sealing, opening, hashing, uri, ML-DSA-87 signing (`packages/core/src/deliver.ts`) | Implemented, 14 unit tests (round trip, wrong key, tampered bytes, wrong content hash, chain binding, key formats, signature binding) |
| DeliverableData | **On testnet**: deployed, report and deck posted by the agent through its scoped window, fetched back and decrypted (links above) |
| Anchor, mint to owner, accept, verify, publish key | **On testnet** (run below), and covered under Hardhat with the mock precompiles (10 tests) |
| Agent run, hosted run, control API, console, Qore Connect (`verify_deliverable`, `get_task_result`) | **On by default.** The hosted run was exercised on testnet; Qore Connect verified both tokens over MCP. The local control path runs the same agent code, but was not rerun |
| Anchor gas | **Measured on testnet**: 515,913 gas for the first file of a task and 481,497 for the second, about 0.058 and 0.054 QOR at 112.5 gwei. That is about twice TaskEscrow.charge (~258k): besides the same key lookup, `pqcVerify` and 4,627-byte signature, the anchor stores the record, its uri and the ERC-721 ownership |
| Opening a token in the browser with your own wallet | Not built: opening runs in Node (CLI or hosted backend) |
| Console | Each token links to the DeliverableRegistry token page and to its mint (anchor) transaction on the explorer. The explorer has a page per ERC-721 contract, not per token id |

## Testnet run (2026-12-01 UTC)

One real task, run through the hosted function's code on this machine (`apps/hosted/src/local.ts`). This is the same pipeline the deployed console runs, here with sealed delivery on by default and nothing configured. Each signing step ran under the shared chain lock.

**1. The owner publishes the seal key** (`pnpm deliverable publish-key`):

- window [7000F89D…](https://explore.qore.network/tx/7000F89D20C3DD5AC726830C3C55804D0AB4925A7E0FE13F0CA802D9CC1265D5);
- `setMlkemPublicKey` [0x1c0babb0…](https://explore.qore.network/tx/0x1c0babb0b0340fb47469d81ebb4876396fc1986857c8631e91b54fa5889e4e50), 1,220,267 gas, for the 1,600-byte ML-KEM-1024 + X25519 key.

A first attempt opened a window ([C466DE43…](https://explore.qore.network/tx/C466DE431BDD7796E934ACFDD1723B5263C955D65093BE3068CDAC2D6CDC7425)) whose value cap was too small: the script sized it for 600k gas, and the transaction needs a limit of about 1.59M. The window refused the transaction before broadcast and only the window fee was spent. `publish-key` now asks for 2M gas per transaction.

**2. The task** `0x551e3398cff2156528ce8a50c648fb63339b9b6c12b27a0d64f7b390fbbcf0ef`: 1.5 QOR budget, research.competitors and docs.outline, competitor Notion, live Tavily research, scripted plan.

| Step | Account | Gas | Transaction |
|---|---|---|---|
| Owner window, TaskEscrow only | owner | | [C84F2B2E…](https://explore.qore.network/tx/C84F2B2ECDADF9B700C61EB79EE6B92C54BDA3DCD16A06BB81C7383DE3118533) |
| Deposit 1.5 QOR | owner | | [0x6c56f724…](https://explore.qore.network/tx/0x6c56f724ade9073a09814fc958d7eeb6b8cb4a009d87edee1b90de38686ad5ca) |
| Agent window: TaskEscrow, DeliverableRegistry, DeliverableData only | agent | | [C55DC373…](https://explore.qore.network/tx/C55DC373CC852ED0C07E82CE9F173E27A1E6477378DFE13F5557131E68ED52FA) |
| research.competitors settled, 0.5 QOR (pqcVerify) | agent | 274,933 | [0x490c032d…](https://explore.qore.network/tx/0x490c032d7cf47644e0bbb5f394dc15f8391def24d14e4ddfb83decb99d624be3) |
| docs.outline settled, 0.25 QOR | agent | 257,941 | [0xe612b1fb…](https://explore.qore.network/tx/0xe612b1fb73ce42ac11957b2486fdfbf70a2b07531e578d020add9664cff9c8be) |
| `report.md` sealed bytes posted (2,009 B plain, 2,623 B sealed) | agent | 90,320 | [0x3e44f6db…](https://explore.qore.network/tx/0x3e44f6dbbfe696ce8a52b0f6f5d1a5c5630fcfaf6015b8765275a257ee07ec49) |
| **Token #1** (`report.md`) anchored and minted to the owner | agent | **515,913** | [0xaced5062…](https://explore.qore.network/tx/0xaced506217a9a7c60c1d5bbef6e0fea7d82c149c24007c00830dd8ae2baa5e26) |
| `presentation.pptx` sealed bytes posted (114,211 B plain, 9,713 B sealed) | agent | 266,142 | [0x5d2c4815…](https://explore.qore.network/tx/0x5d2c4815ea7fe7b6e9af6584f28d0c906a468ad265007c7fb142960af37a0ff6) |
| **Token #2** (`presentation.pptx`) anchored and minted to the owner | agent | **481,497** | [0xae9cbb21…](https://explore.qore.network/tx/0xae9cbb21df4b1aadbd3cefa9ce2c95feb6858dc802fb596b4de663ea2c655ce2) |

The seal key was read from the owner's AgentRegistry identity (`keySource: agent-registry`). Both tokens are in [DeliverableRegistry](https://explore.qore.network/token/0x79Fa108AF605bA093Dc5aa0Ad59F11a14206feB6) and held by the owner `0xE60EAAa4…32d4`.

**3. Verified through Qore Connect.** The official MCP SDK client called `verify_deliverable` over Streamable HTTP for tokens 1 and 2. Both returned `ok: true` with record, uri, escrow, signature and sealedBytes all `ok`; the sealed bytes were fetched back from DeliverableData. `get_task_result` found token #1 for the task from the mint log alone, also `ok`.

**4. Opened by the owner** (`pnpm deliverable open 1`, `open 2`): VERIFIED from the chain, then decrypted with the seal key derived from the phrase on this machine.

- `1-report.md` (2,009 B) has sha-256 `0xbd03daec…08beb`;
- `2-presentation.pptx` (114,211 B) has sha-256 `0x87508ff7…11f3d`.

Each equals the token's `contentHash`.

**5. Accepted on chain** (`pnpm deliverable accept 2`):

- window [0CDA86DC…](https://explore.qore.network/tx/0CDA86DC9B8F4C207978D940A38DD0B971813ADC01CDF348A62A73DD2BF2E9CF);
- `accept` [0x9c6dafb5…](https://explore.qore.network/tx/0x9c6dafb5d3d99ffa446cff214975b9e629ed23c9a9c2f64316cfaa90c571ee55), 50,246 gas.

`pnpm deliverable verify 2` now shows it as accepted.

**6. Refunded.** The hosted close route opened an owner window and closed the task: [0x78a278aa…](https://explore.qore.network/tx/0x78a278aa88e081538acfc5a12fef67e9bab2174bea40c606eaf56c7cb45d23dd). The TaskClosed event records a 0.75 QOR refund; 0.75 QOR was spent on the two calls.

**What it cost** (balances read just before and after each step, inside the lock):

| Account | Spent | Breakdown |
|---|---:|---|
| Owner | 1.669 QOR | 0.75 QOR paid to the provider for the two calls (the 1.5 QOR deposit minus the 0.75 QOR refund); five windows at 0.12 QOR, one of them the failed first publish-key; gas for publish-key (0.137), deposit, accept and close; and the x402 anchor batch in [market.md](market.md) (0.153) |
| Agent | 0.332 QOR for the task | window 0.12; gas for two settlements, two posts and two anchors |
