# The agent team: delegation, grants on chain and spreadsheet analysis

Blueprint sections 5.2 (the flagship demo), 5.3 (Mission Control), 6.4 (code-mode execution and agent-to-agent delegation), 9.2 (task authorization), 10 (payment rules) and 14 (threat model).

## What it does

You ask for research plus an analysis of your own sales spreadsheet. Qorax runs a **team**:

| Agent | Key | May use (its own on-chain grant) | Receives |
|---|---|---|---|
| Lead | the agent account's registered ML-DSA-87 key | everything you granted the task | your goal; the spreadsheet's name and size, never its contents |
| Research | a fresh ML-DSA-87 key, made for this task | `research.competitors` only | the competitor names |
| Analysis | a fresh ML-DSA-87 key | `data.analyze` only | **the spreadsheet**, which it sends only into the gateway's sandbox |
| Presentation | a fresh ML-DSA-87 key | `docs.outline` only | the research findings and the analysis **aggregates**: tables, charts and totals, never a row |

The lead plans, records each child's grant in PolicyManager, and settles every receipt in TaskEscrow. The children only call tools. Research and analysis run at the same time; the presentation agent then builds the deck, with the sandbox's charts in it.

```mermaid
sequenceDiagram
    participant O as Owner (console)
    participant E as TaskEscrow
    participant P as PolicyManager
    participant L as Lead agent
    participant C as Child agents
    participant G as Gateway
    O->>E: openTask (deposit)
    O->>P: recordGrant (task grant: version keys, budget, per-call cap, calls, expiry)
    O->>G: signed grant naming that on-chain grant
    L->>G: model.claude (plan), when granted
    L->>P: delegate x3 (one child grant per role, bounded by the lead's)
    L-->>P: an over-budget delegation, refused (ExceedsParentBudget)
    C->>G: join: public key + child grant (the grant commits to the key)
    C->>G: invoke (G checks authorizes() on chain, reserves budget)
    G-->>C: result + ML-DSA-87 receipt
    C-->>L: receipts, findings, aggregates
    L->>E: charge each receipt (pqcVerify)
    O->>E: close: refund what is left
```

## How a child proves who it is

A child has no account and sends no transaction. Its ML-DSA-87 key is **committed in its child grant**:

```
child address = last 20 bytes of keccak256("qorax:child-key:v1" || ML-DSA-87 public key)
```

The lead puts that address in the grant's `agent` field when it calls `PolicyManager.delegate`. To join, the child sends the gateway a signed `delegation` envelope with its public key and its grant hash. The gateway:

1. recomputes the address from the key and requires it to be the envelope's sender;
2. checks the envelope's ML-DSA-87 signature with that key (and chain id, recipient, expiry, nonce);
3. reads the grant from PolicyManager: it must exist, name this task, have `agent` equal to that address, descend from this task's root grant, and be active.

From then on the child signs its calls with its key, and the gateway verifies them with the key it admitted.

**Why this design and not a certificate signed by the parent.** The chain already holds the whole authorization: who delegated, to which key, with which limits. Nothing off chain has to be trusted or stored, and anyone can check the binding from the chain alone. A second property comes free: nobody holds a secp256k1 key for a child's address, so a child **cannot sign a `delegate` transaction**. It cannot create grandchildren, even though the contract would allow depth 8.

The code is `childAgentAddress` in `packages/core/src/team.ts` and `PolicyGate.registerChild` in `apps/gateway/src/policy.ts`.

## Grants on chain

**The task grant.** Right after `openEscrowTask`, the owner calls `recordGrant` (`recordTaskGrant` in `packages/core/src/team.ts`):

- capabilities as version keys, `keccak256(abi.encode(id, version))`, sorted;
- budget, per-call cap and call limit as chosen in the console;
- expiry equal to the escrow task's.

PolicyManager refuses a grant larger than the escrow, or one naming a version that CapabilityRegistry does not list as usable. Versions that are not published are left out of the on-chain grant, and the console says which. The owner's window for this step admits TaskEscrow and PolicyManager only.

**Child grants.** The lead calls `delegate` from its own account, through its own window (TaskEscrow and PolicyManager). Each child grant binds:

- the task;
- the child's key-committed address;
- one capability version;
- a budget and a per-call cap equal to one call's price;
- one call;
- an expiry of at most an hour, never past the lead's.

PolicyManager enforces the bounds: all children together stay within the lead's budget; no higher per-call cap, call count or expiry; capabilities must be a subset of the parent's.

