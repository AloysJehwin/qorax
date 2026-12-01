# Gateway security: vault, egress and pay-per-call

The gateway is the only part of Qorax that talks to paid providers. This page covers the three controls around that:

- the **credential vault**: provider keys are stored sealed and are released one call at a time;
- the **egress guard**: the gateway can reach only the hosts each capability names;
- **pay-per-call** over HTTP 402, with a QoreChain payment scheme of our own.

It ends with the test evidence, including a real testnet run.

Blueprint references: 8.1 (credential flow), 8.2 (sandbox controls, gateway side), 10 (payment rules, x402 adapter) and 14 (threat model).

## 1. Credential vault (`packages/vault`)

### What is stored

Each provider key is one vault entry:

| Field | Meaning |
|---|---|
| `name` | e.g. `tavily` |
| `version` | starts at 1; a rotation seals version + 1 |
| `capabilityIds` | which capabilities may use it, e.g. `research.competitors` |
| `destinations` | hostnames it may be sent to, e.g. `api.tavily.com` (exact match, https only) |
| `expiresAt` | after this, it is refused |
| `sealed` | the secret, encrypted with **QoreSeal** (`@qorechain/qoreseal` 0.1.0): ML-KEM-1024 + X25519 hybrid, AES-256-GCM |

The scope fields are the ciphertext's authenticated data. If someone edits a scope in the file, for example to add `evil.example` to `destinations` or to push back the expiry, that entry no longer opens and the gateway refuses to start.

The sealed file (`apps/gateway/.vault/sealed.json`, git-ignored) holds only ciphertext and scopes. It opens with `VAULT_KEY`, a 32-byte QoreSeal seed. QoreSeal derives both key pairs from that seed.

### How a key is used

The only way to use a secret is:

```ts
vault.withCredential(capabilityId, destinationUrl, (secret) => brokerCall(secret))
```

The vault:

1. checks that the URL is https;
2. checks that exactly one unexpired, current-version entry covers this capability **and** this host;
3. records an audit event (name, version, capability, host; **never the value**);
4. passes the secret to that one callback.

Anything else is refused with a `VaultDeniedError` and a `denied` audit event: another capability, another host, http, an expired or retired version, or two entries with overlapping scopes.

The gateway calls `withCredential` for:

- the Tavily search (`provider.ts`, `research.ts`);
- each Claude turn (`model.ts`);
- the local sample provider (`docs.outline`).

Each release appears in the gateway's audit stream as a `credential` event, for example `vault released "tavily" v1 to research.competitors for api.tavily.com`.

### Redaction

The vault's secrets feed the existing redactor through `vault.scrub(text)`. The redactor never receives the values: it hands each string to the vault, which replaces any secret it holds with `[REDACTED]`. Keys replaced by a rotation in the running process are still scrubbed.

### Rotation

Sealing a name that already exists seals the next version:

- the old ciphertext is deleted from the file;
- its version is recorded under `retired`.

A retired version is refused even if an old copy of its entry is put back in the file. Inside a running process, `vault.rotate(name, secret)` does the same.

### CLI

`pnpm vault` runs from the repo root. Secrets are read from stdin, never from the command line, and are never printed.

```bash
pnpm vault init                 # VAULT_KEY + VAULT_SEALED into apps/gateway/.env, empty vault
pnpm vault migrate              # seal the raw keys already in apps/gateway/.env, default scopes
printf %s "$KEY" | pnpm vault seal tavily --capabilities research.competitors --destinations api.tavily.com --expires 90d
pnpm vault seal tavily ...      # typed by hand: input is hidden
pnpm vault list                 # names, versions, scopes, expiry
pnpm vault verify               # opens every entry with VAULT_KEY, says ok / failed
pnpm vault remove <name>
```

Passing the secret as an argument is refused. `--from-env VAR` reads it straight from the env file.

### Configuration and fallback

The gateway (`server.ts`) and the hosted function (`apps/hosted/src/context.ts`) read two settings:

