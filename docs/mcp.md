# Qore Connect: Qorax over MCP

Qore Connect lets an AI assistant such as Claude use Qorax through the Model Context Protocol (MCP). The assistant can look for capabilities, propose a task and follow it to the end. It can never approve a task. Only the owner can, on the Qorax console's approval screen, and that approval is a post-quantum (ML-DSA-87) signature the assistant cannot forge.

This covers blueprint sections 6.2 and 6.3 (Qore Connect), 5.4 (the permission card) and 9.2 (task authorization).

## The flow

```mermaid
sequenceDiagram
    participant M as AI assistant (MCP client)
    participant Q as Qore Connect (/api/mcp)
    participant H as Owner, on the console
    participant C as QoreChain (TaskEscrow)
    M->>Q: search_capabilities, inspect_capability
    M->>Q: propose_task(goal, inputs, budget)
    Q-->>M: permission card, proposal hash, approval link
    M-->>H: shows the card and the link
    H->>Q: opens the link, reads the card, presses Approve
    Q-->>H: authorization reference (owner's ML-DSA-87 signature over the proposal hash)
    M->>Q: request_authorization (or the owner pastes the reference)
    M->>Q: run_task(task_id, authorization_reference)
    Q->>Q: verify: owner key on chain, this proposal, unexpired, unused
    Q->>C: deposit, grant, agent runs, receipts settled (pqcVerify)
    Q-->>M: progress notifications, then the result
    M->>Q: get_task_status, get_task_result, verify_receipt
    M->>Q: cancel_task
    Q->>C: close: unspent budget back to the owner
```

## Tools

| Tool | What it does | Moves money |
|---|---|---|
| `search_capabilities(query, constraints)` | Finds capabilities by keyword. Constraints: highest price, allowed destinations, allowed permissions, limit (at most 20). Returns short metadata only. | No |
| `inspect_capability(capability_id, version)` | Shows a capability's manifest: version, provider, price, destinations and permissions. For capabilities registered on chain, it also shows the artifact hash and the x402 terms. | No |
| `propose_task(goal, inputs, budget)` | Builds and seals a proposal. Returns the permission card, the proposal hash, the task id and the approval link. | No |
| `request_authorization(task_id)` | Returns the approval link while the task is pending. Once the owner approves, and if the backend keeps state, it returns the authorization reference. | No |
| `run_task(task_id, authorization_reference)` | Checks the reference before anything is funded, then deposits the budget, grants the gateway, runs the agent and settles receipts. Streams progress. | Yes, within the approved card |
| `get_task_status(task_id)` | Reads the task's state from TaskEscrow on chain (budget, spent, payments, closed), plus the backend's run log when it has one. | No |
| `get_task_result(task_id)` | Returns the deck and a report excerpt, the payments made on chain, and the deliverable's on-chain record and its verification. | No |
| `cancel_task(task_id)` | Closes the escrow task, which refunds what was not spent. | Refund only |
| `verify_receipt(receipt_id)` | Checks whether TaskEscrow settled a receipt, which it does only if `pqcVerify` accepts the gateway's signature. Also gives the task, provider, amount and transaction. | No |
| `verify_deliverable(token_id)` | Returns the deliverable's DeliverableRegistry record and its check. | No |

Every tool has a JSON-schema input and a bounded output: long text is cut and lists are capped.

**Resource:** the permission card, at `qorax://permission-card/{proposal}`. The URI carries the sealed proposal, so it can be read on a server that keeps no state. `propose_task` also returns the card as an embedded resource.

**Prompt:** `research_to_deck(competitors, budget_qor, product)` asks for the research-to-deck flow: search, propose, wait for approval, run, summarise, refund.

## Why the assistant cannot approve

- **The proposal is sealed.** `propose_task` builds the proposal, then deflates it and seals it with HMAC-SHA256. The HMAC key comes from the owner's key, so only the owner's backend can produce or accept a proposal. Proposals that were changed, or made somewhere else, are refused. The proposal travels inside its token, so a stateless server needs no database.
- **The approval is the owner's signature.** The console's Approve button calls `POST /api/proposals/approve`, which is a console write, not an MCP tool. The hosted console requires its access code for it. The backend signs this envelope with the owner's ML-DSA-87 key:

  ```
  "qorax:mcp-auth:v1\n" + canonical JSON {
    v, domain, chainId, from (owner qor1), to: "qorax:connect",
    taskId, proposalHash, nonce, issuedAt, expiresAt }
  ```

  It is valid for 30 minutes; `run_task` accepts at most one hour. The authorization reference is `qxa1.` followed by the sealed proposal and this envelope. It is about 10 KB.