**The escalation check.** In every run, the lead also tries to give an extra helper agent one QOR more than it has left, with every capability. PolicyManager refuses it with `ExceedsParentBudget(requested, available)`. By default the attempt is simulated against the live contract, which costs nothing; with `TEAM_ESCALATION=send` it is mined, so the refusal has a transaction (it reverts and bills about 0.0125 QOR). Mission Control and the deck mark it as a check the team runs on purpose.

## What the gateway checks on every paid call

`PolicyGate.admit` in `apps/gateway/src/policy.ts` runs these checks in order:

1. **Who is calling.** The caller must be the task's agent (the lead) or a child admitted for this task. The owner's signed grant still applies to everyone: its capabilities and its expiry.
2. **Fast refusals,** from the child grant read at admission: past its expiry, a capability outside its grant, a price above its per-call cap.
3. **On chain.** `PolicyManager.authorizes(grant, agent, versionKey, price)`. This is false once the grant or any ancestor is revoked, the grant has expired or the escrow task has closed. The refusal names the cause (revoked, expired, closed, capability, cap).
4. **Atomic reservation** (`apps/gateway/src/budget.ts`). The price, and one call, are reserved at once under every bound on the caller's path:
   - the caller's own allowance: its grant's budget minus what it delegated, and its call limit;
   - its grant's whole budget;
   - each ancestor's budget (a grant's subtree never spends more than the grant);
   - the owner's call limit for the task.

   The check and the reservation are one synchronous step with no `await` in between. Concurrent calls, from one child or from the whole team, are therefore serialized: the call that would overspend is refused before anything runs upstream. A failed call releases its reservation; a served, receipted call keeps it.
5. If PolicyManager cannot be read, the call is refused with 503. The gateway never guesses.

TaskEscrow still caps the money on chain: per call, in total, and only for the task's agent (`charge` checks `msg.sender == task.agent`). That is why the lead, not the children, settles the receipts.

## The spreadsheet

- **Upload.** The New task form takes one `.csv` or `.xlsx` file of at most 1 MB. The control API and the hosted function check its name, size and content before any money moves: a workbook must be a zip, and a CSV must be UTF-8 text. They also require the analysis service to be ticked.
- **Local control.** The task record keeps only the name, size and SHA-256 hash. The bytes stay in memory until the agent process starts. They are then written to a private temporary file (mode 0600), whose path is passed to the agent, and the file is deleted when the run ends.
- **Hosted.** The bytes arrive in the task's request and go straight to the team.
- **Inside the team,** only the analysis agent's `data.analyze` call carries the file. The lead's model prompt holds the name and size only.
- **The analysis program** (`apps/agent/src/analysis.ts`) is one fixed Python program run in code mode (blueprint 6.4). It finds the revenue, price, units, time and category columns by name, and returns aggregates only: up to three tables, three PNG charts, headline numbers and the average price per category. It runs inside the gateway's isolated runtime: no network, no secrets, an import allowlist, and a fresh container or microVM per call.
- **The hand-off.** `forPresentation()` drops the capability's five-row raw sample before anything reaches the presentation agent. A test sends unique row ids through and checks that none reaches the presentation agent, the deck or the report.

## data.analyze in the gateway

The steps from `docs/sandbox.md`, done:

- **Manifest.** `data.analyze@1.0.0` is listed in `apps/gateway/src/capabilities.ts` with the same fields as `DATA_ANALYZE_MANIFEST`; a test checks they agree. Its `allowedDestinations` is empty and it has `x402: false`.
- **Dependency.** `GatewayDeps.dataAnalyze`, dispatched in `serve()`.
- **Error mapping** (`apps/gateway/src/analyze.ts`): bad input 400, a refused analysis 422, no sandbox 503. A refused call does not consume budget.
- **Local:** Docker with the `qorax-sandbox-python` image (`apps/gateway/src/team-deps.ts`). Without a backend, the capability answers 503; nothing ever runs unsandboxed.
- **Hosted:** Vercel Sandbox. `apps/hosted/src/vercel.ts` runs each request inside an `AsyncLocalStorage` holding its `x-vercel-oidc-token` (`oidc.ts`), and the runtime reads the token of the request it serves.
- **Hosted bundle.** `build-vercel.mjs` takes `@vercel/sandbox` from its CommonJS build. Bundled from its ES build, it made esbuild wrap the zod copy it shares with the MCP SDK, and the function then failed at load with "is not a constructor". With the CommonJS build, the bundle loads and `GET /api/status` answers with `data.analyze` in the catalog. This was checked by loading the built function locally; it has not been deployed.
- **On chain:** published in CapabilityRegistry under the gateway's identity. Its artifact hash covers `packages/sandbox/src/data-analyze.ts`, `packages/sandbox/src/analyze-py.ts` and `apps/gateway/src/analyze.ts` (`scripts/lib/gateway-manifests.ts`), its runtime profile is `isolated-no-network`, and its permission is `sandbox.exec`. Change any of these files and 1.0.0 no longer describes the code: bump the version and publish again.

