# Qore Market: the x402 agent registry, end to end

An agent should be able to find a paid tool, check who publishes it and what it costs, pay, and call it, without trusting the server that sells it. Qorax does this with the registries on QoreChain (see [registry.md](registry.md)) and pay-per-call over HTTP 402 (see [gateway-security.md](gateway-security.md#3-pay-per-call-x402-http-shapes-qorechain-scheme)):

1. The capability is listed in **CapabilityRegistry**: a manifest the provider signed with ML-DSA-87, version-pinned, with its price and x402 payment terms.
2. The provider is an identity in **AgentRegistry**, with its endpoint and the ML-DSA-87 key the chain holds for it.
3. The gateway sells a capability only under the terms stored on chain, and only while that version is pinned and not revoked.
4. The agent checks the gateway's 402 against the chain before paying. If the gateway asks for a different price or payee, the agent refuses.
5. Each paid call leaves a usage receipt. A salted commitment to it is anchored in **ReceiptRegistry**.

The console's **Explore** tab shows all of this, read from the chain.

This page covers blueprint sections 5.3 (Explore), 9.1 (manifests), 10 (payment lifecycle, x402 adapter) and the "x402 agent registry" in the style of ERC-8004.

## How an agent buys a capability

```mermaid
sequenceDiagram
    participant A as Agent (its own keys)
    participant R as CapabilityRegistry + AgentRegistry
    participant G as Gateway (provider)
    participant C as QoreChain EVM
    participant RR as ReceiptRegistry
    A->>R: latestVersion(id), getVersionByKey
    R-->>A: stored manifest, price, x402TermsHash, provider agentId
    A->>R: verifyManifestOnChain, isPinned, getIdentity
    R-->>A: 9 checks pass, provider endpoint
    A->>G: POST <endpoint>/x402/<id>
    G->>R: getCapabilityVersion, isPinned (cached 30 s)
    G-->>A: 402 with the manifest's own x402 terms + manifestHash, versionKey, registry
    A->>A: terms hash to x402TermsHash? price = priceWei? same manifest?
    A->>C: pay payTo exactly the price (own scoped window)
    A->>G: retry with X-PAYMENT (ML-DSA-87 envelope)
    G->>C: check the payment
    G-->>A: result, signed receipt, salt and commitment
    G->>RR: later: batch signed by the gateway, relayed by the owner
```

One command does the agent's side:

```bash
pnpm agent discover-and-call research.competitors '{"competitors":["Notion"]}'
#   --version 1.0.0     a pinned version instead of the latest
#   --endpoint <url>    call another base URL than the provider's on-chain endpoint
#   --max-qor 0.6       the most this call may cost (also capped at the registry price)
```

It prints each step: what it found, the checks, the provider, the 402, whether the terms match, the payment, the answer and the receipt anchor. The code is `discoverAndCall` in `packages/core/src/x402-registry.ts`. It refuses before paying when:

- the capability is not published, is revoked, or `isPinned` is false;
- `verifyManifestOnChain` fails any check: well-formed, published, not revoked, manifest hash, stored bytes, price, x402 terms, provider identity, provider key;
- the 402's terms don't hash to the `x402TermsHash` the provider published, its amount isn't the registered price, or it names another manifest, version or registry;
- the registry price is above the agent's own limit (`--max-qor`, or `X402_MAX_QOR`, default 1 QOR).

## What the gateway checks before selling

The gateway reads its terms from CapabilityRegistry by default, at the address built into `@qorax/core` (`X402_TERMS=local` switches back to the local price list). For each paid request it sells the version its own code serves (`apps/gateway/src/capabilities.ts`), and only when:

| Check | Answer when it fails |
|---|---|
| that version is published | 503 |
| it isn't revoked | 410 |
| `isPinned(id, version, manifestHash)` is true, so neither the version nor its provider is revoked | 410 |
| the manifest names this gateway as provider | 503 |
| the manifest's x402 amount equals the registered price | 503 |
| the chain can be read | 503 (fails closed) |

A good read is cached for 30 seconds, so a revocation takes effect within that time.

The 402 is built from the manifest's own terms. `payTo` and `maxAmountRequired` are the provider's, not the gateway's `PROVIDER_ADDRESS`. `extra` also carries `capabilityId`, `version`, `versionKey`, `manifestHash` and `capabilityRegistry`, so any client can run the same checks.

The local gateway (`pnpm gateway`) and the hosted function both sell this way. The hosted function answers at `/x402/<id>` and `/api/x402/<id>`. The gateway's AgentRegistry identity has `https://qorax-navy.vercel.app` as its endpoint, and each manifest's resource is `/x402/<id>`. So an agent that discovers a capability on chain finds it at the deployment, once the deployment runs this code (see Limits).

## Receipts for calls paid over x402

An x402 call is paid directly, not through TaskEscrow, so nothing on chain says the gateway served it. The gateway keeps one record per served call:

- the signed usage receipt (ML-DSA-87, TaskEscrow's layout, bound to the dead escrow address `0x…0402`, so it can never be settled again);
- a random 32-byte salt;
- `commitment = receiptCommitment(receipt, salt)`, a sha-256 over a domain tag and the canonical JSON of both. Amounts and ids can't be guessed from it.

The payer gets all three in the answer (`anchor` field). After anchoring, the payer can check the commitment with `ReceiptRegistry.verifyCommitment(receiptId, commitment)`.

**Who pays to anchor.** The gateway's account holds only 0.88 test QOR, so it never sends the transaction. It signs a **batch** instead: one ML-DSA-87 signature over `ReceiptRegistry.batchMessage(signer, root)`, where the root covers every receipt id and commitment, up to 256. The owner relays it with `anchorBatch` and pays the gas. The contract checks the gateway's signature with `pqcVerify` and records the gateway as the signer, whoever relayed it.

| Where | How |
|---|---|
| Local gateway | `pnpm x402:anchor [--gateway <url>] [--dry-run]`: fetches `GET /v1/x402/receipts/batch`, checks the signature off chain against the gateway's key on chain, simulates, then opens a one-transaction owner window limited to ReceiptRegistry and relays |
| Hosted function | `POST /api/x402/anchor` (access code): the same, with the owner key the function already holds |

One batch costs one owner window (about 0.12 QOR) plus about 300k gas for one receipt (0.033 QOR at 112.5 gwei). Each additional receipt adds about 45k gas. So batching is what keeps it cheap.

**Replay protection survives restarts.** The gateway's payment ledger is in memory. Before serving, the gateway also asks ReceiptRegistry whether the payment's receipt id (the payment's tx hash) is anchored, and refuses it if so. On testnet, after a restart, the same payment under a freshly signed envelope was refused with `payment already used: its receipt is anchored in ReceiptRegistry`.

## The Explore screen

`apps/web/src/Market.tsx`, the **Explore** tab of the console. It shows, for each capability in CapabilityRegistry:

- **Verified against chain**: `verifyManifestOnChain` on the stored manifest. The checks are listed under the card.
- **Provider**: the agentId, the qor1 address (linked to the explorer), whether the chain's ML-DSA-87 key for it is still the one its identity recorded, its endpoint, and whether it is this backend's own gateway.
- **Reputation**: `AgentRegistry.getSummary`. Only clients that paid through TaskEscrow can rate (see registry.md).
- **Price and x402 terms**: scheme, network, payee, resource and the terms hash.
- **Permissions and destinations**: the hosts the gateway may contact for it, enforced by the egress guard.
- **Reach it through**: MCP (Qore Connect), x402 (pay per call) and HTTP (granted `/v1/invoke`, settled in TaskEscrow). Interfaces are claimed only for this backend's own gateway. `model.claude` declares x402 terms, but the gateway doesn't sell it per call, and the screen says so.
- **Versions**: each version with pinned, deprecated or revoked status, price, manifest and artifact hashes, publication date and validations (`validationsOf` + `getValidation`).

The data comes from `GET /api/market`, which is public and read-only on both backends. On the control API it's mounted in `apps/control/src/market.ts`, and the hosted function reuses that. The snapshot is built by `marketSnapshot` in `packages/core/src/market.ts` and cached for 60 seconds, since one read is a few dozen RPC calls.

## Qore Connect reads the same registry

The MCP catalog (`apps/mcp/src/catalog.ts`) now reads CapabilityRegistry on chain by default. Only manifests that pass `verifyManifestOnChain` are listed. `inspect_capability` returns `verified_against_chain`, the registry, the manifest hash, the artifact hash and the x402 terms.

When the chain can't be read (an error, or no answer within 15 seconds), the catalog falls back to the gateway's own list and says so in `search_capabilities`'s `note`. `CAPABILITY_CATALOG=gateway` forces the gateway list. Another provider's capability is listed but marked unavailable, because tasks here run through this backend's gateway only. See [mcp.md](mcp.md#catalog-sources).

## Settings

| Name | Where | Default | What |
|---|---|---|---|
| `X402_TERMS` | gateway, hosted | on chain | `local`: sell at the local price list to `PROVIDER_ADDRESS` instead of the registry's terms |
| `CAPABILITY_CATALOG` | control, hosted | on chain | `gateway`: Qore Connect lists the gateway's own capabilities only |
| `CAPABILITY_REGISTRY_ADDRESS`, `AGENT_REGISTRY_ADDRESS`, `RECEIPT_REGISTRY_ADDRESS` | any | built in | Use another deployment |
| `X402_MAX_QOR` | agent | 1 | Most one call may cost |

## Testnet evidence (qorechain-diana, 2026-12-01 UTC)

These ran for real from this branch, each under the shared chain lock. The backend was the hosted function's code (`apps/hosted/src/local.ts`) run on this machine at `127.0.0.1:8799`, because the Vercel deployment was not redeployed. So `--endpoint` pointed the agent at it instead of the on-chain endpoint.

**Discover, verify, pay, call** (`pnpm agent discover-and-call docs.outline '{"findings":[...]}' --endpoint http://127.0.0.1:8799/api --max-qor 0.3`):

```
found    docs.outline@1.0.0 (active), 0.25 QOR, manifest 0x23b12bf1...f7fbf0
verified 9/9 checks against the chain (well-formed, published, not revoked, manifest hash, stored bytes, price, x402 terms, provider identity, provider key); pinned: true
provider agent #2 qor1srjnl4tw8fqe2ly740ghs9agh24k3a50jr9c87, endpoint https://qorax-navy.vercel.app
call     POST http://127.0.0.1:8799/api/x402/docs.outline
402      0.25 QOR to 0xb3d05fEf317577aEB17cde329bc87Bd019417F03 (scheme qorechain-exact, limit 0.3 QOR)
terms    match the published x402TermsHash 0x823a0d5c...8a105b: paying
SERVED   200  X-PAYMENT-RESPONSE {"success":true,"transaction":"0x7350273a…","network":"qorechain-diana","payer":"0x08859398f6A192e38Be5197fD51cceBF81e56219"}
receipt  0x7350273a…9cbb  ML-DSA-87 signature 4627 bytes
anchor   {"registry":"0x99D9dDf6…52c2","commitment":"0xc31c52b5…7cb7","salt":"0x806c0b8b…fbb6","status":"pending"}
```

| Step | Account | Gas | Transaction |
|---|---|---|---|
| Agent's window, extended to the payee | agent | (native fee) | [D1DB462F…](https://explore.qore.network/tx/D1DB462FC7BB7E7A05BE6BFDA3B5AA05E2B2E197912DEA132DD6CBA7ABC50587) |
| Payment, 0.25 QOR to the manifest's `payTo` | agent | 21,000 | [0x7350273a…](https://explore.qore.network/tx/0x7350273a4df58b10653a90ad3d9a01a37817cebea58b651bdf8769ab67339cbb) |
| Owner window, ReceiptRegistry only | owner | (native fee) | [E1EE8029…](https://explore.qore.network/tx/E1EE8029C961F6F997287EAC10B18730A671D737E014E403490F7DFA2C18EA02) |
| `anchorBatch`: 1 receipt, signed by the gateway (`0x80E53f…F68f`), relayed by the owner; `verifyCommitment` true | owner | 297,646 | [0x2793cebe…](https://explore.qore.network/tx/0x2793cebe1d44a93dc9cefec7a589442ed1cbae77f17fbb661f761e91008d9d17) |

**Replay after a restart** (no transaction): the backend was restarted, so its in-memory ledger was empty. The same payment was then sent again under a freshly signed envelope. The answer was `402 payment already used: its receipt is anchored in ReceiptRegistry`.

**Explore and Qore Connect against the chain** (no transaction):

- `GET /api/market` read all three capabilities at block 11,105,636. Each was verified 9/9 and pinned. The gateway shows reputation 95/100 from one paying client, and no validations yet.
- Over Streamable HTTP with the official MCP SDK client, `search_capabilities` answered with `source: "on-chain"`. `inspect_capability research.competitors` returned `verified_against_chain: true`, the registry and manifest hash `0x61811c24…917102`.

**Cost of this part:**

- agent: 0.372 QOR, of which 0.25 QOR went to the provider account, 0.12 QOR was the window and 0.0024 QOR gas;
- owner: 0.153 QOR for the anchor batch, of which 0.12 QOR was the window;
- gateway: nothing.

## Tests

| Suite | What it covers |
|---|---|
| `apps/gateway/src/x402-registry.test.ts` (9) | 402 from the on-chain manifest with registry `extra`; refusals of revoked (410), unpinned (410), unpublished (503) and foreign-provider (503) versions, and of an unreachable chain (503); the terms cache; the salted commitment and a signed batch that verifies under the gateway's key; an anchored payment refused; discover-and-call end to end; refusal to pay terms that don't hash to the published ones; the payer limit |
| `packages/core/src/market.test.ts` (3) | Snapshot: versions with status and pinning, price, terms, verification, reputation, validations, interfaces (claimed only for this gateway); the delivery address defaults and off switches |
| `apps/hosted/src/x402.test.ts` (2) | `/api/x402/<id>` is public and forwards X-PAYMENT and X-PAYMENT-RESPONSE; `/api/x402/anchor` needs the access code; `/api/market` caches and reports a chain failure as 502 |
| `apps/mcp/src/connect.test.ts` (catalog) | On-chain catalog by default with built-in addresses and `verify: true`; fallback with a note on error and on timeout; `CAPABILITY_CATALOG=gateway`; foreign providers listed but unavailable; search and inspect report the on-chain source |

## Limits

- **The hosted deployment was not redeployed.** Until it is, `POST https://qorax-navy.vercel.app/x402/<id>` answers 405 (checked on 2026-12-01). So `discover-and-call` without `--endpoint` stops with `NOT PAID: … answered 405 without a qorechain-exact 402`, and no money moves. `pnpm build:vercel` includes the `/x402/*` route.
- **x402 is our own scheme.** `qorechain-exact` is not the standard x402 `exact` scheme, and QoreChain has no facilitator (see gateway-security.md).
- **Receipts wait in memory until anchored.** A restart, or a new hosted instance, loses receipts not yet anchored. Their payers still hold the receipt, salt and commitment, but nothing reaches the chain. Anchor often, or add a store.
- **Payments made since the last anchor** are protected across a restart only by the age limit (`X402_MAX_PAYMENT_AGE`, 15 minutes), as before.
- **x402 calls still can't be rated.** AgentRegistry's reputation takes a settled TaskEscrow receipt as proof of payment. An anchored x402 commitment names no payer.
- **No validations exist on chain yet.** The column is wired (`validationsOf`, `getValidation`), and nobody has requested one.
- **Titles and descriptions are not on chain.** The registry stores neither, so Explore and the MCP catalog take them from the local gateway's list when the ids match.
