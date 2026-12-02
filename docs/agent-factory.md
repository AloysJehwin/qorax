# Agent Factory: new tools and reusable skills, checked before anyone can use them

Blueprint sections 12 (all nine steps and workflow-to-skill), 5.1 step 8, 5.3 (the Studio screen), 9.1 (the manifest), 13 (the Agent Factory rows) and 14 ("malicious tool update").

## In one paragraph

When an agent needs a tool that doesn't exist, Qorax can make one. The factory first looks in the on-chain registry. If nothing fits, it writes a small tool: the code, its input and output schemas, tests, documentation, instructions for agents and the permissions it asks for. The tool runs its tests in a sandbox with no network and no secrets, and automated checks look for anything risky. A person then reviews it in Studio. Only after approval does the gateway, acting as the provider, check and test it again, sign it with its post-quantum key (ML-DSA-87) and publish it in CapabilityRegistry, where the person who made it is the one who gets paid. Other agents find it there. When an agent calls it, the gateway checks the chain again (is this version still pinned? does the code have exactly the hash on chain?) and runs it only inside the sandbox. A bad version can be revoked, and "latest" can be rolled back to an earlier one. A completed task can also become a reusable *skill*: a recipe with its private details removed, which assistants see as an MCP prompt.

## What is real, what is a template, what is not done