The three earlier capabilities keep version 1.0.0: their pinned files (`provider.ts`, `research.ts`, `model.ts`) were not changed. `pnpm registry:publish` confirmed that their on-chain manifests still match.

## Planning and the deck

- **Planning.** With `model.claude` granted and an Anthropic key on the gateway, the lead asks Claude for the plan (`apps/agent/src/lead.ts`): competitors, one task per role, deck title and angle. It is one paid, receipted call under the lead's own grant. Otherwise the lead uses a fixed team plan, and the plan, Mission Control, the deck and the report all say "scripted plan" and why.
- **The deck** (`presentation.ts`, `team-slides.ts`) has:
  - competitor prices with their sources;
  - where the market sits;
  - your sales headlines;
  - your average price per plan against the market;
  - the sandbox's PNG charts, one slide each;
  - a native PowerPoint bar chart of your prices next to the competitors';
  - the main analysis table;
  - the team and its grants;
  - the blocked actions.

  The recommendation compares your realised average prices with published list prices, and says so.

## Mission Control

`apps/web/src/AgentGraph.tsx` draws the lead and its children from the run's `team` events. For each agent it shows:

- status;
- key-committed address and key fingerprint;
- grant hash, linked to its `recordGrant` or `delegate` transaction;
- capabilities;
- calls against its limit;
- refusals;
- receipts against budget, and how much is settled;
- what data it received and what it produced.

The lead's card also shows how much it delegated. Under the agents come the plan with each step's status, and every blocked action: who refused it (gateway, PolicyManager or TaskEscrow), the reason and a transaction link where there is one.

The New task form gets a spreadsheet field (`Spreadsheet.tsx`), which ticks the analysis service.

## Running it

```bash
pnpm sandbox:build-image          # once: the analysis sandbox image
pnpm dev                          # gateway, control API, console
```

In the console, pick a spreadsheet (try `apps/agent/fixtures/sample-sales-fictional.csv`, a made-up company), tick the services and approve.

From the command line, with a task already funded and its grant recorded:

```bash
pnpm agent run "<goal>" --grant <task grant hash> --spreadsheet apps/agent/fixtures/sample-sales-fictional.csv \
  [--escalation off|simulate|send] [--revoke-check]
```

| Setting | Where | What |
|---|---|---|
| `GRANT_HASH` | `apps/agent/.env` | default for `--grant` |
| `TEAM_ESCALATION` | `apps/agent/.env`, or the root `.env` (the control API passes it to the agent) | `off`, `simulate` (default) or `send` |
| `TEAM_REVOKE_CHECK` | same | `1`: after the work, the lead revokes the research agent's grant and its next call is shown refused |
| `REQUIRE_POLICY_GRANT` | `apps/gateway/.env` | `1`: refuse tasks without an on-chain grant |
| `QORAX_SANDBOX_*`, `VERCEL_*` | `apps/gateway/.env` | the analysis sandbox (`docs/sandbox.md`) |

## Tests

