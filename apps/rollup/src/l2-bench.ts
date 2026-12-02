/**
 * Benchmark of the QoreAgent L2: cost per charge, throughput and time to finality.
 *
 * - Cost: read from L1, not estimated. Every batch of the rollup is read back (its
 *   transaction's gasUsed x effective gas price); deposits, claims and window openings come
 *   from the evidence log the CLI writes (apps/rollup/data/l2-evidence.jsonl), each with
 *   its explorer link. Payments per batch come from the same log (the sequencer records
 *   how many payments each batch settled; on chain a batch shows only one voucher per pair).
 * - Throughput: the end-to-end x402 load run (agent -> gateway -> sequencer, real ML-DSA-87
 *   everywhere) from the log, plus a local admission micro-benchmark on the simulated L1.
 * - Finality: receipt latency (instant), L1 inclusion (batch interval) and the challenge
 *   window, from the batches' own postedAt/finalAt.
 *
 * Reference: L1 TaskEscrow.charge measured at 0.029 QOR per charge (docs/rollup.md, §6).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { generatePqcKeypair, pqcSign, type UnifiedAccount } from "@qorechain/sdk";
import { bytesToHex, formatEther, getAddress, hexToBytes, keccak256, parseEther, type Address } from "viem";
import { decodeBatch, l2Client, sequencerMessage, type QoreNetwork } from "@qorax/core";
import { ContractL1, SimulatedAgentL1 } from "./agent-l1.ts";
import { l2Handler } from "./l2-api.ts";
import { L2Sequencer } from "./l2-sequencer.ts";

const L1_CHARGE_QOR = 0.029;
const q = (wei: bigint) => Number(formatEther(wei));

interface Ev {
  step: string;
  [k: string]: unknown;
}

/** Admission rate of one sequencer with real ML-DSA-87 signing and verification (LOCAL, simulated L1). */
export async function admissionBench(n = 200): Promise<{ payments: number; ms: number; perSecond: number; batchMs: number; opsInBatch: number }> {
  const sim = new SimulatedAgentL1();
  const mk = (b: number) => {
    const pqc = generatePqcKeypair(new Uint8Array(32).fill(b));
    return { evm: getAddress(`0x${keccak256(pqc.publicKey).slice(-40)}`), pqc } as unknown as UnifiedAccount;
  };
  const payer = mk(11);
  const payee = mk(12);
  for (const a of [payer, payee]) sim.setKey(a.evm as Address, bytesToHex(a.pqc.publicKey));
  const key = generatePqcKeypair(new Uint8Array(32).fill(13));
  const owner: Address = "0x00000000000000000000000000000000000000ee";
  const w = sim.writer(owner);
  await w.registerSequencer(bytesToHex(key.publicKey), bytesToHex(pqcSign(key.secretKey, hexToBytes(sequencerMessage(sim.domain, owner, keccak256(key.publicKey))))), parseEther("1"));
  await w.deposit(payer.evm as Address, parseEther("10"));
  const seq = new L2Sequencer({ reader: sim, writer: w, key });
  const api = l2Handler(seq);
  const client = l2Client({ name: "testnet", chainId: "qorechain-diana", evmChainId: 9800, rest: "", rpc: "", evmRpc: "", explorer: "" }, {
    sequencerUrl: "http://bench",
    fetchImpl: (async (u: string | URL | Request, i?: RequestInit) => (await api(new Request(u as string, i)))!) as typeof fetch,
  });
  await client.pay(payer, payee.evm as Address, 1n, "warm-up");
  const t0 = performance.now();
  for (let i = 0; i < n; i++) await client.pay(payer, payee.evm as Address, parseEther("0.001"), `tick ${i}`);
  const ms = performance.now() - t0;
  const t1 = performance.now();
  const posted = await seq.post();
  return { payments: n, ms: Math.round(ms), perSecond: Number(((n * 1000) / ms).toFixed(1)), batchMs: Math.round(performance.now() - t1), opsInBatch: posted?.ops ?? 0 };
}