- **`run_task` checks everything before any money moves.** It refuses the reference if any of these fail:
  - it is missing or malformed;
  - the proposal seal is valid;
  - it is for this task and this exact proposal hash;
  - it is for this chain;
  - it comes from the escrow owner, and the signature verifies against the owner's ML-DSA-87 key as **registered on chain**;
  - it has not expired, and was issued before the proposal's own deadline;
  - the capability versions and prices still match the catalog;
  - the task does not already exist on chain;
  - its nonce has not been used before.
- **Replays are refused twice over.** The task id is fixed in the proposal, and TaskEscrow refuses to open the same task id twice, so the chain itself is the replay record. Before funding, the nonce is also claimed in memory and, when a store exists, with an atomic put-if-absent.

The tests check each refusal the brief names: a missing reference, a reference for another proposal (both a different task id and an approval spliced onto another proposal), an expired reference, a reference signed by a key that is not the owner's (signed as Mallory, and signed by Mallory claiming to be the owner), and a replayed reference (after a run, and after a run that failed before funding). They also check a field changed after signing, another chain and a forged proposal.

## Transports

### stdio, for Claude Code and Claude Desktop

`pnpm mcp` starts a stdio server. It holds no keys and loads no env file: it forwards every MCP request, including progress notifications, to a Qorax backend's `/api/mcp`. By default that is the local control API.

Start the backend first (`pnpm dev`: gateway, control API and console), then add the server to your client.

Claude Code, in `.mcp.json` at the repo root:

```json
{
  "mcpServers": {
    "qorax": {
      "command": "pnpm",
      "args": ["--silent", "--dir", "/path/to/qorax", "mcp"],
      "env": { "QORAX_MCP_URL": "http://127.0.0.1:8788/api/mcp" }
    }
  }
}
```

Claude Desktop, in `claude_desktop_config.json`. Against the hosted backend, use its MCP code:

```json
{
  "mcpServers": {
    "qorax": {
      "command": "pnpm",
      "args": ["--silent", "--dir", "/path/to/qorax", "mcp"],
      "env": {
        "QORAX_MCP_URL": "https://qorax-navy.vercel.app/api/mcp",
        "QORAX_MCP_TOKEN": "<MCP access code>"
      }
    }
  }
}
```

`--silent` matters: without it pnpm prints its script banner on stdout, which breaks the protocol. These snippets follow each client's documented format. **Only the SDK client below was actually connected** (see Verification); Claude Code and Claude Desktop were not tried.

### Streamable HTTP

- **Hosted:** `POST https://<deployment>/api/mcp`, stateless (a fresh server per request, no session id), with `Authorization: Bearer <code>`. The code is `MCP_ACCESS_CODE` if set, else the console's `CONTROL_ACCESS_CODE`. GET and DELETE return 405.
- **Local:** `POST http://127.0.0.1:8788/api/mcp` on the control API. It answers only to loopback `Host` names (a guard against DNS rebinding), and asks for `MCP_ACCESS_CODE` when one is set.

`run_task` runs the whole task inside its request and streams `notifications/progress` for each step. It keeps the response alive and lets clients reset their timeouts. On Vercel the function's `maxDuration` is 300 s, and a typical run takes 1 to 2 minutes. If the function is stopped mid-run, the escrow stays open: `get_task_status` shows it and `cancel_task` refunds it. Locally, `run_task` waits up to 270 s, then returns `status: "running"` while the control API carries on.

## Task state without a database

`packages/store` (`@qorax/store`) is a small key-value and blob interface with three backends:

| Backend | When | Notes |
|---|---|---|
| Filesystem | Local control API (`apps/control/data/connect/`) | Atomic writes; put-if-absent with exclusive create; files are owner-only (0600) |
| Vercel Blob | Hosted, only when `BLOB_READ_WRITE_TOKEN` is set | Every value is encrypted with AES-256-GCM before upload (the key path is bound as associated data), so the blob service holds only ciphertext. The key is `QORAX_STORE_KEY`, or else one derived from the owner's key. Uses `@vercel/blob` with private access. |
| none | Hosted by default | The chain is the source of truth |

With no store, `get_task_status` reads TaskEscrow's `tasks(taskId)`. It then walks back from the latest block, at most 10,000 blocks per `eth_getLogs` call and up to 30 calls, collecting `TaskOpened`, `Charged` and `TaskClosed` for the task. It stops at `TaskOpened` and reports whether the scan was complete. `verify_receipt` does the same for a receipt id.