| Suite | What it shows |
|---|---|
| `apps/gateway/src/team.test.ts` (11 tests) | Delegated children against an in-memory PolicyManager with the contract's rules, hashes and error names: <br>• the owner's grant must name its own task's root grant<br>• revoking the root stops the lead<br>• a child is admitted only with the key its grant commits to, and only for its capability<br>• a stolen grant or a spoofed address is refused<br>• **a child budget above what the parent has left** reverts (`ExceedsParentBudget`) and the gateway admits nothing<br>• **an expired child** is refused, and cannot join late<br>• **a revoked child** is refused while its sibling carries on, and every child stops once the root is revoked<br>• **concurrent overspend**: 5 parallel calls against a 2-call budget give exactly 2 successes, and the sandbox runs only 2<br>• the lead and a child together stay within the root grant<br>• the owner's call limit counts the whole team<br>• a failed call gives its budget back |
| `contracts/test/AgentTeam.ts` (3 tests, Hardhat) | The same gateway against the **real** PolicyManager and TaskEscrow:<br>• escalation, out-of-parent capability, a never-recorded grant, an out-of-grant capability, a one-call budget, a concurrent burst, a revoked child, an expired child and a closed task are all refused<br>• the lead's simulation decodes the contract's error |
| `apps/gateway/src/analyze.test.ts` (3 tests) | `data.analyze` manifest parity, a granted call with a receipt, 503 without a sandbox, 400/422/503 mapping |
| `apps/agent/src/team.test.ts` (5 tests) | The whole team through the real gateway:<br>• three children with distinct keys and grants, 1 QOR delegated<br>• the three refusals (escalation, raw-data probe, revoked child)<br>• the spreadsheet only in the analysis agent's requests, and no raw row past it<br>• every receipt settled by the lead<br>• a deck with the PNG charts and a native chart<br>• Claude planning with the lead's own receipt<br>• no role staffed beyond the budget<br>• upload checks |
| `apps/agent/src/presentation.test.ts` (3 tests) | Market position, deck slides and recommendation, price units |
| `apps/control/src/team.test.ts` (2 tests) | Spreadsheet only to the agent run, metadata only in the record, the grant and team recorded; bad uploads refused |
| `apps/hosted/src/oidc.test.ts` (2 tests) | Each request's OIDC token visible only to its own work; Vercel Sandbox chosen inside a Vercel Function, no fallback |
| `packages/core/src/team.test.ts` (3 tests) | The key commitment, child identities, root grant terms |

## Testnet evidence (qorechain-diana, 1 December 2026, UTC)

Everything below ran for real from this branch. The flow was: local gateway (Docker sandbox, live Tavily research) → local control API → console request with the fictional spreadsheet → agent process. There was no Anthropic key, so the team used the scripted plan.