export async function runL2Bench(o: { net: QoreNetwork; rollup: Address; qoreSignChainId?: string; dataDir: string; log: (s: string) => void }): Promise<unknown> {
  const { log } = o;
  const file = resolve(o.dataDir, "l2-evidence.jsonl");
  const evs: Ev[] = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Ev) : [];
  const c = new ContractL1(o.net, o.rollup, { qoreSignChainId: o.qoreSignChainId });
  const count = await c.batchCount();
  const window = await c.challengeWindow();
  // Payments per batch: the sequencer's log when it has the batch, otherwise derived from the
  // voucher totals on chain (every payment in these runs was one 0.001 QOR demo.tick).
  const channels = new Map<string, bigint>();
  const batches: BenchBatch[] = [];
  for (let i = 0; i < count; i++) {
    const b = await c.batch(i);
    const d = await c.batchData(i);
    const ops = decodeBatch(d.data);
    let derived = 0n;
    let withdrawals = 0;
    if (b.status === "pending") {
      for (const op of ops) {
        if (op.kind === "withdraw") withdrawals++;
        if (op.kind !== "voucher") continue;
        const k = `${op.payer}|${op.payee}`;
        derived += op.cumulative - (channels.get(k) ?? 0n);
        channels.set(k, op.cumulative);
      }
    }
    const ev = evs.filter((e) => e.step === "batch" && e.index === i).at(-1);
    const payments = ev?.payments !== undefined ? Number(ev.payments) : Number(derived / TICK_WEI);
    batches.push({ index: i, status: b.status, ops: b.opCount, withdrawals, dataBytes: (d.data.length - 2) / 2, gasUsed: d.gasUsed ?? 0n, feeWei: d.feeWei ?? 0n, payments, paidWei: derived, postedAt: b.postedAt, finalAt: b.finalAt, tx: d.txHash });
  }
  const live = batches.filter((b) => b.status === "pending");
  const sum = (bs: typeof batches) => ({ batches: bs.length, payments: bs.reduce((n, b) => n + b.payments, 0), feeWei: bs.reduce((s, b) => s + b.feeWei, 0n) });
  const view = (name: string, bs: typeof batches) => {
    const s = sum(bs);
    const per = s.payments ? q(s.feeWei) / s.payments : 0;
    return { name, ...s, feeQor: q(s.feeWei), perChargeQor: Number(per.toFixed(6)), cheaperThanL1: per ? Number((L1_CHARGE_QOR / per).toFixed(1)) : null };
  };
  const fee = (step: string) => evs.filter((e) => e.step === step).reduce((s, e) => s + BigInt(String(e.feeUqor ?? "0")) * 1_000_000_000_000n, 0n);
  const paying = live.filter((b) => b.payments > 0);
  const firstRun = paying.filter((b) => b.payments < 25);
  const mainRun = paying.filter((b) => b.payments >= 25);
  const exitBatches = live.filter((b) => b.withdrawals > 0);
  const deposits = fee("deposit");
  const claims = fee("claim");
  const allIn = sum(paying).feeWei + sum(exitBatches).feeWei + deposits + claims;
  const allPayments = sum(paying).payments;
  // A one-voucher batch is the unit cost: tx + sequencer key and ML-DSA-87 signature in calldata, pqcVerify, storage.
  const oneOp = paying.filter((b) => b.ops === 1).map((b) => q(b.feeWei));
  const unitBatchQor = oneOp.length ? oneOp.reduce((a, b) => a + b, 0) / oneOp.length : 0;
  const loads = evs.filter((e) => e.step === "load") as (Ev & { calls: number; totalMs: number; callsPerSecond: number; p50ms: number; p95ms: number })[];
  const main = loads.filter((l) => l.calls >= 50);
  const local = await admissionBench(200);

  const summary = {
    rollup: o.rollup,
    measuredAt: new Date().toISOString(),
    batches: batches.map((b) => ({ ...b, gasUsed: b.gasUsed.toString(), feeQor: q(b.feeWei), paidWei: b.paidWei.toString(), url: `${o.net.explorer}/tx/${b.tx}` })),
    views: [view("batches of 25 or more payments (on v1: the main run #15-18)", mainRun), view("small batches (under 25 payments; on v1: the first run #1-14 and #22)", firstRun), view("every payment so far", paying)],
    allIn: { payments: allPayments, paymentBatchesQor: q(sum(paying).feeWei), exitBatchesQor: q(sum(exitBatches).feeWei), depositsQor: q(deposits), claimsQor: q(claims), totalQor: q(allIn), perChargeQor: allPayments ? Number((q(allIn) / allPayments).toFixed(6)) : null },
    l1EscrowPerChargeQor: L1_CHARGE_QOR,
    unitBatchQor: Number(unitBatchQor.toFixed(5)),
    breakEvenPaymentsPerBatch: unitBatchQor ? Math.ceil(unitBatchQor / L1_CHARGE_QOR) : null,
    model: [1, 10, 50, 200, 1000].map((n) => ({ paymentsPerBatch: n, perChargeQor: Number((unitBatchQor / n).toFixed(6)), vsL1: Number((L1_CHARGE_QOR / (unitBatchQor / n)).toFixed(1)) })),
    throughput: {
      endToEnd: main.length ? { runs: main.length, calls: main.reduce((n, l) => n + l.calls, 0), perSecond: Number((main.reduce((n, l) => n + l.calls, 0) / (main.reduce((n, l) => n + l.totalMs, 0) / 1000)).toFixed(2)), p50ms: main.map((l) => l.p50ms), p95ms: main.map((l) => l.p95ms) } : null,
      localAdmission: local,
    },
    finality: { receipt: "instant (sequencer-signed, one HTTP round trip)", challengeWindowSeconds: window, finalAfterPostSeconds: live.length ? live[0]!.finalAt - live[0]!.postedAt : window },
  };
  log(`QoreAgent L2 benchmark (rollup ${o.rollup})`);
  log(`  batches on L1: ${count} (${live.length} live), carrying ${allPayments} payments`);
  for (const b of batches) log(`    #${String(b.index).padStart(2)} ${b.status.padEnd(8)} ${String(b.ops).padStart(3)} ops ${String(b.payments).padStart(4)} payments ${String(b.dataBytes).padStart(6)} B  gas ${String(b.gasUsed).padStart(9)}  ${q(b.feeWei).toFixed(5)} QOR`);
  for (const v of summary.views) log(`  ${v.name}: ${v.payments} payments in ${v.batches} batches, ${v.feeQor.toFixed(5)} QOR = ${v.perChargeQor} QOR per charge (${v.cheaperThanL1 ?? "?"}x cheaper than L1 escrow at ${L1_CHARGE_QOR})`);
  log(`  all-in (payment batches + exit batches + deposit + claims): ${summary.allIn.totalQor.toFixed(5)} QOR for ${allPayments} payments = ${summary.allIn.perChargeQor} QOR per charge`);
  log(`  one-voucher batch ~${unitBatchQor.toFixed(5)} QOR: the L2 beats L1 escrow from ${summary.breakEvenPaymentsPerBatch} payments per batch`);
  for (const m of summary.model) log(`    ${String(m.paymentsPerBatch).padStart(5)} payments/batch -> ${m.perChargeQor} QOR per charge (${m.vsL1}x)`);
  if (summary.throughput.endToEnd) log(`  end-to-end x402 over L2: ${summary.throughput.endToEnd.calls} calls at ${summary.throughput.endToEnd.perSecond}/s, p50 ${summary.throughput.endToEnd.p50ms.join("/")} ms, p95 ${summary.throughput.endToEnd.p95ms.join("/")} ms`);
  log(`  local admission (LOCAL, simulated L1; real ML-DSA-87): ${local.perSecond} payments/s; batch build + anchor ${local.batchMs} ms for ${local.opsInBatch} ops`);
  log(`  finality: receipt instant; final ${summary.finality.finalAfterPostSeconds} s after its batch is posted (challenge window ${window} s)`);
  return summary;
}

const TICK_WEI = 1_000_000_000_000_000n;

interface BenchBatch {
  index: number;
  status: "pending" | "rejected";
  ops: number;
  withdrawals: number;
  dataBytes: number;
  gasUsed: bigint;
  feeWei: bigint;
  payments: number;
  paidWei: bigint;
  postedAt: number;
  finalAt: number;
  tx: string;
}