- `VAULT_SEALED`: a path, relative to `apps/gateway`, or the file as base64 (that is the form on Vercel);
- `VAULT_KEY`: the seal key.

Until you migrate, the raw `UPSTREAM_API_KEY`, `TAVILY_API_KEY` and `ANTHROPIC_API_KEY` still work:

- each is loaded into the same vault, with its default scope;
- each raw key that is still set gives a warning at startup;
- a raw key is ignored, with a warning, when the vault already covers its scope.

`apps/hosted/push-env.mjs` now pushes `VAULT_SEALED` and `VAULT_KEY` instead of the raw keys whenever the vault exists. It strips the file's public keys to save space and still never prints a value.

### What the vault does and does not protect

**Protected:**

- **Keys at rest.** The sealed file, the Vercel env store, backups and screen shares only ever see QoreSeal ciphertext. That ciphertext is post-quantum: harvested now, it cannot be decrypted later with a quantum computer.
- **Misuse inside the gateway.** A key can reach only its own hosts, for its own capabilities, until it expires.
- **Old keys.** A rotated-out key is refused.

**Not protected:**

- Anyone holding both `VAULT_KEY` and the sealed file can open every entry. Keep `VAULT_KEY` in a different place from the file when you can, for example a separate secret store.
- While the gateway runs, the plaintexts live in its memory (a private class field).
- The vault does not stop the operator of the gateway host from reading memory. Section 8.3 of the blueprint (TEEs) is the next step for that.
- QoreSeal envelopes are not signed. Someone with write access to the file could add an entry of their own, sealed to the public key. That entry is still bounded by the capability's egress allowlist, below.

## 2. Egress and SSRF guard (`apps/gateway/src/egress.ts`)

Every outbound request the gateway makes for a capability goes through `guardedFetch(capability, url, init)`, or through `guardedFetcher(capability)` for SDKs that take a `fetch`. This covers:

- `research.ts`: Tavily;
- `model.ts`: the Anthropic SDK is given the guarded fetch and a fixed `baseURL`, so the `ANTHROPIC_BASE_URL` environment variable cannot redirect the key;
- `provider.ts`.

| Rule | Detail |
|---|---|
| https only | also: default port only, and no `user:pass@` in the URL |
| Host allowlist | The host must be exactly one of the capability's `allowedDestinations` (`capabilities.ts`). `api.tavily.com.evil.example` and `tavily.com` are refused. |
| No IP literals | `https://169.254.169.254/`, `https://[fd00:ec2::254]/` and `https://2130706433/` (= 127.0.0.1) are refused, even if allowlisted |
| DNS checked | The guard resolves the name itself and refuses it if **any** answer is a special-purpose address (list below) |
| Pinned connection | The TLS connection goes to the address that was checked, with SNI and certificate checked against the hostname. A second DNS answer (rebinding) cannot change where the request goes. |
| Redirects | Followed by the guard, at most 3. Each hop is re-checked and re-resolved. Another host, or a step down to http, is refused. |
| Size cap | On the decoded body: 5 MB by default; 8 MB for Tavily; 10 MB for Claude |
| Timeout | Overall, including redirects and the body: 30 s by default; 25 s for Tavily; 10 min for a Claude turn |

The special-purpose addresses refused after DNS:

- private (10/8, 172.16/12, 192.168/16), loopback, link-local and CGNAT (100.64/10);
- cloud metadata: 169.254.169.254 and `fd00:ec2::254`;
- ULA, site-local, multicast, documentation, benchmarking, reserved and unspecified ranges;
- IPv6 forms that embed an IPv4 address (mapped, NAT64, 6to4), judged by the embedded address;
- Teredo.

A blocked request becomes an `EgressDeniedError`, a `blocked` audit event (`egress blocked: api.tavily.com resolves to 169.254.169.254, a cloud metadata address`) and a 502 to the agent.

The guard covers the gateway's own outbound calls. It does not sandbox the agent process: blueprint 8.2's default-deny network for agent sandboxes is a separate control.