**To turn on the hosted store** (not done: this build creates no cloud resources):

1. Create a Vercel Blob store in the project, with private access.
2. Connect it to the project. This adds `BLOB_READ_WRITE_TOKEN`.
3. Optionally set `QORAX_STORE_KEY` to a long random string.
4. Redeploy.

`request_authorization` will then hand the reference to the assistant itself, and `get_task_result` will return results after the run's request has ended.

## Catalog sources

The catalog is a `CatalogSource` (`apps/mcp/src/catalog.ts`) with two implementations, combined by `catalogFromEnv`:

- **The on-chain CapabilityRegistry, by default.** `RegistryClient.listManifests({ verify: true })` from `@qorax/core` reads the latest usable version of each capability. The registry address is built in for testnet, and `CAPABILITY_REGISTRY_ADDRESS` overrides it.
  - Only manifests that pass `verifyManifestOnChain` are listed.
  - Entries are labelled `source: "on-chain"`. `inspect_capability` adds `verified_against_chain`, the registry, the manifest hash, the artifact and schema hashes and the manifest's x402 terms.
  - Titles and descriptions come from the gateway's list, since the chain stores neither.
  - A capability published by another provider is listed but marked unavailable: tasks here run through this backend's gateway only.
  - One read is reused for 60 seconds.
- **The gateway's built-in list** (`apps/gateway/src/capabilities.ts`), as the fallback. It is labelled `source: "gateway"`, `registered_on_chain: false`, and has no artifact hash or x402 terms. It is used when:
  - the chain read fails or takes more than 15 seconds; `search_capabilities` then says so in its `note`;
  - no registry is known for the network;
  - `CAPABILITY_CATALOG=gateway` is set.

The manifest type is `CapabilityManifest` from `@qorax/core`; the local copy is gone. How the same registry drives pay-per-call and the Explore screen is in [market.md](market.md).

## Settings

| Name | Where | Purpose |
|---|---|---|
| `MCP_ACCESS_CODE` | hosted, control | Bearer token for `/api/mcp`. Keep it different from the console's access code, so AI clients never hold the code that approves. |
| `CONSOLE_URL` | hosted, control | Base of approval links (default: the deployment, or `http://localhost:5173` locally) |
| `BLOB_READ_WRITE_TOKEN` | hosted | Turns on the encrypted Vercel Blob store |
| `QORAX_STORE_KEY` | hosted | Encryption key for that store (optional) |
| `CAPABILITY_REGISTRY_ADDRESS` | hosted, control | Overrides the built-in CapabilityRegistry the catalog reads |
| `CAPABILITY_CATALOG` | hosted, control | `gateway`: list the gateway's own capabilities only, not the chain's |
| `DELIVERABLE_REGISTRY_ADDRESS` | hosted, control | Overrides the built-in DeliverableRegistry that `verify_deliverable` reads |
| `SEALED_DELIVERY` | hosted, control | `off`: no sealed delivery; `verify_deliverable` then says so |
| `QORAX_MCP_URL`, `QORAX_MCP_TOKEN` | the MCP client's config | Where `pnpm mcp` forwards to, and its bearer token |

## Known limits

- **The owner's key is held by the server.** Approval is a click on the console, and the backend signs with the owner's dev-wallet key. The guarantee is "only someone at the console can approve", not "only the owner's device". Locally, anything on this machine that can reach `127.0.0.1:8788`, including a coding agent with a shell, can call the approve route. Hosted, whoever has the console's access code can. That is why `MCP_ACCESS_CODE` should differ from it. Signing in the browser with QoreX would close this gap; it is not built.
- **The sealed proposal is integrity, not consent.** It uses HMAC-SHA256 under a key derived from the owner's key. Consent is the ML-DSA-87 signature.
- **Deliverable checks re-read the chain.** `verify_deliverable`, and the deliverable record in `get_task_result`, use `deliverableConnectImpl` from `@qorax/core`, at the built-in DeliverableRegistry. It checks the record, the uri, TaskEscrow's owner and agent, the agent's ML-DSA-87 signature (taken from the anchor transaction) and the sealed bytes (DeliverableData, then the local store). With `SEALED_DELIVERY=off`, or no verifier configured, they return `ok: false` with that reason.
- **Without a store, results are not kept.** The hosted backend returns the report in `run_task`'s result. The deck (.pptx) is not returned over MCP, to keep outputs bounded.
- **One task at a time locally.** The local control API runs one task at a time; `run_task` refuses while another is running.

