# Qore Sentinel

Qore Sentinel is Qorax's independent monitor (blueprint sections 4, 7 and 14). It answers one question: **does what happened on chain match what was allowed?** It checks this without trusting the gateway, the agent or the control API.

- **What it trusts:** QoreChain itself (EVM logs and views, the PQC key precompile, the abstract-account and EVM-window routes) and artifacts whose signatures it can check itself.
- **What it needs:** no key. It signs nothing. Every address it watches is found on chain, in TaskEscrow's events and AgentRegistry's identities.

The code is in `apps/sentinel` (`@qorax/sentinel`). The console shows its findings in the **Security Center** and the **Developer Console**.

## What it checks

Each scan reads the logs of TaskEscrow and the five registries in 10,000-block windows, from just before TaskEscrow's first charge (block 10,990,000) to the head. It then reads the contract state it needs and judges everything with pure functions (`analyze.ts`), each one unit-tested.

### Receipts and money (TaskEscrow, ReceiptRegistry, the rollup)

| Invariant | Severity if broken |
|---|---|
| For every task, the `Charged` amounts add up to no more than the deposit (`TaskOpened.budget`) | critical |
| No single charge exceeds the task's per-call cap | critical |
| Every charge paid a provider in the task's `ProviderApproved` events | critical |
| A receipt id settles at most once in TaskEscrow | critical |
| A receipt id is not paid twice across venues: anchored in ReceiptRegistry and settled in TaskEscrow, or linked by the rollup's accounting and paid on L1. ReceiptRegistry refuses an id TaskEscrow already settled, but TaskEscrow cannot see an earlier anchor, so only a watcher catches that order | high |
| A close refunded exactly the deposit minus the charges | high |
| `tasks(taskId)` agrees with the events (spent, what is left, closed) | high |
| Every charge replays through `@qorax/rollup`'s accounting rule: one venue per task, paid once, within the per-call cap and the budget, approved provider | high |
| **The gateway's ML-DSA-87 signature verifies again, off chain.** The Sentinel decodes each `charge` call's calldata, rebuilds `receiptMessage`, and checks the signature with `pqcVerify` against the key `pqcKeyStatus` returns for the gateway. This does not rely on the contract's own check | high |
| The agent's saved receipts (`apps/agent/.receipts`) carry a valid gateway signature. An edited amount, provider or task fails | high |
| Every settlement the control API recorded is a real `Charged` event | high |
| An expired task still holding money | low (anyone can close it; the refund goes to the owner) |

### Registries

| Check | Severity |
|---|---|
| The stored manifest bytes hash to the stored manifest hash | critical |
| The latest version's `artifactHash` equals the gateway code in this checkout. It uses the same recipe as `scripts/lib/gateway-manifests.ts`. A mismatch means the published version no longer describes what runs | high |
| A provider identity is revoked while its versions are live | high |
| An identity's ML-DSA-87 key was rotated since registration (`mldsaKeyRef` no longer matches) | medium |
| New versions (`CapabilityPublished`), deprecations and revocations | info, low and medium |

### Policy (PolicyManager grants)

TaskEscrow does not consult PolicyManager, so a revoked grant does not stop the escrow by itself. The watcher works out, for each charge on a task that has grants, whether **any** of its grants authorized anything at that block:

- the grant was recorded;
- neither it nor any ancestor was revoked yet (as `isActive` walks up the chain);
- it had not expired.

A charge with no live grant is **high**. The same check runs on the gateway's audit stream: a call served for an agent whose every grant on that task was revoked or expired is **high**.

### Authorizations

The Sentinel lists:

- open escrow tasks;
- active PolicyManager grants;
- the agent keys linked to the owner's account, with their per-payment and daily limits;
- the EVM windows of the owner, the agent and the gateway.

It flags:

| Condition | Severity |
|---|---|
| A linked key with no spending rule | high |
| A live agent window not scoped to any contract | medium |
| An account without an ML-DSA-87 key | medium |

### Gateway audit

From a reachable gateway's `/v1/events/recent`, the Sentinel groups the gateway's audit events:

| Events | Severity |
|---|---|
| Redactions (a tool tried to leak a key) | medium |
| Egress blocks | medium |
| Vault refusals | medium |
| x402 refusals | low |
| Other refusals (outside the grant, replays, strangers, the call limit) | low |

### Rollup

The Sentinel reads what the rollup watchtower saved: audits of live rollups, history re-judgements and the last simulated run. Any batch verdict other than valid is **high**. See [rollup.md](rollup.md).

### Earnings

Per provider, the Sentinel reports:

- the `Charged` events paid to it;
- the plain transfers to its x402 `payTo`, found through QoreChain's REST index (`ethereum_tx.recipient`).

A native transfer emits no EVM log, so `eth_getLogs` cannot find it.

## Using it

```bash
pnpm sentinel scan [--json] [--min high] [--save]   # one pass; exit code 2 on a critical finding
pnpm sentinel watch [--interval 60]                 # rescan forever; new critical/high findings
                                                    # go to SENTINEL_WEBHOOK_URL (https only), once each
pnpm sentinel leaks [--live https://qorax-navy.vercel.app]   # credential-leak scan (see metrics.md §5)
```

**API.** The local control API and the hosted function serve:

