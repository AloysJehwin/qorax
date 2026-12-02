/**
 * Judge the collected facts: invariants over TaskEscrow, the registries, PolicyManager
 * grants, live authorizations, the gateway's audit stream and the rollup watchtower.
 * Pure: no I/O, so every rule is unit-tested with made-up facts.
 */
import { evmToQor } from "@qorechain/sdk";
import { guardianChecks } from "./guardian.ts";
import { versionKey } from "@qorax/core";
import { Accounting, AccountingError } from "../../rollup/src/accounting.ts";
import type { Facts } from "./collect.ts";
import {
  SEVERITIES,
  type Area,
  type ChargeView,
  type Check,
  type EarningsView,
  type Evidence,
  type Finding,
  type GrantView,
  type SentinelReport,
  type Severity,
  type TaskView,
} from "./types.ts";

const WEI_PER_UQOR = 1_000_000_000_000n;
const lower = (s: string) => s.toLowerCase();
const short = (s: string, n = 6) => (s.length > 2 * n + 2 ? `${s.slice(0, n + 2)}…${s.slice(-n)}` : s);
export const qor = (wei: bigint) => `${Number(wei / WEI_PER_UQOR) / 1e6} QOR`;

export function analyze(f: Facts, opts: { startedAt?: number } = {}): SentinelReport {
  const findings: Finding[] = [];
  const checks: Check[] = [];
  const ex = f.net.explorer;
  const txUrl = (h: string) => `${ex}/tx/${h}`;
  const addrUrl = (a: string) => `${ex}/address/${a}`;
  const add = (severity: Severity, area: Area, id: string, title: string, detail: string, evidence: Evidence[] = []) =>
    findings.push({ id: `${area}:${id}`, severity, area, title, detail, evidence });
  const check = (area: Area, name: string, ok: boolean, detail: string) => checks.push({ area, name, ok, detail });

  // ================================================================ receipts and TaskEscrow
  const { opened, approved, charges, closed, states, signatures } = f.escrow;
  const byTask = <T extends { taskId: string }>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) m.set(lower(x.taskId), [...(m.get(lower(x.taskId)) ?? []), x]);
    return m;
  };
  const chargesOf = byTask(charges);
  const approvedOf = byTask(approved);
  const closedOf = new Map(closed.map((c) => [lower(c.taskId), c]));
  const tasks: TaskView[] = [];
  let spentOk = 0;
  let capOk = 0;
  let providerOk = 0;
  let refundOk = 0;
  let refundsChecked = 0;
  let stateOk = 0;
  let statesChecked = 0;

  for (const o of opened) {
    const id = lower(o.taskId);
    const cs = chargesOf.get(id) ?? [];
    const spent = cs.reduce((a, c) => a + c.amount, 0n);
    const allowed = new Set((approvedOf.get(id) ?? []).map((a) => lower(a.provider)));
    const close = closedOf.get(id);
    const state = states[o.taskId] ?? states[id];
    const expired = Number(o.expiresAt) < f.head.time;
    const label = `task ${short(o.taskId)}`;

    if (spent <= o.budget) spentOk++;
    else add("critical", "receipts", `overspend:${id}`, `${label} spent more than its budget`, `Charged events sum to ${qor(spent)} against a deposit of ${qor(o.budget)}.`, cs.map((c) => ({ label: `charge ${short(c.receiptId)}`, url: txUrl(c.tx) })));

    const overCap = cs.filter((c) => c.amount > o.perCallCap);
    if (overCap.length === 0) capOk++;
    for (const c of overCap) add("critical", "receipts", `overcap:${lower(c.tx)}`, `${label}: a charge above the per-call cap`, `${qor(c.amount)} > cap ${qor(o.perCallCap)}.`, [{ label: "charge", url: txUrl(c.tx) }]);

    const stranger = cs.filter((c) => !allowed.has(lower(c.provider)));
    if (stranger.length === 0) providerOk++;
    for (const c of stranger)
      add("critical", "receipts", `provider:${lower(c.tx)}`, `${label}: paid a provider the owner did not approve`, `${c.provider} is not among the task's ProviderApproved events.`, [{ label: "charge", url: txUrl(c.tx) }, { label: "provider", url: addrUrl(c.provider) }]);

    if (close) {
      refundsChecked++;
      const expected = o.budget - spent;
      if (close.refund === expected) refundOk++;
      else add("high", "receipts", `refund:${id}`, `${label}: refund does not match`, `TaskClosed refunded ${qor(close.refund)}; budget ${qor(o.budget)} minus charges ${qor(spent)} is ${qor(expected)}.`, [{ label: "close", url: txUrl(close.tx) }]);
    }
    if (state) {
      statesChecked++;
      const remainingOk = state.closed ? state.budget === 0n : state.budget === o.budget - spent;
      if (state.spent === spent && remainingOk && state.closed === Boolean(close)) stateOk++;
      else
        add("high", "receipts", `state:${id}`, `${label}: contract state disagrees with its events`, `tasks() says spent ${qor(state.spent)}, left ${qor(state.budget)}, closed ${state.closed}; events say spent ${qor(spent)}, closed ${Boolean(close)}.`, [{ label: "opened", url: txUrl(o.tx) }]);
    }
    const remaining = close ? 0n : o.budget - spent;
    if (!close && expired && remaining > 0n) {
      add("low", "authorizations", `idle:${id}`, `${label} expired with ${qor(remaining)} still in escrow`, "Anyone can call close() now; the refund always goes to the owner. Close it from the Security Center.", [{ label: "opened", url: txUrl(o.tx) }]);
    }
    tasks.push({
      taskId: o.taskId,
      owner: o.owner,
      agent: o.agent,
      gateway: o.gateway,
      budgetWei: o.budget.toString(),
      perCallWei: o.perCallCap.toString(),
      spentWei: spent.toString(),
      remainingWei: remaining.toString(),
      charges: cs.length,
      expiresAt: Number(o.expiresAt),
      closed: Boolean(close),
      ...(close ? { refundWei: close.refund.toString(), closedTx: close.tx } : {}),
      openedTx: o.tx,
      expired,
    });
  }
  const n = opened.length;
  check("receipts", "spent ≤ budget for every task", spentOk === n, `${spentOk}/${n} tasks`);
  check("receipts", "every charge ≤ the per-call cap", capOk === n, `${capOk}/${n} tasks`);
  check("receipts", "every charge paid an approved provider", providerOk === n, `${providerOk}/${n} tasks`);
  check("receipts", "close refund = budget − charges", refundOk === refundsChecked, `${refundOk}/${refundsChecked} closed tasks`);
  check("receipts", "contract state matches its events", stateOk === statesChecked, `${stateOk}/${statesChecked} tasks read`);

  // Orphan charges: a Charged event whose TaskOpened is outside the scanned range.
  const openedIds = new Set(opened.map((o) => lower(o.taskId)));
  const orphans = charges.filter((c) => !openedIds.has(lower(c.taskId)));
  if (orphans.length) f.notes.push(`${orphans.length} charge(s) belong to tasks opened before the scanned range; their budgets were not checked`);

  // A receipt id is paid once, across TaskEscrow, ReceiptRegistry and the rollup.
  const seen = new Map<string, string>();
  let dupes = 0;
  for (const c of charges) {
    const k = lower(c.receiptId);
    if (seen.has(k)) {
      dupes++;
      add("critical", "receipts", `double:${k}`, `receipt ${short(c.receiptId)} settled twice in TaskEscrow`, "TaskEscrow should refuse this (ReceiptAlreadySettled).", [{ label: "first", url: txUrl(seen.get(k)!) }, { label: "second", url: txUrl(c.tx) }]);
    }
    seen.set(k, c.tx);
  }
  let crossVenue = 0;
  for (const a of f.policy.anchors) {
    if (a.settledInEscrow) {
      crossVenue++;
      add("high", "receipts", `venue:${lower(a.receiptId)}`, `receipt ${short(a.receiptId)} is anchored in ReceiptRegistry and settled in TaskEscrow`, "One receipt backs two payment records. ReceiptRegistry refuses an id TaskEscrow already settled, but TaskEscrow cannot see an earlier anchor.", [{ label: "anchor", url: txUrl(a.tx) }, ...(seen.has(lower(a.receiptId)) ? [{ label: "charge", url: txUrl(seen.get(lower(a.receiptId))!) }] : [])]);
    }
  }
  const anchored = new Set(f.policy.anchors.map((a) => lower(a.receiptId)));
  for (const l of f.rollupLinks) {
    const k = lower(l.receiptId.startsWith("0x") ? l.receiptId : `0x${l.receiptId}`);
    if (seen.has(k) || anchored.has(k)) {
      crossVenue++;
      add("high", "receipts", `rollup:${k}`, `receipt ${short(k)} is paid on the rollup and on L1`, `The rollup's accounting (${l.source}) links it to task ${short(l.taskId)}.`, seen.has(k) ? [{ label: "L1 charge", url: txUrl(seen.get(k)!) }] : []);
    }
  }
  check("receipts", "each receipt paid once across TaskEscrow, ReceiptRegistry and the rollup", dupes === 0 && crossVenue === 0, `${charges.length} charges, ${f.policy.anchors.length} anchors, ${f.rollupLinks.length} rollup links`);

  // Replay every charge through the rollup's accounting rule (one venue per task, paid once, within budget).
  const book = new Accounting();
  const toUqor = (w: bigint) => w / WEI_PER_UQOR;
  for (const o of opened) {
    try {
      book.openTask({ taskId: o.taskId, venue: "escrow", perCallUqor: toUqor(o.perCallCap), budgetUqor: toUqor(o.budget), providers: (approvedOf.get(lower(o.taskId)) ?? []).map((a) => a.provider) });
    } catch (e) {
      add("high", "receipts", `book-open:${lower(o.taskId)}`, `accounting refused task ${short(o.taskId)}`, (e as Error).message);
    }
  }
  let bookErrors = 0;
  for (const c of charges.filter((x) => openedIds.has(lower(x.taskId)))) {
    try {
      book.reserve({ taskId: c.taskId, receiptId: c.receiptId, venue: "escrow", provider: c.provider, amountUqor: toUqor(c.amount) });
      book.markPosted(c.receiptId, { l1Tx: c.tx });
    } catch (e) {
      if (!(e instanceof AccountingError)) throw e;
      bookErrors++;
      add("high", "receipts", `book:${lower(c.tx)}`, "a charge breaks the accounting rule", e.message, [{ label: "charge", url: txUrl(c.tx) }]);
    }
  }
  const violations = book.violations();
  for (const v of violations) add("high", "receipts", `book-violation:${v}`, "accounting invariant broken", v);
  check("receipts", "every charge replays through @qorax/rollup's accounting rule", bookErrors === 0 && violations.length === 0, `${charges.length - orphans.length} charges replayed`);

  // Off-chain re-verification of the gateway's ML-DSA-87 signature in each charge's calldata.
  const sig = { checked: 0, verified: 0, failed: 0, skipped: 0 };
  const chargeViews: ChargeView[] = charges.map((c) => {
    const v = signatures[c.tx];
    if (!v || v.verdict === "unchecked") sig.skipped++;
    else {
      sig.checked++;
      if (v.verdict === "verified") sig.verified++;
      else {
        sig.failed++;
        add("high", "receipts", `sig:${lower(c.tx)}`, `charge ${short(c.tx)}: gateway signature fails off-chain re-verification`, `${v.reason}. TaskEscrow accepted it with pqcVerify; either the gateway rotated its key since, or the contract was fooled.`, [{ label: "charge", url: txUrl(c.tx) }]);
      }
    }
    return {
      taskId: c.taskId,
      receiptId: c.receiptId,
      provider: c.provider,
      amountWei: c.amount.toString(),
      block: c.block.toString(),
      tx: c.tx,
      signature: !v ? "unchecked" : v.verdict,
    };
  });
  check("receipts", "gateway ML-DSA-87 signatures re-verified off chain", sig.failed === 0, `${sig.verified} verified, ${sig.failed} failed, ${sig.skipped} not checked this scan`);

  // Signed receipts the agent saved.
  const local = { files: f.escrow.local.length, verified: 0, failed: 0, settled: 0 };
  for (const r of f.escrow.local) {
    if (r.signature === "verified") local.verified++;
    if (r.signature === "failed") {
      local.failed++;
      add("high", "receipts", `local:${r.file}`, `saved receipt ${short(r.receiptId)} has a bad gateway signature`, `${r.file} was edited after the gateway signed it (amount, provider or task changed). TaskEscrow would refuse it with BadReceiptSignature.`);
    }
    if (seen.has(lower(r.receiptId))) local.settled++;
  }
  if (local.files) check("receipts", "saved receipts carry a valid gateway signature", local.failed === 0, `${local.verified}/${local.files} verified, ${local.settled} settled`);

  const chargeTxs = new Set(charges.map((c) => lower(c.tx)));
  let unseen = 0;
  for (const s of f.escrow.reported) {
    if (!chargeTxs.has(lower(s.txHash))) {
      unseen++;
      add(f.scan.complete ? "high" : "low", "receipts", `reported:${lower(s.txHash)}`, `control reports a settlement the chain does not show`, `Task ${short(s.taskId)} lists ${s.capability} settled in ${short(s.txHash)}, but no Charged event in the scanned range has that transaction.`, [{ label: "claimed tx", url: txUrl(s.txHash) }]);
    }
  }
  if (f.escrow.reported.length) check("receipts", "control's recorded settlements exist on chain", unseen === 0, `${f.escrow.reported.length - unseen}/${f.escrow.reported.length} found`);

  // ================================================================ registry
  const caps = f.registry.capabilities;
  for (const c of caps) {
    const name = `${c.capabilityId}@${c.version}`;
    if (!c.storedBytesMatch) add("critical", "registry", `bytes:${name}`, `${name}: stored manifest bytes do not hash to the stored hash`, "The registry's own record is inconsistent; do not trust this version.");
    if (c.codeMatches === false && c.status !== "revoked")
      add("high", "registry", `code:${name}`, `${name}: the gateway code here no longer matches the published artifact hash`, `On chain: ${short(c.artifactHash ?? "", 8)}. The capability's source files changed since it was published, so version ${c.version} no longer describes what runs. Publish a new version (pnpm registry:publish after bumping it in capabilities.ts).`);
    if (c.status === "deprecated") add("low", "registry", `deprecated:${name}`, `${name} is deprecated`, "Still usable, but the provider flagged it.");
  }
  check("registry", "stored manifest bytes hash to the stored hash", caps.every((c) => c.storedBytesMatch), `${caps.length} versions`);
  const compared = caps.filter((c) => c.codeMatches !== undefined);
  if (compared.length) check("registry", "published artifact hashes match the gateway code here", compared.every((c) => c.codeMatches), `${compared.filter((c) => c.codeMatches).length}/${compared.length} versions`);
  for (const i of f.registry.identities) {
    if (i.revoked) {
      const live = caps.filter((c) => c.providerAgentId === i.agentId && c.status !== "revoked");
      add(live.length ? "high" : "medium", "registry", `identity-revoked:${i.agentId}`, `identity #${i.agentId} (${short(i.qorAddress, 8)}) is revoked`, live.length ? `${live.length} of its capability versions are now unusable.` : "No capability depends on it.");
    }
    if (i.keyMatches === false) add("medium", "registry", `key:${i.agentId}`, `identity #${i.agentId}: ML-DSA-87 key rotated since registration`, "Its mldsaKeyRef no longer matches the key on chain; CapabilityRegistry refuses its publishes until refreshKeyRef.");
  }
  for (const e of f.registry.events) {
    const name = `${String(e.args.capabilityId ?? "")}${e.args.version ? `@${String(e.args.version)}` : ""}`;
    const ev = [{ label: e.name, url: txUrl(e.tx) }];
    if (e.name === "CapabilityPublished") add("info", "registry", `published:${lower(e.tx)}`, `new version published: ${name}`, `price ${qor(e.args.priceWei as bigint)}, manifest ${short(String(e.args.manifestHash), 8)}`, ev);
    else if (e.name === "VersionRevoked") add("medium", "registry", `revoked:${lower(e.tx)}`, "a capability version was revoked", `reason: ${String(e.args.reason ?? "")}`, ev);
    else if (e.name === "VersionDeprecated") add("low", "registry", `deprecation:${lower(e.tx)}`, "a capability version was deprecated", `reason: ${String(e.args.reason ?? "")}`, ev);
    else if (e.name === "IdentityRevoked") add("medium", "registry", `idrevoked:${lower(e.tx)}`, `identity #${String(e.args.agentId)} revoked`, "", ev);
  }

  // ================================================================ policy
  const vkStatus = new Map(caps.map((c) => [lower(versionKey(c.capabilityId, c.version)), c]));
  const grants: GrantView[] = [];
  let lateActivity = 0;
  // A grant authorizes at a moment if it was recorded, neither it nor any ancestor was revoked
  // yet, and it had not expired (PolicyManager.isActive, evaluated in the past).
  const byHash = new Map(f.policy.grants.map((g) => [lower(g.grantHash), g]));
  const liveAt = (g: (typeof f.policy.grants)[number], at: { block?: bigint; time?: number }): boolean => {
    if (at.block !== undefined && g.recordedBlock > at.block) return false;
    if (at.time !== undefined && at.time > g.expiresAt) return false;
    for (let x: typeof g | undefined = g, depth = 0; x && depth < 10; x = byHash.get(lower(x.parent)), depth++) {
      if (at.block !== undefined && x.revokedBlock !== undefined && x.revokedBlock <= at.block) return false;
      if (at.time !== undefined && x.revokedAt !== undefined && x.revokedAt <= at.time) return false;
    }
    return true;
  };
  const grantsOf = new Map<string, typeof f.policy.grants>();
  for (const g of f.policy.grants) grantsOf.set(lower(g.taskId), [...(grantsOf.get(lower(g.taskId)) ?? []), g]);
  // Chain: a charge on a granted task while none of its grants authorized anything. TaskEscrow
  // does not consult PolicyManager, so only a watcher sees this.
  for (const [task, gs] of grantsOf) {
    for (const c of chargesOf.get(task) ?? []) {
      if (c.block < gs.reduce((m, g) => (g.recordedBlock < m ? g.recordedBlock : m), c.block + 1n)) continue; // charged before any grant existed
      const time = f.escrow.chargeTimes[c.tx];
      if (gs.some((g) => liveAt(g, { block: c.block, time }))) continue;
      lateActivity++;
      const revoked = gs.filter((g) => g.revokedBlock !== undefined && g.revokedBlock <= c.block);
      add("high", "policy", `unauthorized-charge:${lower(c.tx)}`, `task ${short(c.taskId)} was charged while none of its ${gs.length} grant(s) was active`, `${revoked.length ? `Revoked at block ${revoked.map((g) => g.revokedBlock).join(", ")}` : "Expired"}; charged at block ${c.block}. TaskEscrow does not consult PolicyManager, so revoking a grant must be followed by closing the task.`, [{ label: "charge", url: txUrl(c.tx) }, ...gs.slice(0, 2).map((g) => ({ label: `grant ${short(g.grantHash, 4)}`, url: txUrl(g.recordedTx) }))]);
    }
  }
  // Gateway: a call served for an agent whose every grant on that task was revoked or expired.
  for (const e of f.gateway.events.filter((x) => x.kind === "invoke" && x.taskId && x.actor)) {
    const mine = (grantsOf.get(lower(e.taskId!)) ?? []).filter((g) => lower(evmToQor(g.agent)) === lower(e.actor!));
    const time = Date.parse(e.at) / 1000;
    if (!mine.length || mine.some((g) => liveAt(g, { time }))) continue;
    lateActivity++;
    add("high", "policy", `gateway-after:${e.id}:${lower(e.taskId!)}`, `the gateway served ${short(e.actor!, 8)} after its grant was ${mine.some((g) => g.revoked) ? "revoked" : "expired"}`, `${e.at}: ${e.message}`, mine.slice(0, 2).map((g) => ({ label: `grant ${short(g.grantHash, 4)}`, url: txUrl(g.recordedTx) })));
  }
  for (const g of f.policy.grants) {
    const label = `grant ${short(g.grantHash)}`;
    const unusable = g.capabilities.filter((vk) => vkStatus.get(lower(vk))?.status === "revoked");
    if (g.active && unusable.length) add("medium", "policy", `grant-revoked-cap:${g.grantHash}`, `${label} still names a revoked capability version`, `${unusable.length} version(s) revoked in CapabilityRegistry; new sessions with them are refused.`, [{ label: "grant", url: txUrl(g.recordedTx) }]);
    grants.push({
      grantHash: g.grantHash,
      taskId: g.taskId,
      agent: g.agent,
      issuer: g.issuer,
      parent: g.parent,
      depth: g.depth,
      revoked: g.revoked,
      active: g.active,
      expiresAt: g.expiresAt,
      budgetWei: g.budget.toString(),
      perCallWei: g.perCallCap.toString(),
      maxCalls: g.maxCalls,
      capabilities: g.capabilities.map((vk) => {
        const c = vkStatus.get(lower(vk));
        return c ? `${c.capabilityId}@${c.version}` : short(vk, 8);
      }),
      recordedTx: g.recordedTx,
      ...(g.revokedTx ? { revokedTx: g.revokedTx } : {}),
    });
  }
  check("policy", "no activity under revoked or expired grants", lateActivity === 0, `${f.policy.grants.length} grants watched`);

  // ================================================================ authorizations
  for (const w of f.auth.windows) {
    if (!w.live) continue;
    if (w.allowedTargets.length === 0 && !w.nativeOnly) {
      add(w.role === "agent" ? "medium" : "low", "authorizations", `unscoped:${w.address}`, `the ${w.role}'s live EVM window is not scoped to any contract`, `${w.remainingTxs} transactions and ${Number(w.remainingValueUqor) / 1e6} QOR left for ${w.remainingBlocks} blocks, to any target.`, [{ label: w.address, url: addrUrl(w.address) }]);
    }
  }
  for (const l of f.auth.links) {
    if (l.active && l.perTxUqor === undefined) add("high", "authorizations", `nolimit:${l.pubkeyHex}`, "a linked agent key has no spending rule", `Key ${short(l.pubkeyHex, 8)} on ${short(l.owner, 8)} can spend without a per-payment or daily limit.`);
    if (l.active && l.permissions.some((p) => p !== "send")) add("low", "authorizations", `perms:${l.pubkeyHex}`, "a linked agent key may do more than send", `permissions: ${l.permissions.join(", ")}`);
  }
  for (const a of f.accounts) {
    if (a.role !== "provider" && a.pqcRegistered === false) add("medium", "authorizations", `nokey:${a.evm}`, `the ${a.role} account has no ML-DSA-87 key on chain`, "Its signed messages and receipts cannot be verified.", [{ label: a.qor, url: addrUrl(a.qor) }]);
  }
  const openTasks = tasks.filter((t) => !t.closed).length;
  const activeGrants = grants.filter((g) => g.active).length;
  const activeLinks = f.auth.links.filter((l) => l.active).length;
  const liveWindows = f.auth.windows.filter((w) => w.live).length;

  // ================================================================ gateway audit
  const counts: Record<string, number> = {};
  const groups: Record<string, typeof f.gateway.events> = { redacted: [], egress: [], vault: [], x402: [], refused: [] };
  for (const e of f.gateway.events) {
    counts[e.kind] = (counts[e.kind] ?? 0) + 1;
    if (e.kind === "redacted") groups.redacted!.push(e);
    else if (e.kind === "blocked") {
      if (/egress/i.test(e.message)) groups.egress!.push(e);
      else if (e.actor === "vault") groups.vault!.push(e);
      else if (e.actor === "x402") groups.x402!.push(e);
      else groups.refused!.push(e);
    }
  }
  const latest = (xs: typeof f.gateway.events) => xs.slice(-3).map((e) => ({ label: e.at, value: e.message }));
  const g = groups;
  if (g.redacted!.length) add("medium", "gateway", "redacted", `a tool response tried to leak credentials (${g.redacted!.length}×)`, "The gateway removed them before the agent saw the result. Check the provider.", latest(g.redacted!));
  if (g.egress!.length) add("medium", "gateway", "egress", `outbound requests blocked by the egress guard (${g.egress!.length}×)`, "SSRF, metadata or off-allowlist destinations.", latest(g.egress!));
  if (g.vault!.length) add("medium", "gateway", "vault", `the vault refused a credential (${g.vault!.length}×)`, "A key was requested outside its scope (capability, host or expiry).", latest(g.vault!));
  if (g.x402!.length) add("low", "gateway", "x402", `x402 payments refused (${g.x402!.length}×)`, "Replays, wrong amounts or bad envelopes.", latest(g.x402!));
  if (g.refused!.length) add("low", "gateway", "refused", `requests refused by the gateway (${g.refused!.length}×)`, "Calls outside a grant, replayed envelopes, strangers or exhausted call limits.", latest(g.refused!));
  counts.refusals = (counts.blocked ?? 0);
  counts.egressBlocks = g.egress!.length;

  // ================================================================ rollup
  for (const a of f.rollup.audits) {
    const bad = Object.entries(a.verdicts).filter(([v]) => v !== "valid").reduce((s, [, n]) => s + n, 0);
    if (bad) add("high", "rollup", `audit:${a.rollupId}:${a.checkedAt}`, `watchtower: ${bad} batch(es) of ${a.rollupId} not valid`, `Verdicts at ${a.checkedAt}: ${JSON.stringify(a.verdicts)}. Challenge while the window is open (pnpm rollup audit ${a.rollupId} --challenge).`);
  }
  if (f.rollup.demo?.violations.length) add("high", "rollup", "demo-violations", "rollup accounting invariants broken in the last run", f.rollup.demo.violations.join("; "));
  if (f.rollup.frauds.length) add("info", "rollup", "history-frauds", `watchtower re-judged ${f.rollup.frauds.length} invalid batch(es) in other teams' rollups`, "All were challenged and rejected on chain by other watchtowers; ours reached the same verdict from L1 data.", f.rollup.frauds.slice(0, 4).map((x) => ({ label: `${x.rollupId} submitted`, url: x.submitted })));
  check("rollup", "watchtower audits: every batch valid", f.rollup.audits.every((a) => Object.keys(a.verdicts).every((v) => v === "valid")), `${f.rollup.audits.length} audit file(s); mode ${f.rollup.mode}`);

  // ================================================================ earnings
  const providers = [...new Set([...charges.map((c) => lower(c.provider)), ...f.x402.map((x) => lower(x.provider))])];
  const earnings: EarningsView[] = providers.map((p) => {
    const mine = charges.filter((c) => lower(c.provider) === p);
    const byPrice: Record<string, number> = {};
    for (const c of mine) byPrice[qor(c.amount)] = (byPrice[qor(c.amount)] ?? 0) + 1;
    const x = f.x402.find((y) => lower(y.provider) === p);
    return {
      provider: mine[0]?.provider ?? x?.provider ?? p,
      escrow: { count: mine.length, totalWei: mine.reduce((a, c) => a + c.amount, 0n).toString(), byPrice },
      x402: {
        count: x?.payments.length ?? 0,
        totalWei: (x?.payments ?? []).reduce((a, y) => a + BigInt(y.amountWei), 0n).toString(),
        payments: x?.payments ?? [],
        source: x?.source ?? "not read",
      },
    };
  });

  // ================================================================ Liquidity Guardian and the QoreAgent L2
  if (f.guardian) guardianChecks(f.guardian, ex, add, check);

  // ================================================================ report
  const order = (s: Severity) => SEVERITIES.indexOf(s);
  findings.sort((a, b) => order(a.severity) - order(b.severity));
  const summary = Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((x) => x.severity === s).length])) as Record<Severity, number>;
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    tookMs: opts.startedAt ? Date.now() - opts.startedAt : 0,
    network: { name: f.net.name, chainId: f.net.chainId, evmChainId: f.net.evmChainId, explorer: ex },
    contracts: { escrow: f.escrowAddress, registries: f.registries ? { ...f.registries } : null },
    scanned: { fromBlock: f.scan.from.toString(), toBlock: f.scan.to.toString(), chunks: f.scan.chunks, complete: f.scan.complete, rpcCalls: f.rpc.calls, rateLimited: f.rpc.rateLimited },
    summary: { ...summary, checks: checks.length, checksPassed: checks.filter((c) => c.ok).length },
    findings,
    checks,
    accounts: f.accounts,
    // Newest first (events arrive in block order).
    escrow: { tasks: tasks.reverse(), charges: chargeViews.reverse(), signatures: sig, localReceipts: local },
    registry: {
      capabilities: caps,
      identities: f.registry.identities,
      events: f.registry.events.map((e) => ({ name: e.name, detail: [e.args.capabilityId, e.args.version, e.args.agentId, e.args.reason].filter((x) => x !== undefined).map(String).join(" "), block: e.block.toString(), tx: e.tx })),
    },
    policy: { grants, anchors: f.policy.anchors.map((a) => ({ receiptId: a.receiptId, signer: a.signer, settledInEscrow: a.settledInEscrow, tx: a.tx })) },
    authorizations: { openTasks, activeGrants, activeLinks, liveWindows, links: f.auth.links, windows: f.auth.windows },
    gateway: { source: f.gateway.source, reachable: f.gateway.reachable, counts, events: f.gateway.events.slice(-50) },
    earnings,
    rollup: f.rollup,
    notes: f.notes,
  };
}