## Verification

Run on 2026-12-01 (UTC) from this branch.

- `pnpm test`: all packages pass. In `apps/mcp`, 33 tests cover every tool over the in-memory transport, Streamable HTTP with the bearer, and the stdio proxy with progress forwarding. Store: 13 tests. Control: 2 new tests. Hosted: 4 new tests.
- `pnpm build:vercel`: the bundle builds, loads in Node, and answers `/api/mcp`, with 401 when the bearer is missing.
- **Live on testnet, through the official MCP TypeScript SDK client** (`apps/mcp/src/demo-client.ts --stdio --run --wait-approval`). The client talked to `pnpm --silent mcp` over stdio, which forwarded to the local control API's `/api/mcp`. It ran under the shared testnet lock.
  1. The client listed the 10 tools, the prompt and the card template, then searched, inspected and proposed. It read the permission card resource. `request_authorization` returned `pending`, and `run_task` without a reference was refused.
  2. The approval link was opened in the console's approval screen (`apps/web/src/Approve.tsx`), the card was checked, and **Approve** was pressed. `request_authorization` then returned the reference.
  3. `run_task` streamed 13 progress notifications and finished in 27 s. Task `0x1e813277c03f819b4645b1aaab0b9091ca18e4860f7da3427d28d880b0a15f56`:
     - [owner window](https://explore.qore.network/tx/522EFF2D01D843FC9426176A3F92DF1AE9EFA5326D280D27EEA90F0276EB6B5E)
     - [3 QOR deposit](https://explore.qore.network/tx/0xcdf93da0e0568131f61ab9bf1591f5c687c1e11691392aa67346037bc533d109)
     - [research 0.5 QOR, receipt verified by pqcVerify](https://explore.qore.network/tx/0xa72495c2114112d5018d9a4d7cfdbf659b848979a56e0977d31606807be812fb)
     - [outline 0.25 QOR](https://explore.qore.network/tx/0x4be5d8f461f416171380c59307067868f28c4f7b05baf471c2407e54285b5362)
     
     The deck "Competitor pricing review" was produced from live Tavily research, with the scripted plan (no model key on the gateway).
  4. `get_task_status` and `get_task_result` worked. `verify_receipt` found the research receipt, which was settled. `verify_deliverable` returned the labelled stub.
  5. `run_task` with the same reference was refused: already used, because the task exists on chain.
  6. `cancel_task` closed the task: [close tx](https://explore.qore.network/tx/0x4d56f14dd29e4dbc95cfd3611d7c7761635f9d08abb483be667ecf5e304bb8bd), and the TaskClosed event records a 2.25 QOR refund to the owner. In this run, the tool's own `refund_qor` field said 1.5 because it subtracted the spend twice (TaskEscrow's `budget` is already the unspent balance). That is fixed and covered by a test. The chain event is the authoritative figure.
- **Hosted mode, locally** (`apps/hosted/src/local.ts` with `MCP_ACCESS_CODE` set, no store), over Streamable HTTP with the SDK client:
  - a wrong bearer got 401;
  - list, search, inspect and propose worked;
  - `request_authorization` returned `unknown` and asked for the pasted reference;
  - `get_task_status` and `get_task_result` for the task above came **from the chain only**: one 10,000-block scan found `TaskOpened`, both `Charged` events and `TaskClosed`.

- **Wave 2: on-chain catalog and live deliverables** (2026-12-01 UTC). This used the hosted function's code on this machine, over Streamable HTTP with the SDK client (`demo-client.ts --verify 1,2`), and no transaction.
  - `search_capabilities` answered from the chain (`source: "on-chain"`). `inspect_capability research.competitors` returned `verified_against_chain: true` and manifest hash `0x61811c24…917102`.
  - `verify_deliverable` passed every check (record, uri, escrow, signature, sealedBytes) for tokens 1 and 2 of task `0x551e3398…f0ef`, which a real sealed-delivery run minted.
  - `get_task_result` found the task's token from the mint log alone. `get_task_status` read the task as closed, with the 0.75 QOR refund, from the chain only.
  - Transactions and costs are in [deliverables.md](deliverables.md#testnet-run-2026-12-01-utc).

Not tried: Claude Code and Claude Desktop themselves; the deployed Vercel function (it was not redeployed); a live Vercel Blob store.
