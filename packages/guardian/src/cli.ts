/**
 * guardian: run the Liquidity Guardian from the command line, with the same runner and ports
 * as POST /api/guardian/sessions. Events go to stdout and to the control API's history file,
 * so the console shows the run.
 *
 *   pnpm guardian session [--minutes 10] [--tick 5] [--probe off|simulate|mine] [--max-trades 2]
 *                         [--risk-every 12] [--gateway http://127.0.0.1:8787] [--sequencer http://127.0.0.1:8790]
 *                         [--vault 0x...] [--json]
 *   pnpm guardian prep [--data-budget 0.42] [--session-window]
 *                                             OWNER: --data-budget re-sets the vault's mandate with a new data
 *                                             budget (everything else unchanged); --session-window opens one
 *                                             owner window for the whole session (vault, rollup, escrow,
 *                                             DeliverableData, pool and tokens), instead of one per step
 *   pnpm guardian status                      mandates, positions and the latest decisions
 *
 * Signing commands take the shared testnet lock per transaction (QORAX_CHAIN_LOCK).
 */
import { resolve } from "node:path";
import { getAddress, parseEther, type Address } from "viem";
import {
  AGENT_ENV,
  GATEWAY_ENV,
  OWNER_ENV,
  accountFromEnv,
  defiClient,
  deliveryAddresses,
  formatE8,
  l2RollupAddress,
  loadEnv,
  openWindow,
  qorToUqor,
  qoreNetwork,
  readEnvValue,
  txUrl,
  windowStatus,
} from "@qorax/core";
import { withChainLock } from "../../../apps/rollup/src/chain-lock.ts";
import { GuardianHistory } from "./history.ts";
import { liveGuardianPorts } from "./live.ts";
import { runSession } from "./runner.ts";
import type { GuardianEvent } from "./types.ts";
import { GuardianViews } from "./views.ts";

const root = resolve(import.meta.dirname, "../../..");
loadEnv(resolve(root, ".env"));
const net = qoreNetwork();
const args = process.argv.slice(2);
const flag = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const need = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`set ${k} in the root .env`);
  return v;
};
const owner = () => accountFromEnv(OWNER_ENV);
const agent = () => accountFromEnv(AGENT_ENV, { AGENT_MNEMONIC: process.env.AGENT_MNEMONIC ?? readEnvValue(resolve(root, "apps/agent/.env"), "AGENT_MNEMONIC") });
const gatewayAccount = () => accountFromEnv(GATEWAY_ENV, { GATEWAY_MNEMONIC: process.env.GATEWAY_MNEMONIC ?? readEnvValue(resolve(root, "apps/gateway/.env"), "GATEWAY_MNEMONIC") });
const historyFile = resolve(root, process.env.GUARDIAN_HISTORY_FILE?.trim() || "apps/control/data/guardian.json");

const short = (s: string) => `${s.slice(0, 10)}…`;
function human(e: GuardianEvent): string {
  switch (e.type) {
    case "setup":
      return `setup    ${e.step}: ${e.detail}${e.url ? `  ${e.url}` : ""}`;
    case "tick":
      return `tick ${String(e.seq).padStart(3)} oracle ${e.price.toFixed(2)} pool ${e.poolPrice?.toFixed(2)} (${e.deviationBps} bps) ${e.verified ? "sig ok" : "SIG BAD"} paid L2 ${short(e.l2ReceiptId ?? "")}`;
    case "snapshot":
      return "";
    case "analysis":
      return `analyst  ${e.recommendation}: ${e.reason}; vol ${e.volatilityBps} bps, data ${e.dataSpentQor}/${e.dataBudgetQor} QOR${e.risk ? `; risk ${e.risk.ok ? `ok (${e.risk.backend}) ${JSON.stringify(e.risk.result)}` : `n/a: ${e.risk.note}`}` : ""}`;
    case "decision":
      return `decision [${e.agent}] ${e.action}: ${e.summary}${e.url ? `  ${e.url}` : ""}`;
    case "trade":
      return `TRADE    ${e.kind} ${e.url} gas ${e.gasUsed} (${e.costQor} QOR)`;
    case "refusal":
      return `REFUSAL  ${e.source}${e.probe ? " (probe)" : ""}: ${e.reason} — ${e.plain}${e.url ? `  ${e.url}` : ""}`;
    case "l2batch":
      return `L2 batch #${e.index} ${e.status} payments ${e.payments ?? "?"} (ours ${e.sessionPayments}) fee ${e.feeWei ?? "?"} ${e.url ?? ""}`;
    case "sealed":
      return `SEALED   token #${e.tokenId} ${e.url}  data ${e.dataUrl ?? "-"}`;
    case "error":
      return `error    ${e.stage}: ${e.message}`;
    case "done":
      return `done     ${JSON.stringify(e.summary)}`;
  }
}