## 3. Pay-per-call: x402 HTTP shapes, QoreChain scheme

> This follows **x402's HTTP shapes** (a 402 answer with `PaymentRequirements`, the `X-PAYMENT` request header, the `X-PAYMENT-RESPONSE` answer header) with a **custom scheme, `qorechain-exact`**. It is not the standard x402 `exact` scheme. It does not work with x402 facilitators or with existing x402 clients. QoreChain has no native x402 support.

### The flow

1. `POST /x402/<capability>` without payment returns **402**:

   ```json
   { "x402Version": 1, "accepts": [{
       "scheme": "qorechain-exact", "network": "qorechain-diana",
       "maxAmountRequired": "500000000000000000", "resource": "/x402/research.competitors",
       "description": "...", "mimeType": "application/json",
       "payTo": "<manifest x402.payTo>", "maxTimeoutSeconds": 300, "asset": "native",
       "extra": { "evmChainId": 9800, "minConfirmations": 1, "maxPaymentAgeSeconds": 900,
                  "envelopeType": "x402-payment", "envelopeTo": "gateway",
                  "capability": { "id": "research.competitors", "version": "1.0.0" }, "priceUqor": "500000",
                  "capabilityId": "research.competitors", "version": "1.0.0", "versionKey": "0x3420…20be",
                  "manifestHash": "0x6181…7102", "capabilityRegistry": "0xFE8C…63B1" } }],
     "error": "X-PAYMENT header is required" }
   ```

   `maxAmountRequired` is the capability's price in wei, and `payTo` is who gets paid. Both now come from the provider-signed manifest in CapabilityRegistry. The version must be pinned and not revoked, or there is no 402 at all: the answer is 410 or 503. `X402_TERMS=local` goes back to the local price list and `PROVIDER_ADDRESS`. See [market.md](market.md).

2. The payer makes a native QOR transfer of at least that amount to `payTo` on the EVM lane, from its own account and inside its own scoped window.

3. The payer signs an ML-DSA-87 envelope (`packages/core/src/envelope.ts`) of type `x402-payment`, addressed to `gateway`. Its body is:

   ```
   { resource, txHash, amount, payTo, bodyHash }
   ```

   - The envelope's own `nonce` and `expiresAt` are the payment's nonce and expiry.
   - `bodyHash` is the SHA-256 of the exact request body, so the payment cannot be moved to another input.

4. The payer retries with:

   ```
   X-PAYMENT = base64(JSON { x402Version: 1, scheme: "qorechain-exact", network, payload: { txHash, envelope } })
   ```

5. The gateway checks the payment (next section), runs the capability through the same code as a granted invoke, and answers with:

   - the result;
   - `X-PAYMENT-RESPONSE = base64(JSON { success, transaction, network, payer })`;
   - an ML-DSA-87 usage receipt.

The receipt uses TaskEscrow's receipt layout, with two differences:

- `receiptId` is the payment tx hash, and `taskId` is its keccak hash.
- The escrow field is the fixed address `0x…0402`. No contract lives there, so a receipt for a call that was already paid can never be settled again.

### What the gateway checks, in order

1. Header shape, `x402Version`, scheme, network.
2. **Envelope signature** against the payer's ML-DSA-87 key **registered on chain** (`chainKeyLookup`). The envelope must also have:
   - the right chain id;
   - recipient `gateway` and type `x402-payment`;
   - an expiry that has not passed;
   - a nonce not seen before.

   This comes first, so junk never costs a chain query.
3. The envelope binds this resource, this `payTo`, at least the price, the payload's tx hash and this request body.
4. **Tx hash not used before** (the ledger, below).
5. On chain (EVM JSON-RPC):
   - the receipt is `success`;
   - it is a plain transfer (empty input) to `payTo`;
   - its value is at least the price and at least what the envelope says;
   - it has at least `minConfirmations`;
   - it is no older than `maxPaymentAgeSeconds`;
   - **the sender is the EVM address of the envelope's signer** (a qor1 address and its 0x address are the same 20 bytes).