| Route | What it does |
|---|---|
| `GET /api/sentinel` | The latest report. Cached for 60 s locally and 120 s online; one scan runs at a time and concurrent requests share it. `?fresh=1` rescans, at most every 30 s (60 s online) |
| `POST /api/security/revoke-grant {grantHash}` | The owner revokes a PolicyManager grant: a one-transaction window scoped to PolicyManager, then `revoke`. Online it needs the access code, like every hosted write |

**Rate limits.** The public node answers HTTP 429 when pushed. The Sentinel runs at most 3 reads at once and backs off exponentially on 429 and 5xx. It caches log chunks that are 32 or more blocks behind the head, closed tasks' state and verified signatures for the life of the process, so a warm rescan reads only the newest chunk.

A cold local scan on 2026-12-01 took 23 to 35 s and 57 to 79 reads, with 0 rate-limited.

**The console.**

- The **Security Center** shows the findings, the invariants, the active authorizations with their revoke controls (close a task, revoke the agent key, revoke a grant), the connected accounts and identities, the gateway's audit events, the watchtower, and a data-control table: what is stored where, and how to delete it (blueprint 8.2).
- The **Developer Console** shows SDK snippets (`x402Fetch`, the registry client, the MCP config for Claude Code and Claude Desktop, plain HTTP), the endpoints, your capabilities and versions from CapabilityRegistry, and usage and earnings from the chain.

## On testnet (2026-12-01)

These are real scans, read-only.

**First scan, at 19:51 UTC: blocks 10,990,000 to 11,105,510.** It read 12 log chunks in 57 reads and took 23 s, with 0 reads rate-limited. All 14 checks held:

- 10 tasks and 20 charges;
- **all 20 gateway signatures re-verified off chain**;
- every refund exact;
- the 3 published artifact hashes match the gateway code;
- 2 of 2 saved receipts verified;
- the control API's 6 recorded settlements all found on chain.

**Scan after the attack run, at 20:14 UTC: blocks up to 11,106,447.** Other workstreams were active on testnet at the time. All 14 checks still held:

- 13 tasks and 25 charges, all 25 signatures verified;
- 7 capability versions;
- 4 PolicyManager grants, 1 receipt anchor and 9 rollup accounting links, with no receipt paid twice.

It raised one medium finding: a real `VersionRevoked` ("malicious-update drill"). It also showed the agent's re-linked spending key: 1 QOR per payment, 3 QOR per day, valid until 2026-12-02 20:03 UTC.

**One rule was refined during the run.** The first version of the policy rule flagged every charge after any grant on the task was revoked. On testnet another workstream revoked one delegated grant while its siblings stayed live, and the rule raised three false "high" findings. The rule now follows grant ancestry and asks whether any grant was live at that block. A test covers the revoked-child, live-parent case.

## Spend limits under concurrency

The gateway counted a grant's calls only after the provider answered. So simultaneous invokes all passed the `maxCalls` check:

- **Before the fix:** 20 of 20 were served for `maxCalls` 3, and the gateway signed 2.0 QOR of receipts against 0.3 QOR allowed. TaskEscrow still bounded the money by its per-call cap and budget.
- **After the fix:** the call is reserved synchronously before the provider is awaited, and released if the call fails. Now 3 of 20 are served (`apps/sentinel/src/concurrency.test.ts`).

TaskEscrow under 20 charges in one block: [metrics.md §4](metrics.md#4-maximum-spend-under-concurrent-execution).

## Limits

- **The audit stream is the gateway's own.** The Sentinel sees refusals only from a gateway it can reach. Online, that is the function instance answering the request, so it covers only what that instance served. The gateway's stream is in memory (500 events) and lost on restart.
- **Artifact hashes are checked only where the source is.** The hosted function has no gateway source files, so `codeMatches` is "not checked" online.
- **A malformed sender address is invisible to it.** The gateway answers it with HTTP 500 and no audit event; see [attack-evidence.md](attack-evidence.md#gaps-found).
- **Logs are pruned.** The public node keeps logs only from height ~8.79M. A scan stops after its chunk budget (40 locally, 30 online) and then says the scan is incomplete. TaskEscrow's whole history (about 116,000 blocks today) fits.
- **x402 earnings come from the REST index,** at most the latest 100 transfers per `payTo`.
- **Charges carry no capability id.** Usage per capability is inferred from the price, and capabilities that share a price are reported together.
- **Detection, not prevention.** Revoking a grant does not stop TaskEscrow. The Security Center therefore puts "close the task" next to "revoke the grant".

## Settings

All optional, in the root `.env`:

| Name | Purpose |
|---|---|
| `SENTINEL_WEBHOOK_URL` | https webhook for `pnpm sentinel watch` (Slack and Discord bodies: `text` and `content`) |
| `SENTINEL_FROM_BLOCK` | First block of the log scan (default 10,990,000) |
| `SENTINEL_AGENT_ADDRESS` | An extra agent address to watch |
| `QORAX_DATA_ROOT` | Another checkout holding the runtime data (task store, receipts, deliverables) |
| `SENTINEL_ROLLUP_DATA` | Where the rollup watchtower saved its runs |

## Tests

`pnpm --filter @qorax/sentinel test` runs 21 tests:

- every rule, with made-up facts;
- the cache and route behaviour;
- the webhook dedupe and https-only rule;
- the hosted access-code guard on revoke-grant;
- the leak scanner (a planted secret and a planted phrase are found, and the report never contains them);
- the gateway reservation under 20 concurrent invokes.

`contracts/test/Concurrency.ts` adds 2 Hardhat tests.
