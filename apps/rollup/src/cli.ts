/**
 * pnpm rollup <command>
 *
 *   demo [N]                 the whole flow on the LOCAL SIMULATION of x/rdk (no network, no funds)
 *   params                   live testnet rollup params and what registering would cost the owner (read-only)
 *   register [rollupId]      preflight on testnet; with --yes and enough funds, createRollup + bond (REAL, run under the chain lock)
 *   audit <rollupId> [...]   the watchtower against real testnet rollups, rebuilt from L1 data (read-only)
 *                            --challenge: also challenge a fraudulent batch with ROLLUP_WATCHER_MNEMONIC (REAL tx, under the lock)
 *   history <rollupId> [...] re-judge every batch ever submitted, rejected ones included, from L1 data (read-only)
 *   simulate [rollupId]      sign Qorax's rollup messages as the owner and have the node SIMULATE them (never broadcast)
 *   receipt <rollupId> <n>   build and verify the ML-DSA-87 settlement receipt of a real batch (read-only)
 *   status                   one JSON object for a console: registration gap, last demo, audits, frauds found
 *   rollups                  every rollup on the testnet (read-only)
 *   l2 <command>             the QoreAgent L2 (AgentRollup on the EVM lane): see l2-cli.ts
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bondRollupSubmitterMsg, buildSettlementReceipt, bytesToHex, createRdkClient, createRollupMsg, postRollupDataMsg, verifySettlementReceipt } from "@qorechain/rdk";
import { OWNER_ENV, accountFromEnv, assertTestnet, formatUqor, loadEnv, qoreNetwork } from "@qorax/core";
import { l2AccountFromSeed, payReceipt } from "./charges.ts";
import { runDemo } from "./demo.ts";
import { EthRdkWriter, RdkL1 } from "./rdk-l1.ts";
import { Watchtower } from "./watchtower.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const dataDir = resolve(here, "../data");
loadEnv(resolve(root, ".env"));

const big = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v);
function save(name: string, data: unknown): string {
  mkdirSync(dataDir, { recursive: true });
  const p = resolve(dataDir, name);
  writeFileSync(p, JSON.stringify(data, big, 2));
  return p;
}

async function registrationNeed(l1: RdkL1): Promise<{ stake: bigint; bond: bigint; deposits: bigint; fees: bigint; total: bigint }> {
  const p = await l1.params();
  const stake = BigInt(p.minStakeForRollup);
  const bond = BigInt(p.minSubmitterBond ?? "1000000000");
  const deposits = 2_000_000n; // the demo's deposits: at least 1 QOR each
  const fees = 2_000_000n; // ~20 hybrid txs at ~0.1 QOR
  return { stake, bond, deposits, fees, total: stake + bond + deposits + fees };
}

const cmds: Record<string, (args: string[]) => Promise<void>> = {
  async demo(args) {
    const n = Number(args.find((a) => /^\d+$/.test(a)) ?? 8);
    console.log(`QoreAgent rollup demo: LOCAL SIMULATION of QoreChain's x/rdk module (nothing is sent to any network)\n`);
    const r = await runDemo({ charges: n, log: (s) => console.log(s) });
    console.log(`\nledger: ${JSON.stringify(r.summary)}`);
    console.log(`invariants: ${r.violations.length === 0 ? "all hold" : r.violations.join("; ")}`);
    console.log(`slashing burned ${formatUqor(r.burnedUqor)} in total (creation burn + half the slashed bond)`);
    console.log(`evidence: ${save(`demo-${r.rollupId}.json`, r)}`);
    if (r.violations.length > 0 || r.steps.some((s) => !s.ok)) process.exitCode = 1;
  },

  async params() {
    const net = qoreNetwork();
    assertTestnet(net);
    const l1 = new RdkL1(net);
    const p = await l1.params();
    console.log(`x/rdk params on ${net.chainId} (live):`);
    console.log(`  rollup stake      ${formatUqor(p.minStakeForRollup)} (${Number(p.rollupCreationBurnRate) * 100}% burned at creation)`);
    console.log(`  submitter bond    ${formatUqor(p.minSubmitterBond ?? "0")}`);
    console.log(`  challenge window  ${p.defaultChallengeWindow} s`);
    console.log(`  posted data fee   ${p.postedDataFeePerByte} uqor/byte (at least 1 KiB billed per post)`);
    const need = await registrationNeed(l1);
    console.log(`registering Qorax's rollup needs about ${formatUqor(need.total)}`);
    try {
      const owner = await accountFromEnv(OWNER_ENV);
      const have = await l1.balance(owner.cosmos);
      console.log(`owner ${owner.cosmos} holds ${formatUqor(have)}: ${have >= need.total ? "enough" : `short by ${formatUqor(need.total - have)}`}`);
    } catch (e) {
      console.log(`(no owner wallet configured: ${(e as Error).message})`);
    }
  },

  async register(args) {
    const net = qoreNetwork();
    assertTestnet(net);
    const l1 = new RdkL1(net);
    const rollupId = args.find((a) => !a.startsWith("--")) ?? process.env.ROLLUP_ID ?? "qorax-pay-1";
    const owner = await accountFromEnv(OWNER_ENV);
    const need = await registrationNeed(l1);
    const have = await l1.balance(owner.cosmos);
    console.log(`register ${rollupId} (qledger-v1, based) from ${owner.cosmos}`);
    console.log(`  needs ${formatUqor(need.stake)} stake + ${formatUqor(need.bond)} bond + ~${formatUqor(need.deposits + need.fees)} deposits and fees = ${formatUqor(need.total)}`);
    console.log(`  owner holds ${formatUqor(have)}`);
    if (have < need.total) {
      console.log(`REFUSED before sending anything: short by ${formatUqor(need.total - have)}. The faucet gives 100 QOR/day; Workshop 4 says to ask the organisers for a larger testnet grant.`);
      process.exitCode = 2;
      return;
    }
    if (!args.includes("--yes")) {
      console.log("enough funds. Re-run with --yes (under the shared chain lock) to send createRollup and bondRollupSubmitter.");
      return;
    }
    // Signs as the owner's own (coin-60) account, which holds the funds; see EthRdkWriter.
    const w = new EthRdkWriter(owner, net);
    const created = await w.createRollup({ rollupId, stakeUqor: need.stake });
    console.log(`createRollup ${created.url}`);
    const bonded = await w.bondSubmitter(rollupId, need.bond);
    console.log(`bondRollupSubmitter ${bonded.url}`);
    console.log(`set ROLLUP_ID=${rollupId} in .env`);
  },

  /**
   * Check the real write path from the owner's own account WITHOUT broadcasting: sign
   * Qorax's messages and ask the node to simulate them. Nothing is sent or spent.
   */
  async simulate(args) {
    const net = qoreNetwork();
    assertTestnet(net);
    const target = args.find((a) => !a.startsWith("--")) ?? "coherence-diana";
    const owner = await accountFromEnv(OWNER_ENV);
    const w = new EthRdkWriter(owner, net);
    const l1 = new RdkL1(net);
    const p = await l1.params();
    const rollup = await l1.getRollup(target);
    console.log(`simulating (signed by ${owner.cosmos}, NOT broadcast) against ${target} (${rollup.sequencing}, ${rollup.executionVm}): anyone may post to a based rollup`);
    const payer = l2AccountFromSeed(randomBytes(32));
    const mk = () =>
      payReceipt(net.chainId, payer, 0n, {
        chainId: net.chainId,
        rollupId: target,
        taskId: bytesToHex(randomBytes(32)),
        receiptId: bytesToHex(randomBytes(32)),
        providerAccount: bytesToHex(randomBytes(32)),
        amountUqor: 10_000n,
        resultHash: bytesToHex(randomBytes(32)),
      });
    const rows = [];
    for (const k of [1, 4, 16]) {
      const msgs = Array.from({ length: k }, () => postRollupDataMsg({ poster: owner.cosmos, rollupId: target, data: mk() }));
      const sim = await w.simulate(msgs);
      const txFee = Math.ceil(sim.gasUsed * 1.3 * 0.15);
      const dataFee = k * 3783 * (p.postedDataFeePerByte ?? 10);
      rows.push({ k, gasUsed: sim.gasUsed, txBytes: sim.txBytes, txFeeUqor: txFee, dataFeeUqor: dataFee, perTransferUqor: (txFee + dataFee) / k });
      console.log(`  ${String(k).padStart(2)} transfer post(s) in one tx: ${sim.gasUsed} gas, ${sim.txBytes} tx bytes -> fee ${formatUqor(BigInt(txFee))} + posted-data ${formatUqor(BigInt(dataFee))} = ${formatUqor(BigInt(Math.round((txFee + dataFee) / k)))} per transfer`);
      await new Promise((r) => setTimeout(r, 400));
    }
    const refusals: Record<string, string> = {};
    for (const [name, msg] of [
      ["createRollup", createRollupMsg({ creator: owner.cosmos, rollupId: "qorax-pay-1", profile: "nft", vmType: "native", stakeAmount: p.minStakeForRollup, executionVm: "qledger-v1", sequencing: "based" })],
      ["bondRollupSubmitter", bondRollupSubmitterMsg({ submitter: owner.cosmos, rollupId: target, amount: p.minSubmitterBond ?? "1000000000" })],
    ] as const) {
      try {
        const s = await w.simulate([msg]);
        refusals[name] = `accepted in simulation (${s.gasUsed} gas)`;
      } catch (e) {
        refusals[name] = (e as Error).message;
      }
      console.log(`  ${name} from the owner: ${refusals[name]}`);
    }
    console.log(`  saved: ${save(`simulate-${Date.now()}.json`, { at: new Date().toISOString(), owner: owner.cosmos, target, rows, refusals })}`);
  },

  /** One JSON object for the console: registration gap, and the latest demo, audits and history checks on disk. */
  async status() {
    const net = qoreNetwork();
    const l1 = new RdkL1(net);
    const need = await registrationNeed(l1);
    let owner: { address: string; balanceUqor: string } | undefined;
    try {
      const o = await accountFromEnv(OWNER_ENV);
      owner = { address: o.cosmos, balanceUqor: String(await l1.balance(o.cosmos)) };
    } catch {
      owner = undefined;
    }
    const files = existsSync(dataDir) ? readdirSync(dataDir) : [];
    const latest = (prefix: string) =>
      files
        .filter((f) => f.startsWith(prefix) && f.endsWith(".json"))
        .map((f) => ({ f, t: statSync(resolve(dataDir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)
        .map((x) => JSON.parse(readFileSync(resolve(dataDir, x.f), "utf8")) as Record<string, unknown>);
    const demo = latest("demo-")[0];
    const out = {
      chain: net.chainId,
      rollupId: process.env.ROLLUP_ID || null,
      mode: process.env.ROLLUP_ID ? "testnet" : "simulated",
      registration: { needUqor: String(need.total), owner, registered: Boolean(process.env.ROLLUP_ID) },
      demo: demo && { rollupId: demo.rollupId, mode: demo.mode, charges: demo.charges, summary: demo.summary, violations: demo.violations, steps: (demo.steps as { step: string; ok: boolean; tx?: { hash: string } }[]).map((s) => ({ step: s.step, ok: s.ok, tx: s.tx?.hash })) },
      audits: latest("audit-").map((a) => ({
        rollupId: a.rollupId,
        checkedAt: a.checkedAt,
        verdicts: (a.reports as { verdict: string }[]).reduce<Record<string, number>>((m, r) => ({ ...m, [r.verdict]: (m[r.verdict] ?? 0) + 1 }), {}),
      })),
      history: latest("history-").map((h) => ({
        rollupId: h.rollupId,
        checkedAt: h.checkedAt,
        frauds: (h.history as { verdict: string; submission: { txHash: string }; upheldOnChain?: { txHash: string } }[])
          .filter((x) => x.verdict === "fraud")
          .map((x) => ({ submitted: `${net.explorer}/tx/${x.submission.txHash}`, upheld: x.upheldOnChain && `${net.explorer}/tx/${x.upheldOnChain.txHash}` })),
      })),
    };
    console.log(JSON.stringify(out, null, 2));
  },

  async rollups() {
    const l1 = new RdkL1(qoreNetwork());
    for (const r of await l1.rest.listRollups()) {
      console.log(`${r.rollupId.padEnd(26)} ${r.status.padEnd(8)} ${r.settlementMode.padEnd(11)} ${(r.executionVm || "-").padEnd(10)} ${(r.sequencing || "-").padEnd(6)} since ${r.createdHeight}`);
    }
  },

  async audit(args) {
    const net = qoreNetwork();
    assertTestnet(net);
    const l1 = new RdkL1(net);
    const ids = args.filter((a) => !a.startsWith("--"));
    if (ids.length === 0) throw new Error("audit <rollupId> [...]");
    let challenger;
    if (args.includes("--challenge")) {
      const m = process.env.ROLLUP_WATCHER_MNEMONIC;
      if (!m) throw new Error("--challenge needs ROLLUP_WATCHER_MNEMONIC (the watchtower's own testnet account)");
      challenger = new EthRdkWriter(await accountFromEnv({ mnemonic: "ROLLUP_WATCHER_MNEMONIC" }), net);
    }
    for (const id of ids) {
      const rollup = await l1.getRollup(id);
      if (rollup.executionVm !== "qledger-v1") {
        console.log(`${id}: ${rollup.settlementMode}/${rollup.executionVm || "no execution vm"}: not a qledger-v1 rollup, nothing to replay`);
        continue;
      }
      const inbox = await l1.getInbox(id);
      console.log(`\n${id}  (creator ${rollup.creator}, inbox head ${inbox.headSequence}, consumed ${inbox.consumedSequence}, window ${rollup.challengeWindowSec}s)`);
      const t0 = Date.now();
      const tower = new Watchtower({ chainId: net.chainId, rollupId: id, reader: l1, challenger, log: (s) => console.log(`  ${s}`) });
      const reports = await tower.scan();
      const ms = Date.now() - t0;
      const valid = reports.filter((r) => r.verdict === "valid").length;
      console.log(`  => ${valid}/${reports.length} batches replayed and matched from L1 data in ${(ms / 1000).toFixed(1)} s (testnet, read-only${challenger ? ", challenger armed" : ""})`);
      console.log(`  report: ${save(`audit-${id}.json`, { rollupId: id, checkedAt: new Date().toISOString(), height: await l1.height(), reports, ms })}`);
    }
  },

  async history(args) {
    const net = qoreNetwork();
    assertTestnet(net);
    const l1 = new RdkL1(net);
    for (const id of args.filter((a) => !a.startsWith("--"))) {
      const tower = new Watchtower({ chainId: net.chainId, rollupId: id, reader: l1 });
      const t0 = Date.now();
      const hist = await tower.auditHistory();
      console.log(`\n${id}: ${hist.length} batch submissions in L1 history (testnet, read-only)`);
      for (const h of hist) {
        const s = h.submission;
        const link = `${net.explorer}/tx/${s.txHash}`;
        let what: string = h.verdict.toUpperCase();
        if (h.verdict === "fraud") what += `: published …${s.stateRoot.slice(-12)}, replayed honest root …${h.honestRoot?.slice(-12)}; our fraud proof (${h.proofBytes} B) decides "fraud" locally: ${h.proofDecides}`;
        if (h.verdict === "valid" && !h.upheldOnChain) what += " (re-executes to its published root)";
        console.log(`  batch ${s.batchIndex} @${s.height} by ${s.submitter.slice(0, 14)}… ${s.anchored ? "anchored" : "unanchored"}: ${what}`);
        console.log(`    submitted ${link}`);
        if (h.upheldOnChain) console.log(`    chain upheld a challenge by ${h.upheldOnChain.challenger.slice(0, 14)}…: slashed ${formatUqor(h.upheldOnChain.slashedUqor)} (${formatUqor(h.upheldOnChain.rewardUqor)} reward) ${net.explorer}/tx/${h.upheldOnChain.txHash}`);
        if (h.detail) console.log(`    ${h.detail}`);
      }
      console.log(`  report: ${save(`history-${id}.json`, { rollupId: id, checkedAt: new Date().toISOString(), ms: Date.now() - t0, history: hist })}`);
      // The public REST node rate-limits transaction searches.
      await new Promise((r) => setTimeout(r, 15_000));
    }
  },

  async l2(args) {
    // The QoreAgent L2: AgentRollup on the EVM lane (l2-cli.ts).
    const { runL2 } = await import("./l2-cli.ts");
    await runL2(args);
  },

  async receipt(args) {
    const [id, n] = args;
    if (!id || n === undefined) throw new Error("receipt <rollupId> <batchIndex>");
    const rdk = createRdkClient({ network: "testnet" });
    const r = await buildSettlementReceipt(rdk, id, Number(n));
    const v = await verifySettlementReceipt(r, { client: rdk });
    console.log(`settlement receipt ${id} #${n}: ${r.algorithm} by ${r.creator}, root ${r.stateRoot.slice(0, 24)}…`);
    console.log(`  verified against the chain: ${v.valid ? "VALID" : "NOT VALID"}`);
    for (const [k, ok] of Object.entries(v.checks)) console.log(`    ${ok ? "ok " : "BAD"} ${k}`);
    const forged = { ...r, stateRoot: r.stateRoot.slice(0, -1) + (r.stateRoot.endsWith("0") ? "1" : "0") };
    const vf = await verifySettlementReceipt(forged, { client: rdk });
    console.log(`  one hex digit of the root changed: ${vf.valid ? "VALID (unexpected)" : "NOT VALID"}`);
    console.log(`  saved: ${save(`receipt-${id}-${n}.json`, { receipt: r, verification: v, forgedValid: vf.valid })}`);
  },
};

const [cmd, ...args] = process.argv.slice(2);
const run = cmd ? cmds[cmd] : undefined;
if (!run) {
  console.log(
    "pnpm rollup demo [N] | params | register [id] [--yes] | rollups | audit <id...> [--challenge] | history <id...> | simulate [id] | receipt <id> <n> | status | l2 <command>",
  );
  process.exit(cmd ? 1 : 0);
}
try {
  await run(args);
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
}