| Part | State |
|---|---|
| Registry search before generating | **Real.** Keyword match over every capability on chain, with the gateway's titles |
| Generation with Claude through the gateway's `model.claude` | **Built and unit-tested with a stubbed model turn; not run live.** The gateway here has no `ANTHROPIC_API_KEY` |
| Generation without a model | **Template generator**: three hand-written pure-compute tools (pricing comparison, unit normalisation, table summary). Everything it makes is labelled *Template-generated* in the proposal, in the bundle (`generator.kind: "template"`) and in Studio |
| Automated checks (imports, static scan, destinations, permissions, secrets, schemas, sizes) | **Real**, 20 refusal cases tested |
| Quarantine tests in the sandbox | **Real**, in the local Docker sandbox (agent C's runtime): every template's tests pass; code that hides an import from the line scan is refused by the in-sandbox parser |
| Human review in Studio (approve, reject, edit as a revision) | **Real**, locally. Online it sits behind the access code |
| Provider review and ML-DSA-87 signature | **Real**: the gateway re-checks and re-tests the bundle before signing |
| Bundle stored on chain (DeliverableData) and version published in CapabilityRegistry | **On testnet** (below) |
| Generic executor: registry pin check, hash check, sandboxed run | **On testnet** through a locally running gateway |
| Revoke and roll back | **On testnet** |
| Malicious update refused | **On testnet** for a revoked version; a swapped bundle is refused against the real on-chain hash (the swapped copy was served locally, see Evidence) |
| Workflow-to-skill, published as `runtimeProfile: "workflow"` | **On testnet**, compiled from the recorded 2026-11-30 testnet task |
| Published skills as MCP prompts | **Real**: read from the chain, tested over the MCP HTTP route |
| Hosted Studio | **Deployed**, stateless (sealed tokens, behind the access code). The quarantine runs in Vercel Sandbox with each request's OIDC token (`apps/hosted/src/factory.ts`, as data.analyze does). A request without that token (OIDC federation off for the project) gets no sandbox: Studio says so, and nothing is approved or signed. Published gen.* tools are sold over x402 by the hosted gateway too (`generatedFromChain` in `apps/hosted/src/context.ts`), under their registry terms, run in the same sandbox |
| Tools that reach the network or hold secrets | **Not done on purpose.** Generated tools are pure computation for now: no destination, no secret, the single permission `compute.pure` |
| Paying the creator from TaskEscrow | **Not done.** The manifest's x402 `payTo` is the creator, so pay-per-call pays them directly. A TaskEscrow receipt for a generated tool still names the gateway's provider address, as for every tool today |
| Running a workflow skill as one call | **Not done.** A skill is a recipe an assistant follows (propose, approve, run); the gateway does not execute it |

## The pipeline (blueprint 12)

```mermaid
flowchart LR
    N[Need] --> S[1 Search registry]
    S -->|nothing fits| G[2-3 Generate bundle<br/>Claude or template]
    G --> C[4-5 Checks +<br/>quarantine tests]
    C --> R[6 Human review<br/>Studio]
    R -->|approve| P[7 Provider re-checks,<br/>signs ML-DSA-87]
    P --> D[Bundle on chain<br/>DeliverableData]
    P --> CR[CapabilityRegistry<br/>payTo = creator]
    CR --> A[8 Agents discover]
    A --> X[Gateway executor:<br/>isPinned + artifactHash,<br/>sandbox only]
    CR --> V[9 Revoke / roll back]
```

| Step | Code |
|---|---|
| 1. Search | `searchCapabilities` (`packages/factory/src/search.ts`). A match of 60% or more stops generation unless you force it |
| 2-3. Propose and generate | `templateGenerator`, `claudeGenerator` (`generate.ts`); templates in `templates.ts` |
| 4. Quarantine | `quarantineTests` (`quarantine.ts`) on `@qorax/sandbox` |
| 5. Checks | `staticChecks`, `testsCheck` (`checks.ts`) |
| 6. Review | `FactoryService.approve` / `reject` / `revise` (`service.ts`), Studio |
| 7. Sign and publish | `providerSign` (`provider.ts`), `liveFactoryChain().publish` (`chain.ts`) |
| 8. Discover and invoke | `reg.listManifests()`; `GeneratedExecutor` (`executor.ts`) in the gateway (`apps/gateway/src/generated.ts`) |
| 9. Revoke, roll back | `revokeVersion`, `setLatest` |

### The bundle and its hash

A bundle is one JSON object with everything a capability is made of:

```
{ format: "qorax-factory-bundle/v1", kind: "tool", capabilityId: "gen.pricing-compare", version: "1.0.0",
  title, description, language: "python", entrypoint: "run", code,
  inputSchema, outputSchema, tests: [{ name, input, expect | expectError }],
  docs, skill, permissions: { requiredPermissions: ["compute.pure"], allowedDestinations: [], network: "none", secrets: "none" },
  generator: { kind: "template" | "claude" | "revision" | "workflow-compiler", name, model? } }
```

Its bytes are its canonical JSON: keys sorted at every level, the same encoding the manifests and envelopes use. `artifactHash = sha256(canonical bundle)`. The parser refuses any bytes that are not exactly that encoding, so one hash means one bundle. The version is inside the bundle, so 1.0.1 never has the same hash as 1.0.0.

### The checks

| Check | Refuses |
|---|---|
| Dependency and import allowlist | Any import outside `math, statistics, decimal, fractions, collections, itertools, functools, operator, re, json, string, datetime, typing, dataclasses, bisect, heapq, textwrap, calendar`; relative imports |
| Static scan | `eval`, `exec`, `compile`, `open`, `getattr`, `__import__`, `globals` and similar as bare calls; dunder and private attributes (`().__class__.__bases__`); subprocess, sockets, `urllib`, `requests`; file access and absolute or parent paths; `environ`, `getenv`, `sys.argv`, `ctypes`, `importlib`, `pickle`, `inspect` |
| Network destinations vs manifest | Any URL, host name or IP address in the code; any destination in the manifest (pure compute for now) |
| Permissions | Anything but `compute.pure` |
| No embedded secrets | API-key prefixes, AWS keys, private key blocks, 32-byte hex values, bearer tokens, long base64 |
| Input and output schemas | Unsupported keywords (so a schema can't promise a check nobody enforces), unbounded schemas, test inputs that don't match |
| Size limits | Code over 20 KB, bundle over 64 KB (on-chain limit 96 KiB), fewer than 2 or more than 20 tests, no refusal test, no expected-output test, no `run()` |
| Tests in quarantine | Any failed test |

The scan reads the code as written, comments included: it is deliberately strict. These checks are guardrails, not the boundary. As the blueprint says, static analysis cannot show that arbitrary generated code is safe. The boundary is the sandbox.

### Quarantine

Every run is one fresh sandbox from agent C's runtime (Docker locally: `--network none`, read-only root, uid 65534, capped memory, processes and time; or a Vercel Sandbox microVM). The factory adds a fixed harness written in this repository. The generated code is only data to it:

1. It parses `/in/tool.py` with Python's own `ast` and refuses blocked imports, blocked names and `_` attributes. This catches what a line scan misses, such as an import split over two lines (tested).
2. It executes the module with a reduced set of builtins (no `open`, `exec`, `eval`, `getattr`, `dir`…) and an `__import__` that admits only the allowlist.
3. It calls `run(input)` once per test case, requires a JSON object back (at most 64 KB) and writes `/out/result.json`.

The host then checks each output against the output schema and the test's expected fields. A test input that fails the input schema never reaches the tool, exactly as at the gateway.

### Review, then the provider's own review

Studio shows each proposal as a node graph of the pipeline (`apps/web/src/FactoryFlow.tsx`): your need, registry search, generator, bundle, static checks, quarantine, your review, the provider's ML-DSA-87 signature, on chain, and the x402 market (for a skill: task, workflow compiler, workflow, checks, review, signature, on chain, MCP and x402). Each node carries the proposal's real state (done, your turn, stopped, next), and the edges show how far it got. Opening a node shows its details: who wrote it (template, Claude, a revision, or the workflow compiler), every check with its detail, the quarantine run per test with outputs, the code (editable: an edit becomes a new proposal, checked and tested from scratch), the schemas and tests, the manifest to be signed, the docs and skill text, the publish transactions and the x402 terms. Before anything is proposed, the same graph explains each stage and which component enforces it. A proposal can be approved only if every check passed.

On publish, the owner's backend sends the gateway an ML-DSA-87 envelope (type `factory-sign`, checked against the owner's key on chain) with the manifest and the bundle bytes. The gateway is the provider and never signs blindly. It recomputes the artifact hash, parses the bundle, checks that the manifest names this provider, that the id, version, runtime profile, input-schema hash, permissions and destinations match, re-runs the static checks, and **re-runs the tests in its own sandbox**. For a workflow, it checks that every step is a published, usable version. Only then does it sign the manifest (`qorax:manifest:v1`) and the CapabilityRegistry publish message. The gateway's key never leaves the gateway process; online, where the roles share one function, the same review runs in-process.

### Publishing

The owner (the creator) then:

1. opens one scoped EVM window that admits only CapabilityRegistry and DeliverableData;
2. posts the bundle to DeliverableData if it is 96 KiB or less (all of ours are 3 to 5 KB). DeliverableData keys the bytes by their own SHA-256, computed on chain, so the key *is* the artifact hash and the bytes can't be swapped. Bigger bundles go to the content-addressed store (`FACTORY_BUNDLE_DIR`) and only their hash is anchored;
3. sends `CapabilityRegistry.publish` carrying the gateway's signature (simulate, estimate, send with the estimate ×1.3);
4. reads the version back and runs `verifyManifestOnChain` with the off-chain signature.

The manifest is an ordinary capability manifest, so it lists in `reg.listManifests()`, `pnpm registry list/verify`, MCP search and x402 like any other:

| Field | Value |
|---|---|
| `capabilityId` | `gen.<name>` for tools, `skill.<name>` for workflows |
| `providerId` | the gateway's qor1 address (agentId 2) |
| `artifactHash` | sha-256 of the canonical bundle |
| `inputSchemaHash` | sha-256 of the input schema (a workflow: its parameters) |
| `requiredPermissions` / `allowedDestinations` | `["compute.pure"]` / `[]` for tools; the union of the steps' for workflows |
| `runtimeProfile` | `qorax-factory/python-sandbox-no-network`, or `workflow` |
| `x402.payTo` | **the creator** (the owner using Studio), so the creator earns from every paid call |

The gateway owns the `gen.*` and `skill.*` ids it publishes, so nobody else can publish a later version of them (CapabilityRegistry's first-come rule).

### Invoking: the gateway's generic executor

An agent with a grant for `gen.pricing-compare` (follows the latest version) or `gen.pricing-compare@1.0.0` (pins one) calls it through `POST /v1/invoke` like any tool. On **every** call the gateway:

1. reads the version from CapabilityRegistry;
2. refuses a revoked version, a stored manifest that doesn't hash to its stored hash, a non-executable profile (a workflow), or a capability another provider published;
3. asks `isPinned(id, version, manifestHash)`: published, not revoked, provider identity live;
4. fetches the bundle (DeliverableData first, then the store) and refuses it unless its sha-256 equals the on-chain `artifactHash`;
5. re-runs the static checks and validates the input against the bundle's schema;
6. runs it in the sandbox, never anywhere else (no sandbox: HTTP 503, nothing runs), and validates the output against the output schema.

The result comes back with the usual ML-DSA-87 usage receipt at the manifest's price. The audit stream records each run (`factory` events) and each refusal (`blocked`).

**Malicious tool update (blueprint 14).** A version whose bundle differs from its artifact hash is refused before it runs (`hash-mismatch`). A revoked version can't start a new call (`revoked`). If its provider is revoked, `isPinned` is false and it is refused (`not-pinned`). Because the hash is in the immutable version entry, "updating" a tool means publishing a new version, which goes through the whole review again.

### Versions, revocation and rollback

Versions are immutable. A revision of a published tool gets the next patch version. `revokeVersion` withdraws one for good and, if it was the latest, clears the latest pointer, so unpinned callers get nothing until someone rolls back. `setLatest` points "latest" at an earlier active version. Studio shows every version, its status and who is paid, with Revoke and Make latest buttons.

## Workflow-to-skill

From a completed task's record (its goal, the capabilities it used in order, its settlements), the compiler (`workflow.ts`, deterministic, no model) builds a skill:

- **Fixed steps**, each pinning the capability version that ran (`research.competitors@1.0.0 -> docs.outline@1.0.0`), with how each step's input is built (`{ competitors: "{{competitors}}" }`, `{ findings: "{{steps.research.output}}" }`). Only capabilities the task actually used become steps: a granted model that wasn't called is left out.
- **Parameters** instead of the user's values: the competitor names become `{{competitors}}`, "our product" becomes `{{product}}`.
- **Private inputs stripped**: emails, URLs, phone numbers, qor1 and 0x addresses, amounts of money and file names are removed from the goal. Only their categories and counts are recorded (`"stripped": {"competitor names": 3}`), never values. A privacy check refuses the skill if any such value is still in it.
- **Typed outputs** (the deck, the report, the receipts) and the **union of the steps' permissions and destinations**.
- **Budget**: the steps' list prices (0.75 QOR) and a call limit.

It is published like a tool, with `runtimeProfile: "workflow"` and price 0: a skill is a recipe, and whoever runs it pays each step. The provider checks that every step is a live version before signing.

**As MCP prompts.** The MCP server (`apps/mcp/src/workflow-prompts.ts`) lists each published skill as a prompt named after its capability id, with its parameters as arguments. The skills are read from CapabilityRegistry and their bundles fetched from DeliverableData and hash-checked (cached for a minute). The prompt fills the goal template and walks the assistant through the usual Qorax flow: inspect each pinned step, `propose_task` with the parameters, show the permission card, wait for the owner's approval, `run_task`, report, refund. The assistant still can't approve anything.

## Studio

The console's **Studio** tab (`apps/web/src/Studio.tsx`):

- a status line: who writes code (Claude, or the labelled templates), whether a quarantine sandbox is ready, where proposals are kept, the provider, who gets paid;
- **New tool**: describe the need, search the registry, generate and test;
- **Turn a task into a skill**: pick a completed task;
- **Review queue**, and for each proposal: checks and quarantine output, code (editable), schemas and tests, the manifest, docs and skill text, then Approve, Reject, and Publish with the on-chain links;
- **Published versions**, read from the chain, with Revoke and Make latest, and (locally) **Try a published tool** through the gateway under a one-call owner grant. That trial's receipt is signed but never settled.

Locally the control API keeps proposals in `apps/control/data/factory`. Online the hosted function has no store, so it is stateless: each proposal comes back as a sealed token (deflated JSON with an HMAC-SHA256 under a key derived from the owner's key) that the browser keeps and sends back. The browser can hold a proposal but can't change its code or flip a failed check: the HMAC no longer matches (tested).

## API

Mounted at `/api/factory` on the local control API and on the hosted function. Writes are JSON POSTs; locally the API listens on 127.0.0.1 only, online every write needs the access code.

| Route | What |
|---|---|
| `GET /status` | generator, sandbox, storage mode, provider, creator |
| `GET /proposals`, `GET /proposals/:id` | the queue (local) |
| `POST /search` `{need}` | registry matches |
| `POST /propose` `{need, force?}` | generate, check, test |
| `POST /revise` `{id or token, code}` | edited code as a new proposal |
| `POST /skill` `{taskId}` (local) or `{task}` | compile a completed task |
| `POST /approve`, `POST /reject` `{id or token, note?}` | review |
| `POST /publish` `{id or token}` | provider signs, bundle stored, version published |
| `GET /published` | factory capabilities on chain |
| `POST /revoke` `{capabilityId, version, reason}`, `POST /rollback` `{capabilityId, version}` | version management |
| `POST /try` `{capability, input}` | local only: one call through the gateway |

The gateway adds `POST /v1/factory/sign` (owner-signed `factory-sign` envelope) and serves `gen.*` through `POST /v1/invoke`.

## Commands

```bash
pnpm gateway                                     # the provider; signs and runs factory capabilities
pnpm factory status
pnpm factory search "compare subscription prices per seat"
pnpm factory propose "compare subscription prices per seat"      # -> proposal id
pnpm factory show <id>
pnpm factory approve <id> "note"                 # or: reject <id> "note"
pnpm factory revise <id> --replace '<old code>' '<new code>'
pnpm factory skill <task.json | taskId>
pnpm factory window 4                            # optional: one owner window for several publishes
pnpm factory publish <id>                        # signs transactions
pnpm factory list
pnpm factory invoke gen.pricing-compare '{"items":[{"name":"A","price":10}],"seats":2}'
pnpm factory revoke gen.pricing-compare 1.0.1 "reason"           # signs a transaction
pnpm factory rollback gen.pricing-compare 1.0.0                  # signs a transaction
pnpm factory tamper gen.pricing-compare@1.0.0
pnpm factory prompts
```

`--gateway <url>` points at another gateway (default `GATEWAY_URL`).

## Settings

| Name | Where | What |
|---|---|---|
| `FACTORY_BUNDLE_DIR` | root `.env`, `apps/gateway/.env` | Content-addressed folder for bundles kept off chain, shared by the control API and the gateway. Default `<repo>/.factory-bundles` |
| `DELIVERABLE_DATA_ADDRESS` | both | DeliverableData. Defaults to the testnet deployment `0x9a9d641e…a606` |
| `GATEWAY_AGENT_ID` | `apps/gateway/.env` | The provider's AgentRegistry id; looked up from its address when empty |
| `ANTHROPIC_API_KEY` | `apps/gateway/.env` (existing) | Turns on generation with Claude |

## Testnet evidence (qorechain-diana, 2 December 2026)

Everything below ran from this branch: a local gateway (`PORT=8799`) as the provider, the owner's account sending every transaction under the shared chain lock, and Docker as the sandbox. Template-generated tools, because the gateway has no Anthropic key.

**1. A generated tool, published.** `pnpm factory propose "Compare the subscription prices we found per seat and per year, and tell me the cheapest and the spread."` searched the registry (best match `research.competitors`, 17%: nothing fits), generated `gen.pricing-compare@1.0.0` from the pricing template, and passed all 8 checks with 4/4 tests in Docker (416 ms). Approved, then published. The gateway re-ran its own 14 checks, tests included, and signed:

| Step | Gas | Transaction |
|---|---|---|
| Owner window (CapabilityRegistry and DeliverableData only) | native tx | [BB1CE114…](https://explore.qore.network/tx/BB1CE114D438E3F0248C90BBE820066EB708265476A156BE3CBB88879F544B24) |
| Bundle on chain (DeliverableData, 5,093 bytes) | 146,822 | [0x14b330b8…](https://explore.qore.network/tx/0x14b330b81f2fe7096a4100edde37fdcc62e58f10c33f8aff73b695122cbeecc9) |
| Publish `gen.pricing-compare@1.0.0` | 1,161,616 | [0x21b69f94…](https://explore.qore.network/tx/0x21b69f943c818f5be2c753316b2a9f4e91d4ec8fc9615d6557d52f1375cc6ec0) |

artifactHash `0x079c53ab…ae5622`, manifestHash `0x505f96b6…a333d8`, price 0.05 QOR, payTo the owner `0xE60EAAa4…32d4`. `pnpm registry verify gen.pricing-compare 1.0.0` passes every check from a fresh read.

**2. Invoked by an agent through the gateway, sandboxed.** `pnpm factory invoke gen.pricing-compare …`: the agent account (`qor1pzze8x…l2tpg`) found the capability with `reg.listManifests()`, the owner granted it one call (a signed message, no transaction) and the agent called it. The gateway read the version from the chain, checked `isPinned`, fetched the bundle from DeliverableData, matched its hash and ran it in Docker (413 ms in the sandbox, 2.8 s end to end). Result: ClickUp 35/month, Notion 50, Asana 54.95 for 5 seats, with an ML-DSA-87 receipt for 0.05 QOR. No transaction: the receipt was not settled.

**3. A gate that held.** A revision changing the rounding failed its own pinned test in quarantine (`expected 42.9, got 42.86`), could not be approved, and was rejected. Nothing was published.

**4. Version 1.0.1 and a workflow skill.** A revision adding an output field passed, was approved and published as 1.0.1. The recorded testnet task of 2026-11-30 (task `0x452b31f3…7249`, research then outline, both settled) was compiled into `skill.competitor-pricing-deck@1.0.0`: steps `research.competitors@1.0.0 -> docs.outline@1.0.0`, goal *"Research the pricing of my competitors {{competitors}}, and prepare a short presentation recommending how to price {{product}}."*, 3 competitor names removed.

| Step | Gas | Transaction |
|---|---|---|
| Owner window (one for both publishes) | native tx | [29854C61…](https://explore.qore.network/tx/29854C618247C4A8FCB43D44E28651C80D012C9AC6E8D25543E7FA9D8FD88E5B) |
| Bundle 1.0.1 on chain (5,181 bytes) | 148,954 | [0x0e1cac1d…](https://explore.qore.network/tx/0x0e1cac1d1f2dfac48fed896ca8832ce4ddd4b5e9500915955ae76329829874fb) |
| Publish `gen.pricing-compare@1.0.1` | 1,057,815 | [0xe0a68421…](https://explore.qore.network/tx/0xe0a68421642b4ca22c889edc77a54980a41f7b503b0c7a91ea2d0f9e4b42666d) |
| Skill bundle on chain (3,178 bytes) | 99,795 | [0x65332201…](https://explore.qore.network/tx/0x6533220187dffa1761e1d34b9bec70a2c92fb964865a9d813836bbdabc9648fd) |
| Publish `skill.competitor-pricing-deck@1.0.0` (runtimeProfile `workflow`, price 0) | 1,142,088 | [0xa9de4ea0…](https://explore.qore.network/tx/0xa9de4ea015245049db6d0c9c3eec65849fe95e28a16345b065cd51c3e76ab0c9) |

Both verified from a fresh read. 1.0.1 then ran through the gateway as the latest version.

**5. Revoked, refused, rolled back.**

| Step | Gas | Transaction |
|---|---|---|
| Owner window (CapabilityRegistry only) | native tx | [A6A19885…](https://explore.qore.network/tx/A6A19885029110D26C31ED4A0CEBBEA64A508444B82DFEB6F447A0304EE8E995) |
| `revokeVersion(gen.pricing-compare, 1.0.1)` | 60,214 | [0xdcc41618…](https://explore.qore.network/tx/0xdcc41618d015c3eb1a824c0d7cd1b2e1a70ebb1a624ff38616eaeba2ebf7535b) |
| `setLatest(gen.pricing-compare, 1.0.0)` (rollback) | 74,758 | [0x5d62585f…](https://explore.qore.network/tx/0x5d62585f0f2677a4c85a89dc51d508d38cb2c1eefa854d0981db1d9af7e02476) |

Then, through the gateway: `gen.pricing-compare@1.0.1` → **HTTP 403** *"gen.pricing-compare@1.0.1 was revoked in CapabilityRegistry; it can't start a new call"*, nothing ran; `gen.pricing-compare` (latest) → served by 1.0.0 in the sandbox.

**6. A swapped bundle, refused.** `pnpm factory tamper gen.pricing-compare@1.0.0` ran the gateway's executor against the live registry (isPinned true) but served it a copy of the bundle whose code had been changed after review: *"artifact hash mismatch: the bundle hashes to 0xf32f615b…, the registry pins 0x079c53ab…"*. Nothing ran. The swapped copy was served by the test, not posted anywhere: DeliverableData can't hold different bytes under the same hash, which is why a swap can only come from an off-chain copy.

**7. The skill as an MCP prompt.** `pnpm factory prompts` read `skill.competitor-pricing-deck` from the chain and printed the prompt the MCP server lists (arguments `competitors`, `product?`).

**Cost.** 0.80 QOR from the owner account in total, measured as the owner balance before and after each locked run (0.267 + 0.395 + 0.135 QOR). Gas used × 112.5 gwei for the eight EVM transactions comes to 0.438 QOR: three publishes 0.378, three bundle posts 0.044, revoke and rollback 0.015. The remaining 0.36 QOR is the three window transactions plus whatever the chain bills above gas used (it bills at least half the gas limit). The gateway and agent accounts spent nothing.

## Threat model rows

| Threat (blueprint 14) | Control | Evidence |
|---|---|---|
| Malicious tool update | Immutable versions; artifactHash checked on every call; isPinned on every call; a new version is a new review | Testnet steps 5 and 6; `executor.test.ts`, `generated.test.ts`, Docker test |
| Malicious tool tries outbound HTTP | Pure compute only: no destination allowed, the scan refuses URLs, hosts, IPs and network modules; the sandbox has no network | `checks.test.ts`; sandbox evidence (docs/sandbox.md) |
| Prompt injection asks for a provider key | Generated code runs only in the sandbox, which sees no host environment; `environ`/`getenv` refused by the scan | `checks.test.ts`; sandbox `host-env` probe |
| Tool reads another tenant's files | Fresh sandbox per call; file access and paths refused by the scan; `open` removed from builtins | `checks.test.ts`, Docker test |
| Code sneaks past the scan | The sandbox parses it again with Python's `ast` and runs it with reduced builtins | Docker test ("refuses, inside the sandbox, code the host-side scan did not see") |
| Shared skill leaks private inputs | Parameters instead of values; private patterns removed; privacy check | `workflow.test.ts` |
| Browser edits a checked proposal (hosted) | HMAC-sealed tokens; the provider re-derives everything before signing | `service.test.ts` |

## Limits

- **Pure compute only.** No generated tool may reach the network or use a credential yet. Allowing that means a destination in the manifest, a vault scope and the egress guard for that tool. The pieces exist (docs/gateway-security.md), but they aren't wired for generated code.
- **Checks are guardrails.** A determined author may find a way past a static scan. What contains it is the sandbox: no network, no secrets, a fresh environment, capped output, a timeout.
- **Templates, not a model, wrote the published tools.** Claude generation is implemented and tested against a stubbed model turn, but not run live.
- **Hosted approval needs a sandbox.** Without Vercel Sandbox credentials in the function, the hosted Studio can propose and check but not approve or publish.
- **The creator is the owner here.** Studio runs with the owner's account, so `payTo` is the owner. Another creator would need their own account in Studio.
- **Search is keyword matching.** Good enough to avoid obvious duplicates, not semantic.
- **Calldata durability.** Bundles live in DeliverableData's calldata, fetchable while nodes keep that block history (see docs/deliverables.md). The gateway also caches verified bundles by hash, and bigger bundles use the content-addressed store.
