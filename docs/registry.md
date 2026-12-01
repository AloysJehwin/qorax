# On-chain registries: identities, capabilities, grants, receipts, deliverables

Qorax keeps five registries on QoreChain's EVM lane. Together they form an **x402 agent registry** in the style of ERC-8004: an agent finds a capability on chain, reads its signed manifest and its price, gets an HTTP 402 from the gateway, pays on QoreChain and calls it. Every authorship claim in them is an ML-DSA-87 signature that the contract checks itself with QoreChain's `pqcVerify` precompile, against the key the chain's own PQC module holds for the signer.

A registry entry proves **who published what, and that it hasn't changed**. It does not prove that a tool is good or safe.

## The contracts

All five are live on `qorechain-diana` (EVM chain id 9800). They were deployed from the owner account on 2026-12-01, built with solc 0.8.28 and the optimizer at 200 runs. They read tasks from the existing TaskEscrow at [`0x1ef2ab13…69c0`](https://explore.qore.network/address/0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0).

| Contract | Address | What it does |
|---|---|---|
| AgentRegistry | [`0x2349cDDF203c7b63733Cd2f2D9AEfDab02aAa749`](https://explore.qore.network/address/0x2349cDDF203c7b63733Cd2f2D9AEfDab02aAa749) | Identities, ratings from clients that paid, validations |
| CapabilityRegistry | [`0xFE8C6E27c8152AD6a7a5896c4cd1C507A97063B1`](https://explore.qore.network/address/0xFE8C6E27c8152AD6a7a5896c4cd1C507A97063B1) | Provider-signed manifests with x402 terms, one immutable entry per version |
| PolicyManager | [`0x67C8f01EbB6851aa4282ba5B06c5880D9A668dE8`](https://explore.qore.network/address/0x67C8f01EbB6851aa4282ba5B06c5880D9A668dE8) | Task grants and delegation to child agents, with revocation |
| ReceiptRegistry | [`0x99D9dDf60185053e7Bdfc7Ddaf04F1cA94A152c2`](https://explore.qore.network/address/0x99D9dDf60185053e7Bdfc7Ddaf04F1cA94A152c2) | Usage-receipt commitments for calls paid outside TaskEscrow |
| DeliverableRegistry | [`0x79Fa108AF605bA093Dc5aa0Ad59F11a14206feB6`](https://explore.qore.network/address/0x79Fa108AF605bA093Dc5aa0Ad59F11a14206feB6) | One ERC-721 token per delivered file, minted to the task owner |

Deployment record: `contracts/deployments/testnet.registry.json`. The addresses are also built into `packages/core/src/registry.ts` (`REGISTRY_DEPLOYMENTS`), so code needs no settings; the `*_REGISTRY_ADDRESS` and `POLICY_MANAGER_ADDRESS` variables override them.

**A first deployment was replaced.** The first AgentRegistry ([`0xA4648A33…4BE2`](https://explore.qore.network/address/0xA4648A33918f3950C3F37bAE00f3d10b1b0A4BE2)) accepted any `qorAddress` string. So an account could register its own key under someone else's qor1 address, block that account from registering, and answer `agentIdOfQor` lookups in its place. The current AgentRegistry derives the qor1 address from the 0x address on chain and refuses any other (`QorAddressMismatch`). CapabilityRegistry ([`0xD2BbeD68…5e43`](https://explore.qore.network/address/0xD2BbeD6879A859B44213D61B000857ab790d5e43)) and PolicyManager ([`0x35ab6D08…9e22`](https://explore.qore.network/address/0x35ab6D08F55d85008b3d3C292Bf7b7B0b48d9e22)) depend on AgentRegistry, so they were redeployed too. ReceiptRegistry and DeliverableRegistry depend only on TaskEscrow and were kept. Ignore the old addresses; their transactions are listed under `superseded` in the deployment record.

### How a signature is checked

Every check works the way TaskEscrow already checks gateway receipts:

1. The contract asks `pqcKeyStatus` (precompile `0x…0a02`) for the signer's ML-DSA-87 key. The key must be registered **and** proven by possession. It never comes from the caller.
2. It rebuilds the exact message itself. Each message starts with its own domain tag and includes the chain id and the contract's address, so a signature made for one purpose, contract or chain is useless anywhere else.
3. `pqcVerify` (precompile `0x…0a01`) checks the signature. If the precompile is missing, the call reverts: everything fails closed.

| Domain tag | Signed by | Covers |
|---|---|---|
| `qorax:agent-identity:v1` | The address being registered | Owner, address, a per-address nonce, qor1 address, ML-KEM key, endpoint, metadata hash |
| `qorax:capability:publish:v1` | The provider | Provider agentId, capability id, version, manifest hash, price, x402 terms hash |
| `qorax:receipt-batch:v1` | The receipt signer | Signer and the batch root (every receipt id and commitment) |
| `qorax:deliverable:v1` | The task's agent | Task, content hash, sealed-copy hash, URI |
| `qorax:manifest:v1` (off chain) | The provider | The full canonical manifest JSON |

The TypeScript builders for all of them are in `packages/core/src/registry-messages.ts`. The Hardhat tests check them byte for byte against the contracts' own view functions.

### AgentRegistry

**Identity.** An identity has an `agentId`, an `owner` (whoever registered it), a qor1 and a 0x address for the same account, `mldsaKeyRef`, an optional ML-KEM-1024 public key, an endpoint URL and a metadata hash.

- The qor1 address must be the bech32 spelling (prefix `qor`) of the 0x address. The contract computes it itself (`qorAddressOf`, in `registry/QorAddress.sol`) and refuses anything else, so nobody can claim another account's qor1 address. The TypeScript twin is `qorAddressOf` in `registry-messages.ts`; tests check it against `evmToQor` in `@qorechain/sdk` and against real testnet accounts.

- `mldsaKeyRef` is keccak-256 of the ML-DSA-87 key that `pqcKeyStatus` returned when the entry was written. If the account later rotates its key, the reference no longer matches until someone calls `refreshKeyRef`. CapabilityRegistry refuses publishes signed with a key that doesn't match it (`ProviderKeyRotated`).
- You can register your own address with no extra signature: your transaction went through your own hybrid-opened EVM window.
- Registering someone else's address needs that address's ML-DSA-87 consent over `registrationMessage`. The message includes a per-address nonce, so a consent can't be replayed, not even after the identity is revoked.
- The owner or the address itself can update the endpoint, the ML-KEM key (`setMlkemPublicKey`) and the metadata hash, or revoke the identity.

**Reputation: only clients that paid.** `giveFeedback` takes a score from 0 to 100 and a payment proof. The proof is a usage receipt that TaskEscrow has already settled, with all of its fields and the gateway's ML-DSA-87 signature.

The contract checks four things:

- the caller owns that task in TaskEscrow;
- `receiptSettled` is true for the receipt;
- the gateway's signature over `TaskEscrow.receiptMessage(...)` verifies again with `pqcVerify`, which ties the receipt to that task and that provider;
- the agent being rated is the task's agent, its gateway or the provider the receipt paid.

Each receipt can back one rating. The gateway's signature only lives in the `charge` transaction's calldata, so `paymentProofFromChargeTx(txHash)` rebuilds the proof from there.

We chose the TaskEscrow receipt as the payment proof because it's already on chain and already PQ-signed. Calls paid through x402 can't be rated yet (see Limits).

**Validation.** The identity's owner (or its address) calls `requestValidation` to ask a named validator to check one capability version, identified by its manifest hash. Only that validator can answer, with a score from 0 to 100, a URI, a hash and a tag. It can answer again to update. `validationsOf(manifestHash)` lists every request for a version.

### CapabilityRegistry

To publish a version, you send the canonical manifest JSON, the price in wei, the x402 terms hash and the provider's ML-DSA-87 signature over `publishMessage(...)`. The contract then:

- hashes the manifest itself (sha-256) and stores the bytes, so anyone can read the full manifest from the chain and the stored hash can't disagree with them;
- checks the provider's signature against the provider's on-chain key, which must match the identity's `mldsaKeyRef`;
- accepts the call only from the provider's address or its identity owner. Either way the provider's own signature is required, which lets the owner pay the gas for a provider with little QOR.

The other rules:

- **Version pinning.** `(capabilityId, version)` is written once and never changes. A manifest hash can be published only once.
- **Ownership.** The first provider to publish a capability id owns it; later versions must come from the same provider identity.
- **Deprecate, revoke, latest.** `deprecateVersion` keeps a version usable but flags it. `revokeVersion` makes it unusable for good. `setLatest` moves the latest pointer to another active version. Revoking the latest version clears the pointer.
- **Revoked provider.** If the provider's identity is revoked, all its versions become unusable.
- **Checks for gateways.** `isPinned(id, version, manifestHash)` is true only for a published, non-revoked version with exactly that manifest, from a live provider. `isUsable(versionKey)` is the same without the hash.
- **Discovery.** `capabilityCount`, `capabilityAt`, `getCapability`, `versionKeysOf`, `getVersion`, `getVersionByKey` and `latestVersion` list everything without logs. Events (`CapabilityPublished`, `VersionDeprecated`, `VersionRevoked`, `LatestVersionSet`) give the history.

`versionKey = keccak256(abi.encode(capabilityId, version))` is the id PolicyManager grants use too.

### PolicyManager

The owner of a TaskEscrow task records a **root grant** for the task's agent. A grant lists the capability versions (as a strictly ascending list of version keys), the budget, the per-call cap, the call limit, the expiry and a nonce.

Rules for a root grant:

- It may not promise more than the escrow holds: its budget, per-call cap and expiry must be within the task's.
- Every listed version must be usable in CapabilityRegistry when the grant is recorded.
- The grant hash binds the chain id, the contract, the task, the owner, the agent, the parent, every term and the nonce. Each issuer can use a nonce only once.

Rules for delegation:

- The grantee can `delegate` a child grant to another agent.
- The child never gets more than the parent. All children together stay within the parent's budget. The per-call cap, call limit and expiry can't exceed the parent's.
- The child's capability list must be a subset of the parent's, checked by one merge pass over the two sorted lists.
- Grants can be nested at most 8 levels deep.

Revocation and checks:

- `revoke` (by the root owner or the grant's issuer) also stops every grant delegated from it. `isActive` walks up the parent chain, so a revoked ancestor deactivates its descendants immediately.
- `isActive(grantHash)` is false once the grant has expired, been revoked, has a revoked ancestor, or its TaskEscrow task has closed.
- `authorizes(grantHash, agent, versionKey, amount)` is what a gateway asks before serving one call.

### ReceiptRegistry

This registry is for calls that don't settle through TaskEscrow, such as x402 pay-per-call. Only a commitment goes on chain: `receiptCommitment(receipt, salt)` in core is a sha-256 over a domain tag and the canonical JSON of the receipt plus a random 32-byte salt, so amounts and ids can't be guessed from it.

- `anchor(receiptId, commitment)` records the caller as the signer.
- `anchorBatch(signer, ids, commitments, signature)` takes one ML-DSA-87 signature by `signer` over the whole batch, checked with `pqcVerify`. Anyone can relay it. It's all or nothing, with at most 256 receipts.
- A receipt id can be anchored once. An id that TaskEscrow already settled is refused, so one receipt can't back two settlements.
- `verifyCommitment(id, commitment)` is false for a tampered receipt.

### DeliverableRegistry

This is ERC-721 "Qorax Deliverable" (QDLV), with one token per delivered artifact.

- `anchor(taskId, contentHash, sealedHash, uri, agentSignature)` works only from the task's agent as TaskEscrow records it, and only with that agent's ML-DSA-87 signature over `deliverableMessage(...)`.
- The token goes to the task owner. The same content can't be anchored twice for a task.
- `accept(tokenId)` lets the task owner sign off, once.
- `deliverables(tokenId)` returns the record, and `tokenURI` is the stored URI.

## Using it

### Commands

| Command | Signs txs | What it does |
|---|---|---|
| `pnpm deploy:registry [--keep receiptRegistry,deliverableRegistry]` | yes (owner) | Builds with the optimizer, opens an unscoped owner window (5 txs, 5 QOR cap), deploys the five contracts (`--keep` reuses named ones from the previous record), writes `contracts/deployments/<network>.registry.json`. It never edits env files. |
| `pnpm registry:publish [--artifacts-root <dir>]` | yes (owner) | Registers owner, gateway and agent identities (gateway and agent consent with their own ML-DSA-87 keys), builds and signs the gateway's manifests, publishes them, then verifies each one from the chain. Idempotent. `--artifacts-root` hashes the gateway files of another checkout. |
| `pnpm registry list` | no | Every capability and version: status, price, x402 resource and payee, manifest hash. |
| `pnpm registry verify [id] [version]` | no | Reads the stored manifest from the chain and checks it against the chain (see below). |
| `pnpm registry identity <0x / qor1 / agentId>` | no | An identity and its rating summary. |
| `pnpm registry scan` | no | CapabilityRegistry events since deployment, read in 10,000-block windows. |
| `pnpm registry refusals [--send]` | with `--send` | Shows the live contracts refusing a tampered manifest, a replayed publish and a squatted qor1 address. `--send` mines the first two. |
| `pnpm registry feedback <chargeTx> <agentId> <score> [--send]` | with `--send` | Rates an agent as the client that paid, with a settled TaskEscrow receipt as the proof. |
| `pnpm registry:abi` | no | Regenerates `packages/core/src/registry-abi.ts` from the Hardhat artifacts. A core test fails if it drifts. |

Every command that signs opens its own scoped window first. On the shared testnet, run it under the chain lock.

### How the gateway's manifests are built

`scripts/lib/gateway-manifests.ts` builds the three manifests from `apps/gateway/src/capabilities.ts`:

- `providerId`: the gateway's qor1 address.
- `artifactHash`: a sha-256 over the sha-256 of each gateway source file that serves the capability. For `research.competitors` that's `provider.ts` and `research.ts`; for `docs.outline`, `provider.ts`; for `model.claude`, `model.ts`.
- `inputSchemaHash`: the sha-256 of the input's canonical JSON schema.
- `runtimeProfile`: `qorax-gateway/credential-isolated`.
- `x402`: pays `PROVIDER_ADDRESS` exactly the price, at `/x402/<id>`.

The gateway signs each manifest under `qorax:manifest:v1`. The signed copies are in `contracts/deployments/manifests/`.

The published 1.0.0 artifact hashes were taken from the gateway files on the integration branch `qoreos-full` at `e469796`, after the credential vault, egress guard and x402 changes, so they describe the merged gateway. Capabilities without a recipe in `gateway-manifests.ts` are skipped with a warning.

If the gateway code changes again, the artifact hash changes too. Version 1.0.0 then no longer describes the code, and `registry:publish` says so instead of overwriting it. Bump the version in `capabilities.ts` and publish again.

### Discovering and paying for a capability (TypeScript)

```ts
import { qoreNetwork, registryClient, signManifest, verifyManifest } from "@qorax/core";

const reg = registryClient(qoreNetwork());               // testnet addresses built in
const v = await reg.latestVersion("research.competitors"); // the full manifest, read from the chain
const check = await reg.verifyManifestOnChain(v!.manifest!); // hash, price, x402 terms, provider, key
if (!check.ok) throw new Error("manifest does not match the chain");
const provider = await reg.getIdentity(v!.providerAgentId); // endpoint, ML-DSA-87 key ref, ML-KEM key
// POST `${provider.endpoint}${v.manifest.x402.resource}` -> 402 with PaymentRequirements
// pay v.manifest.x402.maxAmountRequired wei to v.manifest.x402.payTo, retry with X-PAYMENT
```

For a catalog, `reg.listManifests()` returns the manifest of each capability's latest usable version, read from the chain. `{ all: true }` returns every non-revoked version, and `{ verify: true }` drops any manifest that fails `verifyManifestOnChain`.

`verifyManifestOnChain(manifest, { signature })` checks that the manifest:

- is well formed and published under its id and version;
- isn't revoked;
- has the same hash as the stored bytes, and the stored bytes hash to the stored hash;
- has the stored price and the stored x402 terms hash;
- names a live provider identity that holds the manifest's `providerId`.

It also checks that the provider's on-chain ML-DSA-87 key is still the one its identity was registered with. When you pass a signature, it checks that signature under that key too.

## How it maps to ERC-8004 and x402

| ERC-8004 | Qorax |
|---|---|
| Identity Registry: `agentId`, owner, registration file (`tokenURI`) | `AgentRegistry` identity: `agentId`, `owner`, `endpoint` + `metadataHash`. Added: the qor1 and 0x addresses, `mldsaKeyRef` bound to the chain's PQC key, an optional ML-KEM-1024 key, and ML-DSA-87 consent to be registered. Not an ERC-721: identities can't be transferred. |
| Reputation Registry: `giveFeedback(agentId, score, tags, uri, hash)`, client-authorized | `giveFeedback(agentId, score, tag, uri, contentHash, proof)`. Instead of a feedback authorization from the agent, the client proves it paid: a TaskEscrow receipt it owns, settled and re-verified with `pqcVerify`. One rating per receipt; `revokeFeedback`; `getSummary` |
| Validation Registry: `validationRequest(validator, agentId, uri, hash)`, `validationResponse(hash, 0-100, …)` | `requestValidation(agentId, validator, manifestHash, uri, requestHash)` and `respondValidation(requestHash, 0-100, uri, hash, tag)`, tied to one capability version through its manifest hash |
| Agent card: endpoints, skills | CapabilityRegistry: each skill is a versioned, provider-signed manifest stored on chain, with its price and x402 terms |

| x402 `PaymentRequirements` field | Comes from |
|---|---|
| `scheme` | `manifest.x402.scheme` = `qorechain-exact` (our own scheme name; QoreChain has no native x402) |
| `network` | `manifest.x402.network` = `qorechain-diana` |
| `maxAmountRequired` | `manifest.x402.maxAmountRequired` (wei) = the price on chain (`priceWei`) |
| `resource` | `manifest.x402.resource` = `/x402/<capabilityId>` |
| `payTo` | `manifest.x402.payTo` |
| `asset` | `manifest.x402.asset` = `native` (QOR on the EVM lane) |
| `description`, `mimeType`, `maxTimeoutSeconds` | Set by the gateway, not part of the signed terms |
| `extra` (suggested) | `{ capabilityId, version, versionKey, manifestHash, capabilityRegistry }`, so the payer can run `verifyManifestOnChain` before paying |

`x402TermsHash` on chain is the sha-256 of the canonical JSON of `manifest.x402`. A 402 response whose terms don't hash to it wasn't published by the provider.

## Testnet evidence (qorechain-diana, 2026-12-01)

All of these ran for real from this repository, against the current deployment. This round cost 1.91 QOR (1.43 QOR of EVM gas and 0.48 QOR of window fees). With the replaced first deployment, the total was 4.07 QOR.

**Deployment** (owner window [`14BEB2AF…`](https://explore.qore.network/tx/14BEB2AF607857B5C64D8A9ADFD414B19096522785752AC39DA2A0C7C1B1D3C2)):

| Contract | Gas | Tx |
|---|---|---|
| AgentRegistry | 3,043,583 | [0xd201daf4…](https://explore.qore.network/tx/0xd201daf476e2b72e0ab207a8d1fae6a7b7c857234af965f47781c1be56dc7879) |
| CapabilityRegistry | 2,106,803 | [0x4b9e325f…](https://explore.qore.network/tx/0x4b9e325ff9607d18aede9bd7366d28e508b0bf6c8a2fcb3ee792f446a8af8c23) |
| PolicyManager | 1,679,822 | [0xfb91f499…](https://explore.qore.network/tx/0xfb91f49902145935c9fc196702a12fb4c13d991708202423af910443438635cd) |
| ReceiptRegistry (kept from the first round) | 832,839 | [0xbf3f8b38…](https://explore.qore.network/tx/0xbf3f8b3804b0f50102bd68e9a765572d947a256189cad3c43f2c0ea8fb012740) |
| DeliverableRegistry (kept from the first round) | 1,676,559 | [0xcd8398b3…](https://explore.qore.network/tx/0xcd8398b3020fc5b98dbc2912c424cfd3b98bcd1619a07a8171d84d79a331053f) |

**Identities**, all owned by the owner. The gateway's and the agent's ML-DSA-87 consent was verified on chain with `pqcVerify`, and each qor1 address was derived on chain (owner window [`F81DB655…`](https://explore.qore.network/tx/F81DB655FE48EE15EF0DAE0DBDE22485BCE1828922659C7F8302D5A02E682BB3), scoped to AgentRegistry and CapabilityRegistry):

| agentId | Account | Gas | Tx |
|---|---|---|---|
| 1 | owner `qor1uc824fpypvht8gafxf0gz000zte7vvk5puphaw` | 348,485 | [0x665f6082…](https://explore.qore.network/tx/0x665f6082975b9a845faecc9abb024691a1c75ab1ec93c2418f93968f07df3048) |
| 2 | gateway (provider) `qor1srjnl4tw8fqe2ly740ghs9agh24k3a50jr9c87` | 520,815 | [0xca69131e…](https://explore.qore.network/tx/0xca69131e5323665a6013c3edb8316672aeaad3ed29fbb68b33b7e26242d2efdd) |
| 3 | agent `qor1pzze8x8k5xfw8zl9r9la28xwh7q72cse9l2tpg` | 500,579 | [0xf0e315cc…](https://explore.qore.network/tx/0xf0e315cc75e7c58184c5a73af10e16cbb620b2102b4435dec73eadb175de916d) |

**Capabilities**, published by the owner for the gateway, with the gateway's ML-DSA-87 signature verified on chain. Their artifact hashes pin the merged gateway code (`qoreos-full` at `e469796`):

| Version | Price | Manifest hash | Gas | Tx |
|---|---|---|---|---|
| research.competitors@1.0.0 | 0.5 QOR | `0x61811c24…917102` | 1,178,920 | [0x07b19daf…](https://explore.qore.network/tx/0x07b19daffa7903bea196ddada2941c5da8276390994eeb2303dfedaed01bf2c4) |
| docs.outline@1.0.0 | 0.25 QOR | `0x23b12bf1…f7fbf0` | 1,161,676 | [0xda347e42…](https://explore.qore.network/tx/0xda347e4299b8ecc24b523c0131246cbfa1fa5f7ff612a5783b44fd563619c6aa) |
| model.claude@1.0.0 | 0.1 QOR | `0x4e9335a1…eac11f` | 1,161,508 | [0x2cdb2a0b…](https://explore.qore.network/tx/0x2cdb2a0b7d7ca2577fef7000c248132265d30755f6e67ce9b26396c874df5e3a) |

**Verified from a fresh read.** `pnpm registry verify research.competitors 1.0.0` read the stored manifest at block 11,104,255 and passed all 10 checks, including the gateway's off-chain manifest signature under its on-chain key.

**Refusals by the live contracts** (owner window [`AB85104C…`](https://explore.qore.network/tx/AB85104C40E04A69063E048710D21E464148D9B033572C151DCB9D6E1C17518C)):

- **Tampered manifest.** The gateway signed version 1.0.1; the payTo in the bytes was then swapped to `0x…dEaD`. Simulated: `BadPqcSignature(0x80E53fd5…)`. Mined as a failing transaction: [0xbfa72c0e…](https://explore.qore.network/tx/0xbfa72c0e340e2b8a86ce547200c1f143b5a2a8ae9f5ba974bf15a487f81244d5) (status 0; billed the 450,000 minimum). Version 1.0.1 is still absent.
- **Replayed publish.** The exact calldata of the research.competitors@1.0.0 publish. Simulated: `VersionAlreadyPublished()`. Mined: [0x55dbade8…](https://explore.qore.network/tx/0x55dbade82fd365975294ffc35aa696de108fde6d4c03cb8a6e61139b24038534) (status 0).
- **Squatted qor1 address.** `0x…bEEF` registering under the owner's qor1 address. Simulated only: `QorAddressMismatch(qor1qqqqqqqqqqqqqqqqqqqqqqqqqqqqp0h04rujqx)`, which names the only qor1 address that account may use.

The mined transactions show only "reverted". The error names come from `eth_call` against the same contract and state just before.

**A rating from a client that paid.** The owner rated the gateway (agentId 2) 95. The proof was the settled receipt from the earlier TaskEscrow charge [0x9c461617…](https://explore.qore.network/tx/0x9c461617fcbda5de4cad23f1d7c08823b15e6b9bffb5ccbfdc55b1935a95d5b6), with the gateway signature re-verified on chain: [0x114a848f…](https://explore.qore.network/tx/0x114a848fd9985ae9db555242857bfc6e65b4359727c053f47dc3d84559eb42b9) (419,749 gas; window [`2B0BDCCD…`](https://explore.qore.network/tx/2B0BDCCD7F13E6102F0A41D1848D388CA4AA0AA0A8F6E3CA156382DA282D3124)). The same proof with the amount inflated is refused with `BadPqcSignature`.

**Since exercised on testnet:**

- ReceiptRegistry: an `anchorBatch` of x402 receipts, signed by the gateway and relayed by the owner ([market.md](market.md#testnet-evidence-qorechain-diana-2026-12-01-utc)).
- DeliverableRegistry: tokens #1 and #2, anchored, verified, opened and accepted ([deliverables.md](deliverables.md#testnet-run-2026-12-01-utc)).
- The end-to-end x402 flow: `pnpm agent discover-and-call` (`discoverAndCall` in `packages/core/src/x402-registry.ts`) does the discovery above, then checks the 402 against the chain, pays and calls.

**Not exercised on testnet yet:** PolicyManager grants. They are covered by the Hardhat tests against the mock precompiles.

## Threat model rows (blueprint section 14)

| Threat | What happens |
|---|---|
| Replay of a signed task or receipt | Every signed message is domain-tagged and bound to the chain id and the contract. Consents carry a per-address nonce, grants a per-issuer nonce. A version and a manifest are published once (`VersionAlreadyPublished`, `ManifestAlreadyPublished`, shown on testnet). A receipt id is anchored once and never after TaskEscrow settled it (`ReceiptAlreadyAnchored`, `ReceiptSettledInEscrow`). One rating per paid receipt (`FeedbackAlreadyGiven`). |
| Tampered receipt | A changed amount fails the gateway's signature (`BadPqcSignature`, shown on testnet for feedback). A changed anchored receipt no longer matches its commitment (`verifyCommitment` is false). |
| Malicious tool update | Versions are immutable and the manifest carries the artifact hash of the serving code. `isPinned` is false for any other manifest. A tampered manifest is refused (shown on testnet). `revokeVersion`, or revoking the provider's identity, makes the version unusable, and PolicyManager refuses new grants that name it (`CapabilityNotUsable`). |
| Agent delegates broader permissions | `delegate` refuses more budget (counting every child), a higher per-call cap, more calls, a later expiry or a capability outside the parent's set. |
| Expired or revoked authorization | `isActive` is false after expiry, after revoking the grant or any ancestor, and once the task's escrow is closed. |

## Limits

- **x402 on QoreChain is our own scheme.** `qorechain-exact` is a name we defined; QoreChain has no native x402 and no facilitator. The registry only stores the terms. The HTTP 402 flow and the payment check live in the gateway.
- **Ratings need a TaskEscrow receipt.** Calls paid directly over x402 can't be rated yet. ReceiptRegistry anchors don't name a payer, so they can't serve as a payment proof.
- **PolicyManager is a commitment layer.** TaskEscrow doesn't consult it, so money is still bounded by TaskEscrow alone. A gateway must call `isActive` or `authorizes` itself. Budget handed to a child stays reserved even if the child is revoked.
- **The ML-KEM key isn't validated.** It's stored as given, up to 4,096 bytes.
- **Capability ids are first come, first served.** Any registered provider can claim an unused capability id, like a name registry. Readers should check the provider identity, not just the id.
- **The first anchor of a receipt id wins.** Anyone can anchor any receipt id under their own signer. A signer should use random 32-byte ids and anchor them before disclosing them, and readers must check `signer`.
- **Validators are any address.** The registry records who validated what; deciding whom to trust is up to the reader.
- **The artifact hash covers source files only.** It covers the gateway files that serve each capability (`provider.ts`, `research.ts`, `model.ts` as of `qoreos-full` `e469796`), not the egress guard, the vault, the runtime or the dependencies. Any later change to those files means version 1.0.0 is out of date (see "How the gateway's manifests are built").
- **Logs are pruned.** The public node keeps logs only for recent heights (the lowest is about 8,790,799) and serves at most 10,000 blocks per query. Discovery therefore uses the contract views. Event scans are history only, and the deploy block is recorded so scans start there.
- **Gas.** Checking one ML-DSA-87 signature (the 4,627-byte signature as calldata plus `pqcVerify`) added about 170k gas to an identity registration: 521k with consent against 348k without (deriving the qor1 address on chain adds about 30k to both). Publishing a version (signature check and about 700 bytes of manifest stored) costs about 1.17M gas, roughly 0.13 QOR at 112.5 gwei. The chain bills at least half the gas limit, so the client estimates first and sends the estimate ×1.3.
- **Testnet only.** The testnet can be reset without notice. The deployed bytecode was built with the optimizer; the tests run the same sources without it.
