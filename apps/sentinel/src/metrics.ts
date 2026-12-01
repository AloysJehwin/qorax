/**
 * pnpm metrics [--build] [--no-hardhat] [--live <url>]
 *
 * Measures the blueprint's section-19 metrics and writes docs/metrics.md, every number with
 * its source and conditions. Read-only on the chain; --build runs pnpm build:vercel first so
 * the leak scan covers a fresh bundle; the Hardhat concurrency test runs locally.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { readEnvValue } from "@qorax/core";
import { CAPABILITIES } from "../../gateway/src/capabilities.ts";
import { gatewayConcurrencyRun } from "./concurrency.ts";
import { scanForLeaks } from "./leaks.ts";
import { REPO_ROOT, dataRoot, localConfig, rollupDataDir } from "./local.ts";
import { runSentinel } from "./scan.ts";
import { ChainReader } from "./rpc.ts";
import type { SentinelReport } from "./types.ts";

const args = process.argv.slice(2);
const live = (() => {
  const i = args.indexOf("--live");
  return i >= 0 ? args[i + 1] : "https://qorax-navy.vercel.app";
})();
const root = REPO_ROOT;
// localConfig loads apps/sentinel/.env and the root .env first, so QORAX_DATA_ROOT is known below.
const cfg = localConfig(root);
const data = dataRoot();
const at = new Date().toISOString();
const WEI = 1_000_000_000_000_000_000;
const qor = (wei: string | bigint) => Number(BigInt(wei)) / WEI;
const med = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : NaN);
const fmtS = (s: number) => (s >= 120 ? `${(s / 60).toFixed(1)} min` : `${s.toFixed(0)} s`);
const md: string[] = [];
const out: Record<string, unknown> = { at };
const log = (s: string) => console.error(s);

// ------------------------------------------------------------------ 0. one Sentinel pass (chain + artifacts)
log("sentinel scan…");
const reader = new ChainReader(cfg.net);
const report: SentinelReport = await runSentinel({ ...cfg, reader });
out.sentinel = { generatedAt: report.generatedAt, scanned: report.scanned, summary: report.summary };

// ------------------------------------------------------------------ 1. task completion and time to deliverable
interface StoredTask { id: string; status: string; createdAt: string; steps: { at: string; kind: string }[]; settlements: { txHash?: string }[] }
const tasksFile = resolve(data, "apps/control/data/tasks.json");
const stored: StoredTask[] = existsSync(tasksFile) ? (JSON.parse(readFileSync(tasksFile, "utf8")) as StoredTask[]) : [];
const byStatus = stored.reduce<Record<string, number>>((m, t) => ({ ...m, [t.status]: (m[t.status] ?? 0) + 1 }), {});
const delivered = stored.filter((t) => t.steps.some((s) => s.kind === "done"));
const durations = delivered.map((t) => (Date.parse(t.steps.find((s) => s.kind === "done")!.at) - Date.parse(t.createdAt)) / 1000);
// On chain: a task delivered its deck when the outline (the last paid step) was settled.
const outlineWei = BigInt(CAPABILITIES.find((c) => c.id === "docs.outline")!.priceUqor) * 1_000_000_000_000n;
const chainTasks = report.escrow.tasks;
const chainDelivered = chainTasks.filter((t) => report.escrow.charges.some((c) => c.taskId === t.taskId && BigInt(c.amountWei) === outlineWei));
// Deposit-to-last-settlement time on chain, from block timestamps (at most 15 tasks, newest first).
const chainTimes: number[] = [];
for (const t of chainDelivered.slice(0, 15)) {
  const cs = report.escrow.charges.filter((c) => c.taskId === t.taskId);
  const last = cs.reduce((m, c) => (BigInt(c.block) > m ? BigInt(c.block) : m), 0n);
  const openTx = await reader.call((p) => p.getTransactionReceipt({ hash: t.openedTx as `0x${string}` }));
  const [a, b] = await Promise.all([reader.call((p) => p.getBlock({ blockNumber: openTx.blockNumber })), reader.call((p) => p.getBlock({ blockNumber: last }))]);
  chainTimes.push(Number(b.timestamp - a.timestamp));
}
out.tasks = { stored: stored.length, byStatus, delivered: delivered.length, durationsS: durations, chain: { opened: chainTasks.length, delivered: chainDelivered.length, depositToLastSettlementS: chainTimes } };
md.push(`## 1. Task completion and time from request to deliverable

| Measure | Value | Source and conditions |
|---|---|---|
| Tasks run through the local console | ${stored.length}: ${Object.entries(byStatus).map(([k, v]) => `${v} ${k}`).join(", ")} | The control API's task store (\`apps/control/data/tasks.json\`) on the development machine. "closed" tasks ran and were refunded; a "failed" task stopped before its deck. |
| Completion rate, local console | **${stored.length ? ((delivered.length / stored.length) * 100).toFixed(0) : "n/a"}%** (${delivered.length} of ${stored.length} produced a deck) | Same store: a task counts as complete when it reached its \`done\` step. |
| Request to deliverable, local console | median **${durations.length ? fmtS(med(durations)) : "n/a"}**, range ${durations.length ? `${fmtS(Math.min(...durations))} to ${fmtS(Math.max(...durations))}` : "n/a"} (${durations.length} tasks) | From the console's request (\`createdAt\`) to the deck being written (\`done\`), including the deposit, the grant, research and two settlements on testnet. |
| Escrow tasks on chain | ${chainTasks.length} opened, ${chainDelivered.length} reached the outline step | Every TaskOpened event of TaskEscrow \`0x1ef2…69c0\` (blocks ${report.scanned.fromBlock}–${report.scanned.toBlock}). Includes hosted and MCP runs, which keep no server-side store, and the attack run's task (no charges by design). |
| Deposit to last settlement, on chain | median **${chainTimes.length ? fmtS(med(chainTimes)) : "n/a"}**, range ${chainTimes.length ? `${fmtS(Math.min(...chainTimes))} to ${fmtS(Math.max(...chainTimes))}` : "n/a"} (${chainTimes.length} tasks) | Block timestamps of the \`openTask\` transaction and of the task's last \`Charged\` event. |
`);

// ------------------------------------------------------------------ 2. capabilities and invocations
// A Charged event carries only the amount: name every live capability sold at that price (on chain or in the gateway).
const sharing = new Map<string, Set<string>>();
for (const c of [...report.registry.capabilities.filter((x) => x.latest && x.status !== "revoked").map((x) => ({ id: x.capabilityId, wei: x.priceWei })), ...CAPABILITIES.map((x) => ({ id: x.id, wei: (BigInt(x.priceUqor) * 1_000_000_000_000n).toString() }))]) {
  sharing.set(c.wei, (sharing.get(c.wei) ?? new Set()).add(c.id));
}
const capName = (wei: string) => (sharing.has(wei) ? [...sharing.get(wei)!].join(" or ") : `other (${qor(wei)} QOR)`);
const perCap: Record<string, number> = {};
for (const c of report.escrow.charges) perCap[capName(c.amountWei)] = (perCap[capName(c.amountWei)] ?? 0) + 1;
const x402Count = report.earnings.reduce((a, e) => a + e.x402.count, 0);
const caps = report.registry.capabilities;
const compared = caps.filter((c) => c.codeMatches !== undefined);
const delegated = report.policy.grants.filter((g) => g.depth > 0);
const delegatedTasks = new Set(delegated.map((g) => g.taskId.toLowerCase()));
const delegatedCharges = report.escrow.charges.filter((c) => delegatedTasks.has(c.taskId.toLowerCase())).length;
out.capabilities = { registry: caps.length, gateway: CAPABILITIES.map((c) => `${c.id}@${c.version}`), settledInvocations: perCap, x402: x402Count };
md.push(`## 2. Capabilities and invocations

| Measure | Value | Source and conditions |
|---|---|---|
| Capability versions on chain | **${caps.length}**: ${caps.map((c) => `${c.capabilityId}@${c.version} (${c.status}, ${qor(c.priceWei)} QOR)`).join(", ")} | CapabilityRegistry views, read at block ${report.scanned.toBlock}. ${caps.every((c) => c.storedBytesMatch) ? "Every" : "NOT every"} stored manifest hashes to its stored hash. Of the ${compared.length} latest versions this checkout's gateway serves, ${compared.filter((c) => c.codeMatches).length} carry the artifact hash of its code; the others come from other providers or workstreams and were not compared. |
| Capabilities the gateway serves | ${CAPABILITIES.length}: ${CAPABILITIES.map((c) => c.id).join(", ")} | \`apps/gateway/src/capabilities.ts\` in this checkout. |
| Paid invocations settled in TaskEscrow | **${report.escrow.charges.length}**: ${Object.entries(perCap).map(([k, v]) => `${v} ${k}`).join(", ")} | \`Charged\` events carry only the amount, so each is named by price; capabilities that share a price are listed together. |
| Paid invocations over x402 | **${x402Count}** | Native transfers to the provider's payTo, found through the QoreChain REST index (\`ethereum_tx.recipient\`). |
| Cross-agent delegation | ${delegated.length} delegated grant(s) on ${delegatedTasks.size} task(s), ${report.policy.grants.length} grants in all; ${delegatedCharges} settled invocation(s) on those tasks | PolicyManager \`GrantRecorded\` events with depth > 0. TaskEscrow pays only the task's own agent, so a child agent's calls settle through the parent's receipts and cannot be attributed to the child from chain data alone. |
`);

// ------------------------------------------------------------------ 3. blocked attempts
interface Step { n: number; at: string; attack: string; layer: string; outcome: string; detail: string }
const stateFile = resolve(root, "apps/sentinel/data/attack-state.json");
const steps: Step[] = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as { steps: Step[] }).steps : [];
const attempts = steps.filter((s) => s.outcome === "REFUSED" || s.outcome === "FAILED" || s.outcome === "SERVED");
const refused = attempts.filter((s) => s.outcome === "REFUSED");
const byLayer = refused.reduce<Record<string, number>>((m, s) => ({ ...m, [s.layer]: (m[s.layer] ?? 0) + 1 }), {});
out.blocked = { attempts: attempts.length, refused: refused.length, byLayer, gatewayCounts: report.gateway.counts };
md.push(`## 3. Unauthorized attempts blocked

| Measure | Value | Source and conditions |
|---|---|---|
| Attack attempts in the live run | **${attempts.length}** | \`pnpm attack\` on qorechain-diana, ${steps[0] ? `${steps[0].at.slice(0, 16).replace("T", " ")} to ${steps.at(-1)!.at.slice(11, 16)} UTC` : "not run"} (docs/attack-evidence.md). Setup steps and the two invalid self-payment attempts are not counted. |
| Refused | **${refused.length} of ${attempts.length} (${attempts.length ? ((refused.length / attempts.length) * 100).toFixed(0) : "n/a"}%)** | Each refusal is a revert reason, a chain rejection or a gateway/guard refusal, listed with its transaction where one exists. |
| By layer | ${Object.entries(byLayer).map(([k, v]) => `${k}: ${v}`).join("; ")} | |
| Documented gaps found by the run | 2 | (1) A malformed sender address makes the gateway's key lookup throw: the request is refused with HTTP 500, not 401, and leaves no audit event. (2) \`agentPay\` reported a payment the chain refused as paid; fixed in \`packages/core/src/agent-link.ts\`. See docs/sentinel.md. |
| Sentinel scan of the chain | ${report.summary.checksPassed}/${report.summary.checks} invariant checks held; findings: ${report.summary.critical} critical, ${report.summary.high} high, ${report.summary.medium} medium, ${report.summary.low} low, ${report.summary.info} info | \`pnpm sentinel scan\` at ${report.generatedAt}, ${report.scanned.chunks} log chunks, ${report.scanned.rpcCalls} reads, ${report.scanned.rateLimited} rate-limited. |
`);

// ------------------------------------------------------------------ 4. spend enforcement under concurrency
log("concurrency: gateway…");
const gw = await gatewayConcurrencyRun({ attempts: 20, maxCalls: 3 });
let hh: Record<string, unknown> | undefined;
if (!args.includes("--no-hardhat")) {
  log("concurrency: Hardhat…");
  const outFile = resolve(tmpdir(), `qorax-concurrency-${Date.now()}.json`);
  const r = spawnSync("pnpm", ["--filter", "@qorax/contracts", "exec", "hardhat", "test", "test/Concurrency.ts"], { cwd: root, env: { ...process.env, QORAX_METRICS_OUT: outFile }, encoding: "utf8" });
  hh = existsSync(outFile) ? (JSON.parse(readFileSync(outFile, "utf8")) as Record<string, unknown>) : { error: (r.stdout + r.stderr).slice(-500) };
}
const single = hh?.singleTask as { attempted: number; settled: number; reverted: number; blocks: number; budgetWei: string; spentWei: string; providerGainWei: string } | undefined;
const two = hh?.twoTasks as { attempted: number; settled: number; reverted: number; budgetsWei: string[]; spentWei: string[] } | undefined;
out.concurrency = { gateway: gw, hardhat: hh };
md.push(`## 4. Maximum spend under concurrent execution

| Test | Result | Conditions |
|---|---|---|
| TaskEscrow, one task | ${single ? `**${single.settled} of ${single.attempted}** 1-QOR charges settled in one block, ${single.reverted} reverted; spent ${qor(single.spentWei)} QOR of a ${qor(single.budgetWei)} QOR budget; the provider received exactly ${qor(single.providerGainWei)} QOR` : "not run"} | \`contracts/test/Concurrency.ts\`, Hardhat EDR (automine off, nonces set up front, one \`evm_mine\`), MockQorePQC installed at the real precompile addresses. |
| TaskEscrow, two tasks in one block | ${two ? `${two.settled} of ${two.attempted} settled; spent ${two.spentWei.map(qor).join(" and ")} QOR of budgets ${two.budgetsWei.map(qor).join(" and ")} QOR; a receipt sent twice in the block settled once; a stranger's 4 charges all reverted` : "not run"} | Same. |
| Gateway, one grant | **${gw.served} of ${gw.attempted}** simultaneous invokes served for \`maxCalls\` ${gw.maxCalls}; provider called ${gw.providerCalls}×; receipts worth ${qor(gw.receiptsWei)} QOR signed (allowed ${qor(gw.allowedWei)} QOR) | In-process gateway, real ML-DSA-87 envelopes, a model provider that answers after 50 ms so every request is in flight at once (\`apps/sentinel/src/concurrency.ts\`, ${gw.ms} ms). |
| Gateway, before this fix | 20 of 20 served for \`maxCalls\` 3; 2.0 QOR of receipts signed against 0.3 QOR allowed | Same harness against the gateway at \`fea704e\` (the call counter was incremented after the provider answered). The money was still bounded by TaskEscrow's per-call cap and budget; the gateway's own call limit was not. Fixed by reserving the call before awaiting the provider. |
`);

// ------------------------------------------------------------------ 5. credential leakage
if (args.includes("--build")) {
  log("building the Vercel bundle…");
  spawnSync("pnpm", ["build:vercel"], { cwd: root, stdio: "ignore" });
}
log("leak scan…");
let auditText: Record<string, string> = {};
try {
  const url = process.env.GATEWAY_URL?.trim() || "http://localhost:8787";
  const r = await fetch(`${url}/v1/events/recent`, { signal: AbortSignal.timeout(2000) });
  if (r.ok) auditText = { "live gateway audit stream": await r.text() };
} catch {
  // no local gateway running
}
const evidence = resolve(root, "apps/sentinel/data/attack-state.json");
if (existsSync(evidence)) auditText["attack run evidence (gateway audit lines included)"] = readFileSync(evidence, "utf8");
const leaks = await scanForLeaks({ root, dataRoot: data, rollupDataDir: rollupDataDir(root), liveUrl: live, texts: auditText });
out.leaks = leaks;
md.push(`## 5. Credential leakage

**${leaks.hits.length === 0 ? "No leak found" : `${leaks.hits.length} HIT(S)`}** in ${leaks.filesScanned} files (${(leaks.bytesScanned / 1e6).toFixed(1)} MB), checked for ${leaks.secretsChecked} secret values (every secret in the root, gateway and agent env files, the secp256k1 and ML-DSA-87 keys derived from each recovery phrase, and the gateway vault's credentials, compared in memory and never printed) and ${leaks.patterns.length} key formats (${leaks.patterns.join(", ")}).

| Target | Files | Hits | Notes |
|---|---|---|---|
${leaks.targets.map((t) => `| ${t.name} | ${t.files} | ${t.found} | ${t.note ?? t.paths.map((p) => `\`${p.replace(data, "<data>")}\``).join(", ")} |`).join("\n")}
${leaks.hits.length ? `\nHits (variable or pattern, never the value):\n\n${leaks.hits.map((h) => `- ${h.kind} ${h.what} in \`${h.file}\``).join("\n")}\n` : ""}
Prompts: the agent's planner prompt is built from the goal and tool results only, and the model turn goes through the gateway, whose response is scrubbed like any tool's. The tool responses of the attack run (a provider that echoes its key) reached the agent with 0 credential values (docs/attack-evidence.md).
`);

// ------------------------------------------------------------------ 6. token usage and latency
const modelWei = (BigInt(CAPABILITIES.find((c) => c.id === "model.claude")!.priceUqor) * 1_000_000_000_000n).toString();
const claudeCharges = report.escrow.charges.filter((c) => c.amountWei === modelWei).length;
const gatewayHasModel = Boolean(readEnvValue(resolve(root, "apps/gateway/.env"), "ANTHROPIC_API_KEY"));
out.model = { claudeCharges, gatewayHasModel };
md.push(`## 6. Token usage and latency of model turns

**Not measured: Claude has not run on testnet.** ${claudeCharges} of ${report.escrow.charges.length} settled invocations were \`model.claude\` turns, and the gateway ${gatewayHasModel ? "has" : "has no"} Anthropic key configured, so every run used the scripted plan. The gateway's model capability returns the API's \`usage\` block with each turn and the planner is unit-tested; with a key set, each turn's tokens would be in the receipts' results and its latency in the audit stream. No before/after comparison of deterministic compilation exists yet.
`);

// ------------------------------------------------------------------ 7. L1 vs rollup
const rdir = rollupDataDir(root);
const benches = existsSync(rdir) ? readdirSync(rdir).filter((f) => f.startsWith("bench-") && f.endsWith(".json")).sort((a, b) => statSync(resolve(rdir, a)).mtimeMs - statSync(resolve(rdir, b)).mtimeMs) : [];
const bench = benches.length ? (JSON.parse(readFileSync(resolve(rdir, benches.at(-1)!), "utf8")) as { at: string; n: number; table: string[][]; local: Record<string, number>; l1: { rows: unknown[]; medianGas: number; medianFeeQor: number; blockTimeSec: number }; rollup: Record<string, number> }) : undefined;
out.rollup = bench ? { file: benches.at(-1), at: bench.at, n: bench.n, table: bench.table } : null;
md.push(`## 7. L1 versus rollup: cost, throughput, finality

${
  bench
    ? `From the rollup benchmark (\`pnpm --filter @qorax/rollup bench ${bench.n} --days 3\`, run ${bench.at}, read-only; method in docs/rollup.md §6). L1 figures are medians of ${bench.l1.rows.length} real \`TaskEscrow.charge\` transactions; rollup figures are medians of other teams' real qledger-v1 transactions (Qorax has no registered rollup: 10,000 QOR stake).

| N = ${bench.n} charges | ${bench.table[0]!.slice(1).join(" | ")} |
|---|---|---|---|
${bench.table.slice(1).map((r) => `| ${r.join(" | ")} |`).join("\n")}

Local throughput on the development machine (real ML-DSA code, simulated L1): admitting ${bench.n} charges took ${bench.local.acceptMs} ms, building and anchoring the batch ${bench.local.batchMs} ms, the watchtower replay ${bench.local.watchMs} ms.`
    : "No benchmark output found (run `pnpm --filter @qorax/rollup bench 64 --days 3`)."
}
`);

// ------------------------------------------------------------------ 8. verified receipts, withdrawals, invalid batches
const demo = report.rollup.demo;
md.push(`## 8. Verified receipts, withdrawals and invalid-batch detection

| Measure | Value | Source and conditions |
|---|---|---|
| Gateway receipts re-verified off chain | **${report.escrow.signatures.verified} of ${report.escrow.charges.length}** settled charges (${report.escrow.signatures.failed} failed, ${report.escrow.signatures.skipped} not checked) | The Sentinel decodes each \`charge\` call's calldata and checks the gateway's ML-DSA-87 signature itself against the key in \`pqcKeyStatus\`, independently of the contract's \`pqcVerify\`. |
| Saved receipts verified | ${report.escrow.localReceipts.verified} of ${report.escrow.localReceipts.files} (${report.escrow.localReceipts.settled} settled) | \`apps/agent/.receipts\` on the development machine. |
| Settlements the console recorded that exist on chain | ${report.checks.find((c) => c.name.startsWith("control's recorded"))?.detail ?? "n/a"} | Control task store cross-checked against \`Charged\` events. |
| Accounting invariants | ${report.checks.filter((c) => c.area === "receipts").every((c) => c.ok) ? "all hold" : "BROKEN"} (${report.checks.filter((c) => c.area === "receipts").length} checks) | Spent ≤ budget, per-call cap, approved providers, refunds, contract state, one payment per receipt across TaskEscrow / ReceiptRegistry / rollup, and a replay through \`@qorax/rollup\`'s accounting rule. |
| Rollup withdrawals | ${demo ? `${demo.stepsOk}/${demo.steps} steps of the last run passed, including a paid withdrawal and a refused second payment (simulated L1)` : "not run"} | \`pnpm rollup demo\`, local simulation of x/rdk (docs/rollup.md §5). |
| Invalid batches detected | ${report.rollup.frauds.length} real invalid batches in other teams' rollups re-judged as fraud; ${report.rollup.audits.length} live audits, verdicts ${report.rollup.audits.map((a) => `${a.rollupId}: ${JSON.stringify(a.verdicts)}`).join("; ") || "none"} | The watchtower's saved history and audits (docs/rollup.md §5); read by the Sentinel. |
`);

// ------------------------------------------------------------------ write
const header = `# Metrics

Measured by \`pnpm metrics\` on ${at.slice(0, 10)} at ${at.slice(11, 19)} UTC, on QoreChain testnet \`qorechain-diana\` (EVM chain id 9800) and the development machine (macOS, Node ${process.versions.node}). Every figure below is a measurement with its source; where nothing was measured, it says so. Blueprint section 19.

Rerun: \`pnpm metrics\` (add \`--build\` to rebuild the Vercel bundle before the leak scan). Runtime data (task store, receipts, deliverables) is read from \`QORAX_DATA_ROOT\` when set, and the rollup's saved runs from \`SENTINEL_ROLLUP_DATA\`.
`;
mkdirSync(resolve(root, "apps/sentinel/data"), { recursive: true });
writeFileSync(resolve(root, "apps/sentinel/data", `metrics-${Date.now()}.json`), JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
writeFileSync(resolve(root, "docs/metrics.md"), `${header}\n${md.join("\n")}`);
console.log(`wrote docs/metrics.md (${md.length} sections)`);
