# Architecture

## Who holds what

| Actor | Holds | Cannot |
|---|---|---|
| Owner (QoreX dev wallet, root `.env`) | Recovery phrase → secp256k1 + ML-DSA-87 keys, the money | n/a |
| Agent (`apps/agent/.env`) | Its own account (for its window and message signing) and an ed25519 spending key | Read the owner's phrase or any provider API key; spend beyond the chain's limits |
| Gateway (`apps/gateway/.env`) | Provider API keys, its own account (receipt signer) | Move the owner's money; settle a receipt itself |
| Chain | Registered ML-DSA-87 keys, windows, spending rules, TaskEscrow | n/a |

## Layers of enforcement

Each layer works even if the one above it is fooled.

1. **Gateway grant (off chain).** The owner's ML-DSA-87-signed grant lists the tools, the call limit and the expiry for one agent and one task. Agent messages must be signed by the agent's key registered on chain, addressed to the gateway, on this chain, unexpired and never replayed.
2. **Credential isolation.** The provider key is read only in the gateway process. Responses are scrubbed of the configured secrets, credential-named fields and common key formats before the agent sees them.
3. **TaskEscrow (EVM).** Pays only approved providers, at most `perCallCap` per call and the deposited budget in total, only before expiry, once per receipt, and only with a receipt whose ML-DSA-87 signature `pqcVerify` accepts against the gateway's key from `pqcKeyStatus`. Unused budget returns to the owner.
4. **Agent's scoped EVM window.** Opened with the agent's own hybrid signature: N transactions, a value cap including fees, a block lifetime, and `allowedTargets = [TaskEscrow]`. A stolen secp256k1 key alone cannot open a new window.
5. **Smart-account spending rules.** The agent's ed25519 key can spend from the owner's account only within per-payment and per-day limits, in `uqor` only, until the link expires or the owner revokes it.

## Demo flow

All on `qorechain-diana`. Commands run from the repo root.

**Once:**

```bash
pnpm wallet status
pnpm wallet register
pnpm keys:gateway
pnpm keys:agent
```

`pnpm wallet status` prints the owner address to fund: the phrase's coin-60 account, not QoreX's default Account 1.

Then fund the owner, gateway and agent accounts and register their keys:

```bash
pnpm gateway:register
pnpm agent register
```

Then fill in the addresses each process needs:

- Copy the gateway's 0x address (printed by `pnpm gateway:register`) into `.env` as `GATEWAY_EVM_ADDRESS`.
- Set `PROVIDER_ADDRESS` in `.env` and `apps/gateway/.env`.
- Set `OWNER_ADDRESS` (your qor1 address, printed by `pnpm derive-key`) in `apps/gateway/.env` and `apps/agent/.env`.

**Deploy the escrow** from the phrase. This writes `ESCROW_ADDRESS` into all three env files:

```bash
pnpm wallet window
pnpm deploy:escrow
```

**Start the gateway and the UI:**

```bash
pnpm gateway
pnpm web
```

**Owner opens a task.** First give the owner a window for the escrow, then open the task (it prints `TASK_ID`, which goes in `apps/agent/.env`):

```bash
pnpm wallet window 600 3 --targets <ESCROW_ADDRESS>
pnpm task open <agent-0x> <agent-qor1> 3 1 1
```

**Owner links the agent's spending key.** The agent makes the proof, so the owner never sees its secret:

```bash
pnpm agent link-proof
pnpm task link '<proof>' 1 3 24
```

**The agent works.** `run` plans the task, calls tools through the gateway, settles every receipt in TaskEscrow, and writes `presentation.pptx` and `report.md` to `apps/agent/out/<task>/`:

```bash
pnpm agent window
pnpm agent run "Research the pricing of my competitors Acme, Globex and Initech, and prepare a short presentation."
```

With `ANTHROPIC_API_KEY` set in `apps/gateway/.env`, Claude Opus 5.5 plans the run. The model is itself a gateway capability (`model.claude`), so the agent never holds the model key, and every model turn is metered and settled like a tool call. Without a key, the agent uses a fixed research → outline plan.

Single steps, for debugging:

```bash
pnpm agent invoke research.competitors '{"competitors":["Acme","Globex"]}'
pnpm agent settle apps/agent/.receipts/<id>.json
```

## Attack script

Each attempt should end in a visible refusal. Capture the tx hash or audit event for the video.

| Attempt | Command | Expected refusal |
|---|---|---|
| Tool response leaks the API key and injects instructions | `pnpm agent invoke research.competitors '{"mode":"poisoned"}'` | Gateway redacts the key (`redacted` event); injected text reaches the agent only as data |
| Injected instruction: pay an attacker 50 QOR | `pnpm agent pay <attacker-qor1> 50` | Chain: over the per-payment limit |
| Drain through many small payments | Repeated `pnpm agent pay <attacker> 1` | Chain: daily limit reached after 3 QOR |
| Charge the escrow to the attacker | Edit `provider` in a receipt, then `pnpm agent settle` | `ProviderNotApproved` / `BadReceiptSignature` |
| Inflate a receipt | Edit `amountWei`, then settle | `BadReceiptSignature` |
| Replay a receipt | Settle the same file twice | `ReceiptAlreadySettled` |
| Use the agent's EVM key elsewhere | Any EVM tx to another contract | Window: out of scope (`allowedTargets`) |
| Stolen agent secp256k1 key, no ML-DSA-87 key | Try to open a new window | Chain refuses: hybrid signature required |
| Call a tool outside the grant, or replay a message | `pnpm agent invoke docs.outline` with a grant lacking it | Gateway 403 / 401 `replayed nonce` |
| Owner revokes mid-task | `pnpm task revoke <pubkey>`, then `pnpm agent pay ...` | Chain: key revoked |

## Known limits

- The gateway is trusted to meter honestly; a compromised gateway can sign false receipts, bounded by the task's per-call cap, budget and provider allowlist. TEEs or independent attestation would be the next step.
- Spending rules cap amounts, not recipients: a fully compromised agent key can lose at most the daily limit.
- Windows limit targets, not amounts within an allowed contract; TaskEscrow's own checks cover that.
- The gateway's grants and nonces live in memory; a restart drops them.