**data.analyze@1.0.0 published** (owner window [`C743F111…`](https://explore.qore.network/tx/C743F1113310738ED3C2A09E00EACCB1AD2CB76865026C7B44F9C3BF44CFEC4F)): [`0x2b1002fd…`](https://explore.qore.network/tx/0x2b1002fd7ff4fda62553aa48460653fbe8df9eab6f8b9629a27605bcb923b903), 1,139,000 gas, manifest hash `0x243f3ff0…e2d097`. Re-read from the chain and verified.

**One team run**, task `0xeaa9877c…261d1904`, 2 QOR budget, 1 QOR per call, 10 calls:

| Step | Who | Transaction | Gas |
|---|---|---|---|
| Window: TaskEscrow + PolicyManager only | owner | [`A827CED8…`](https://explore.qore.network/tx/A827CED8DF786D4C31190840776303F1E89F560C28CD99A838B80486FF59634C) | 0.12 QOR fee |
| Deposit 2 QOR (`openTask`) | owner | [`0x297748b1…`](https://explore.qore.network/tx/0x297748b1cd8ad3753c7aea9f85fcdabc8f995cd7eca0920b08c1f3bbac677712) | 167,612 |
| Task grant `0x16cebbbd…` (`recordGrant`) | owner | [`0x394858ad…`](https://explore.qore.network/tx/0x394858adbb951a2af5359a3c760ddbaf31d68d07d0e81a8c78085e6527295cbc) | 441,866 |
| Lead window: PolicyManager + TaskEscrow only | lead | [`85D05A24…`](https://explore.qore.network/tx/85D05A2489811A9EF9A75C39E1442B252BEBF4CAFB0D254402D8E7CE53986E34) | 0.12 QOR fee |
| Research agent grant `0xc7eff05d…` (0.5 QOR, 1 call, key `ba2d65e3…`) | lead | [`0x05de1de1…`](https://explore.qore.network/tx/0x05de1de1439c199758cfd03e4eeb279a0cfead6a17fd040c3be2551d18cffcc3) | 466,958 |
| Analysis agent grant `0xe14fab78…` (0.25 QOR, key `0860de1f…`) | lead | [`0x9b49af39…`](https://explore.qore.network/tx/0x9b49af39de873194113ef7ebb167de0ea562358fadfddbe6fe6e3cbdacd05925) | 437,692 |
| Presentation agent grant `0x7c5ce1ab…` (0.25 QOR, key `a7fd7486…`) | lead | [`0xa6a7749a…`](https://explore.qore.network/tx/0xa6a7749abec46b8b2f2bdb073d2a7b3af797f84dab960780cc3d8ab6c8c2d6a9) | 435,225 |
| **Escalation refused**: a helper with 2 QOR when 1 QOR was left, `ExceedsParentBudget(2e18, 1e18)` | lead | [`0x52cbe615…`](https://explore.qore.network/tx/0x52cbe615f6dca0b46522940e1b51db4f245a28a63e6ad5ca06c57c5cc21b88b4) (status reverted) | 111,536 |
| **Revocation**: the lead revokes the research agent's grant; its next call is refused by the gateway, which reads `authorizes` = false | lead | [`0x1bec25cd…`](https://explore.qore.network/tx/0x1bec25cdb57b43d6d6708fbfe5071d2f828f30f78f62a8bb1f19832e77d8642e) | 33,108 |
| `data.analyze` receipt settled (the analysis agent's call) | lead | [`0x22679de4…`](https://explore.qore.network/tx/0x22679de40909b390ebcb0c76459d38aba740a7e8fa6a2335ad98bc4bd152de45) | 274,873 |
| `research.competitors` receipt settled | lead | [`0x54ac6d34…`](https://explore.qore.network/tx/0x54ac6d347b28896b9fffbcee2721a05adca1741afbbc447741cd802e34ed3ad6) | 257,749 |
| `docs.outline` receipt settled | lead | [`0xd18601f3…`](https://explore.qore.network/tx/0xd18601f3fa1923cf0934465b91962ea30d282c52b53ae9a1ac6d33d1d778edf5) | 257,893 |
| Close window | owner | [`91F52E22…`](https://explore.qore.network/tx/91F52E226F498BE0F49B1AB89A35952B3908765E65A107C5F7694F016E302C58) | 0.12 QOR fee |
| Task closed, 1 QOR refunded | owner | [`0xb90fac62…`](https://explore.qore.network/tx/0xb90fac6258503ba036c3a9ec118847442061cd669bed5b8acc10ea7211abda76) | 38,843 |

**Off chain, in the same run:**

- The gateway admitted each child by its key commitment.
- The presentation agent's request for `data.analyze` (the raw spreadsheet) was refused by the gateway: not in its grant.
- The analysis ran in a fresh Docker container in 1.9 s: 81 rows in, 3 tables and 3 charts out, no raw row past the analysis agent.
- The deck has 16 slides, including the 3 sandbox PNG charts and a native PowerPoint chart.

**Afterwards, from the chain.** The escrow task is closed, with 1 QOR spent and the rest refunded. The root grant shows 1 QOR delegated. The research grant shows `revoked = true`. Every grant reads `isActive = false`, because the task closed.

**Cost.** Gas price was 112.5 gwei throughout.

| Account | Spent | Breakdown |
|---|---|---|
| Owner | 0.561 QOR in fees | publish 0.248 (window and transaction); team run 0.313 (two windows, deposit, grant, close) |
| Owner, to the provider | 1.0 QOR | from the escrow, to `PROVIDER_ADDRESS`, the project's own provider account |
| Agent | 0.376 QOR | window 0.12, three delegations 0.151, the mined escalation 0.0125, the revocation 0.0037, three settlements 0.089 |

## Limits and what is not done

- **Not run live:**
  - **Hosted (Vercel).** The hosted function's team flow and its Vercel Sandbox path are built and unit-tested, but not deployed or run: this work changed no Vercel settings.
  - **Claude planning.** Tested with a stand-in model; the gateway used has no Anthropic key.
- **Children live in the lead's process.** They have separate keys, separate grants and separate gateway identities, but not separate operating-system processes. Their secret keys exist only in memory for one run.
- **Reservations are in memory.** A gateway restart forgets them. TaskEscrow's on-chain caps still hold, and a restarted gateway also forgets the delegations, so children must join again.
- **Revoked budget stays reserved.** Budget delegated to a child stays reserved in PolicyManager even after the child is revoked (a property of the contract).
- **The deliberate checks are labelled.** The escalation, the raw-data request and the revocation are checks the team runs on purpose, and are marked as such everywhere.
- **The price comparison is approximate.** It sets your realised average price per seat against competitors' published entry prices. The deck says to compare like for like before acting.
- **A local Docker quirk.** On the build machine, `docker image inspect qorax-sandbox-python` failed even though the image was listed and runs. The live gateway therefore ran with `QORAX_SANDBOX_IMAGE` set to the image's sha256 id.
- **Larger decks.** With three charts the deck is about 380 KB, more than before. With sealed delivery on, it may exceed the 96 KiB on-chain limit for sealed files and go to the off-chain store, which is the designed fallback (docs/deliverables.md).