### Settled exactly once

A tx hash goes through three states:

- **locked** while its request runs, so two requests cannot use one payment at once;
- **committed** only after the capability was served and its receipt signed;
- **released** on any failure, including an upstream error. The same payment can then be retried with a new envelope, so a failed call never consumes it.

**Limit:** the ledger is in memory, so a gateway restart forgets which hashes were used. Two things bound this:

- `maxPaymentAgeSeconds` (default 900): after a restart, only payments from the last 15 minutes could be reused.
- **ReceiptRegistry**: once a payment's receipt is anchored there, the gateway refuses that payment whatever its ledger says. This was shown on testnet; see [market.md](market.md).

Payments served but not yet anchored are covered only by the age limit.

### What is sold

- `research.competitors` (0.5 QOR) and `docs.outline` (0.25 QOR) are sold per call.
- `model.claude` is not (`x402: false` in `capabilities.ts`): each turn spends the operator's model budget.
- The route is served by the local gateway (`pnpm gateway`). The hosted function now exposes its in-process gateway at `/x402/<id>` and `/api/x402/<id>`, with no access code: the payment is the authorization. It has not been redeployed yet.

### Client

`x402Fetch(url, init, payer)` in `packages/core/src/x402.ts` does the whole client side:

1. It reads the 402 and picks the `qorechain-exact` offer on its own network.
2. It refuses a price above `payer.maxAmountWei` **before** paying.
3. It makes sure the account's EVM window admits the payment. If not, it opens a new window. The new window keeps the targets, transactions and value the old one still allowed, plus `payTo`, so the agent's TaskEscrow scope survives.
4. It sends the transfer: estimate, then send with a gas limit of 1.3 × the estimate (the chain bills at least half the limit).
5. It waits for the confirmations the server asked for.
6. It signs the envelope and retries. If the server has not yet seen enough confirmations, it waits and retries again.

From the agent:

```bash
pnpm agent x402 research.competitors '{"competitors":["Notion"]}' --replay
```

The agent pays at most `X402_MAX_QOR` per call (default 1 QOR). With `--replay` it then shows the same payment refused twice: once with the same header, once under a freshly signed envelope.

## 4. Threat model coverage (blueprint section 14)

| Threat | Control here | Evidence |
|---|---|---|
| Prompt injection asks for the provider key | The key never leaves the gateway. It is released only to its broker call, and scrubbed from responses. | `app.test.ts`: poisoned provider; sealed vault test |
| Malicious tool tries arbitrary outbound HTTP | Per-capability host allowlist; https only | `egress.test.ts` |
| SSRF / cloud metadata | No IP literals; DNS answers vetted and pinned; same-host redirects only | `egress.test.ts`; gateway test with DNS pointing at 169.254.169.254 |
| Key used outside its purpose | Vault scope: capability + host + expiry | `vault.test.ts` |
| Stale or leaked key | Rotation refuses old versions; expiry | `vault.test.ts`, `vault-cli.test.ts` |
| Replay of a payment | Envelope nonce + tx-hash ledger | `x402.test.ts`; **testnet run below** |
| Paying with someone else's transfer | The sender must be the envelope signer's address, and that key must be registered on chain | `x402.test.ts` |
| Payment moved to another request | `bodyHash` and `resource` are signed | `x402.test.ts` |
| Agent overpays | `maxAmountWei`, checked before paying; the window caps value and targets | `packages/core/src/x402.test.ts`; testnet window |

## 5. Test evidence

Commands run in the worktree:

| Command | Result |
|---|---|
| `pnpm test` | 84 tests, 0 failures |
| `pnpm contracts:test` | 15 passing |
| `pnpm typecheck` | clean (after `pnpm contracts:test` has generated the contract types) |

The 84 tests break down as:

| Package | Tests |
|---|---|
| vault | 10 |
| core | 10 (5 of them new x402 tests) |
| gateway | 45: egress 13, x402 9, vault CLI 4, sealed vault and fallback 4, existing 15 |
| agent | 8 |
| control | 7 |
| hosted | 4 |