async function session(): Promise<void> {
  const [own, ag, gw] = await Promise.all([owner(), agent(), gatewayAccount()]);
  const gatewayUrl = flag("--gateway") ?? process.env.GATEWAY_URL?.trim() ?? "http://127.0.0.1:8787";
  const sequencerUrl = flag("--sequencer") ?? process.env.L2_SEQUENCER_URL?.trim() ?? "http://127.0.0.1:8790";
  const ports = liveGuardianPorts({
    net,
    owner: own,
    agent: ag,
    ownerMnemonic: process.env.QORE_MNEMONIC,
    ...(process.env.OWNER_MLKEM_PUBLIC_KEY?.trim() ? { ownerKemPublicKey: process.env.OWNER_MLKEM_PUBLIC_KEY.trim() } : {}),
    gatewayUrl,
    gatewayEvm: getAddress(process.env.GATEWAY_EVM_ADDRESS?.trim() || gw.evm),
    provider: getAddress(need("PROVIDER_ADDRESS")),
    escrow: getAddress(need("ESCROW_ADDRESS")),
    sequencerUrl,
    ...(process.env.L2_ADMIN_TOKEN?.trim() ? { l2AdminToken: process.env.L2_ADMIN_TOKEN.trim() } : {}),
    ...(flag("--vault") ? { vault: getAddress(flag("--vault")!) } : {}),
    ...(flag("--max-topup") ? { maxTopUpWei: parseEther(flag("--max-topup")!) } : {}),
    ...(args.includes("--no-seal") ? { sealReport: false } : {}),
    ...(args.includes("--no-risk") ? { risk: false } : {}),
    log: (s) => console.error(`  · ${s}`),
  });
  // --no-history: the parent (the control API) records the events it relays.
  const history = new GuardianHistory(args.includes("--no-history") ? undefined : historyFile);
  const known = new GuardianHistory(historyFile);
  const vault = await ports.vaultAddress();
  const views = new GuardianViews(ports.dc, getAddress(own.evm), (v, since) => known.dataSpentWei(v, since));
  const since = await views.mandateSince(vault);
  const ctrl = new AbortController();
  process.on("SIGINT", () => {
    console.error("stopping: last tick, then the L2 flush and the sealed report (Ctrl-C again to quit now)");
    if (ctrl.signal.aborted) process.exit(130);
    ctrl.abort();
  });
  const json = args.includes("--json");
  const probe = (flag("--probe") ?? "simulate") as "off" | "simulate" | "mine";
  const summary = await runSession(
    ports,
    {
      ...(flag("--session-id") ? { sessionId: flag("--session-id") } : {}),
      minutes: Number(flag("--minutes") ?? 10),
      tickSeconds: Number(flag("--tick") ?? 5),
      probe,
      maxTrades: Number(flag("--max-trades") ?? 2),
      riskEvery: Number(flag("--risk-every") ?? 12),
      cooldownTicks: Number(flag("--cooldown") ?? 6),
      dataSpentWei: known.dataSpentWei(vault, since),
      ...(flag("--rebalance-bps") ? { thresholds: { rebalanceBps: Number(flag("--rebalance-bps")) } } : {}),
      ...(flag("--probe-at") ? { probeAtTick: Number(flag("--probe-at")) } : {}),
    },
    (e) => {
      history.record(e);
      if (json) console.log(JSON.stringify(e));
      else {
        const line = human(e);
        if (line) console.log(`${new Date(e.at).toISOString().slice(11, 19)} ${line}`);
      }
    },
    ctrl.signal,
  );
  history.flushNow();
  if (!json) console.log(`\nsession ${summary.sessionId}: ${summary.ticks} ticks, ${summary.paidCalls} paid L2 calls, ${summary.trades} trades, ${summary.refusals} refusals, batches ${summary.l2Batches.join(", ") || "-"}`);
}

async function prep(): Promise<void> {
  const budget = flag("--data-budget");
  // --session-window: one owner window for the whole session (the vault, the rollup's deposit and
  // batches, the session's TaskEscrow task, DeliverableData, and the pool and tokens for the
  // simulated market bot), so the session does not pay 0.12 QOR for a window per step.
  const sessionWindow = args.includes("--session-window");
  if (!budget && !sessionWindow) throw new Error("Use: pnpm guardian prep [--data-budget <QOR>] [--session-window]");
  const own = await owner();
  const dc = defiClient(net);
  const vault = flag("--vault") ? getAddress(flag("--vault")!) : (await dc.vaultsOf(getAddress(own.evm)))[0];
  if (!vault) throw new Error("the owner has no vault");
  const v = await dc.readVault(vault);
  const m = v.mandate;
  if (budget) console.log(`vault ${vault}: data budget ${Number(m.dataBudgetWei) / 1e18} QOR -> ${budget} QOR (everything else unchanged)`);
  const delivery = deliveryAddresses(net);
  const rollup = l2RollupAddress(net);
  const targets: Address[] = sessionWindow
    ? [vault, ...(rollup ? [rollup] : []), getAddress(need("ESCROW_ADDRESS")), ...(delivery?.data ? [delivery.data] : []), dc.addresses.amm, dc.addresses.qeth, dc.addresses.qusd]
    : [vault];
  await withChainLock(async () => {
    const w = await windowStatus(net, own.cosmos);
    const allowed = new Set(w.allowedTargets.map((t) => t.toLowerCase()));
    const ok = w.live && !w.nativeOnly && w.remainingTxs >= (sessionWindow ? 20n : 1n) && w.remainingBlocks > 600n && (allowed.size === 0 || targets.every((t) => allowed.has(t.toLowerCase())));
    if (!ok) {
      const r = await openWindow(net, own, sessionWindow ? { blocks: 2_400, maxTxs: 40, maxValueUqor: qorToUqor("4"), allowedTargets: targets } : { blocks: 300, maxTxs: 1, maxValueUqor: qorToUqor("0.3"), allowedTargets: [vault] });
      if (r.code !== 0) throw new Error(`the chain refused the owner's window: ${r.rawLog}`);
      console.log(`owner window (${targets.length} targets, ${sessionWindow ? 40 : 1} txs): ${txUrl(net, r.transactionHash)}`);
      for (let i = 0; i < 20 && !(await windowStatus(net, own.cosmos)).live; i++) await new Promise((r2) => setTimeout(r2, 1500));
    }
    if (!budget) return;
    const tx = await dc.setMandate(own, vault, { ...m, pair: m.pair, dataBudgetWei: parseEther(budget) }, v.pools as Address[]);
    console.log(`setMandate: ${tx.url} (gas ${tx.gasUsed})`);
  }, process.env.QORAX_CHAIN_LOCK?.trim());
}

async function status(): Promise<void> {
  const own = await owner();
  const history = new GuardianHistory(historyFile);
  const views = new GuardianViews(defiClient(net), getAddress(own.evm), (v, since) => history.dataSpentWei(v, since));
  console.log(JSON.stringify({ mandates: await views.mandates(), positions: await views.positions(), decisions: history.decisions(10), sessions: history.sessions().slice(0, 3) }, null, 2));
  const oracle = await defiClient(net).readOracle();
  console.log(`oracle ${formatE8(oracle.price)} round ${oracle.round} fresh ${oracle.fresh}`);
}

const commands: Record<string, () => Promise<void>> = { session, prep, status };
const run = commands[args[0] ?? "status"];
if (!run) {
  console.error(`Use: pnpm guardian ${Object.keys(commands).join(" | ")}`);
  process.exit(1);
}
run().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