There is also an opt-in live check, `QORAX_LIVE_EGRESS=1`: one real request to `api.tavily.com` through the pinned TLS transport. It passed.

### Testnet run (2026-12-01, qorechain-diana)

Setup: the gateway ran locally (`PORT=8797`, from this worktree). Its provider keys came through the raw-key fallback, with the startup warnings. The agent account `qor1pzze8x8k5xfw8zl9r9la28xwh7q72cse9l2tpg` (`0x0885…6219`) ran:

```bash
pnpm agent x402 research.competitors '{"competitors":["Notion"]}' --replay
```

Output, abridged:

```
402      price 0.5 QOR to 0xb3d05fEf317577aEB17cde329bc87Bd019417F03 (scheme qorechain-exact, limit 1 QOR)
window   opened for the payment  https://explore.qore.network/tx/06809C726F80CF9C5FC74F8CEE93B21CC8FFB58361E2572D6888ED3C8828327C
paid     500000000000000000 wei  https://explore.qore.network/tx/0x6b8702d7b51f231329976de2a33f340bbfa013f1e9084f18e5595de1e264de8e
SERVED   200  X-PAYMENT-RESPONSE {"success":true,"transaction":"0x6b87…de8e","network":"qorechain-diana","payer":"0x0885…6219"}
receipt  0x6b87…de8e  ML-DSA-87 signature 4627 bytes
{ "provider": "tavily", "competitors": [{ "name": "Notion", "plan": "Plus", "monthlyPriceUsd": 10, "source": "https://www.notion.com/pricing", "official": true, ... }] }

replaying the same payment:
  same X-PAYMENT header            REFUSED 402: payment envelope: replayed nonce
  same tx, freshly signed envelope REFUSED 402: payment already used: this transaction paid for an earlier request
```

**The window** ([`06809C72…327C`](https://explore.qore.network/tx/06809C726F80CF9C5FC74F8CEE93B21CC8FFB58361E2572D6888ED3C8828327C)):

- `MsgOpenEVMWindow`, code 0, height 11103103;
- signed by the agent's own hybrid key;
- `allowed_targets`: the two targets the agent's live window already had (TaskEscrow and one other), plus `payTo`.

**The payment** ([`0x6b8702d7…de8e`](https://explore.qore.network/tx/0x6b8702d7b51f231329976de2a33f340bbfa013f1e9084f18e5595de1e264de8e)):

- status success, block 11103106;
- `from` the agent, `to` `PROVIDER_ADDRESS`;
- value 0.5 QOR, empty input;
- gas limit 27,300 (21,000 × 1.3), gas used 21,000.

**The gateway's audit trail for the run:**

```
payment    x402: 500000000000000000 wei from 0x0885…6219 verified on chain for research.competitors
credential vault released "tavily" v1 to research.competitors for api.tavily.com
invoke     research.competitors served over x402
receipt    signed ML-DSA-87 receipt for research.competitors (x402)
blocked    x402 payment refused for research.competitors: payment envelope: replayed nonce
blocked    x402 payment refused for research.competitors: payment already used: this transaction paid for an earlier request
```

**Sealed vault, live start-up (no spending).** The gateway was started from a scratch sealed vault, made with `pnpm vault init` and `pnpm vault seal`. It held a freshly generated demo key, none of the real ones. The gateway:

- reported `credentials: 2 (1 sealed, the rest from raw env variables)`;
- warned that the raw `UPSTREAM_API_KEY` was now redundant;
- answered `/health`.

### What is simulated or not done

- `docs.outline` and the research sample data come from a local stand-in provider, `docs-provider`. Its key gates the call; no network request is made.
- On testnet the real keys ran through the raw-env fallback, because they have not been migrated yet (that step is the owner's). The sealed path is covered by unit tests and by the live start-up above.
- The payment ledger is in memory (see above).
- The hosted deployment has not been redeployed with the vault, and `push-env.mjs` was not run.
