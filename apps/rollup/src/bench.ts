/**
 * Benchmark: N task charges settled as L1 TaskEscrow charges vs. as rollup transfers.
 *
 *   pnpm --filter @qorax/rollup bench [N] [--days D]
 *
 * Every chain number below is MEASURED from real testnet transactions (read-only):
 * - L1: every `Charged` event TaskEscrow emitted in the last D days (default 3), with the
 *   receipt's gas and effective gas price.
 * - Rollup: the latest real qledger-v1 transactions of the rollups registered on the
 *   testnet (posts, batches, deposits, withdrawals), with their gas, fee and posted-data
 *   fee. Qorax has no registered rollup (10,000 QOR stake), so its own posts cannot be
 *   measured; the same 3,783-byte transfer posted by other rollups is.
 * - Local: this machine's time to admit, batch and replay N charges with the real
 *   ML-DSA-44 / ML-DSA-87 code (sequencer, batcher, watchtower).
 * Nothing is sent and nothing is spent.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, parseAbiItem, type Hex } from "viem";
import { evmChain, qoreNetwork, type QoreNetwork } from "@qorax/core";
import { RestClient } from "@qorechain/rdk";
import { runDemo } from "./demo.ts";

const ESCROW = (process.env.ESCROW_ADDRESS || "0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0") as Hex;
const CHARGED = parseAbiItem("event Charged(bytes32 indexed taskId, bytes32 indexed receiptId, address indexed provider, uint256 amount, bytes32 resultHash)");
const OPENED = parseAbiItem("event TaskOpened(bytes32 indexed taskId, address indexed owner, address agent, address gateway, uint256 budget, uint256 perCallCap, uint64 expiresAt)");
const MAX_SPAN = 10_000n;

type Raw = Record<string, unknown>;
const med = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]! : NaN);
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const qor = (uqor: number) => uqor / 1e6;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function l1Charges(net: QoreNetwork, days: number) {
  const pub = createPublicClient({ chain: evmChain(net), transport: http() });
  const latest = await pub.getBlockNumber();
  const head = await pub.getBlock({ blockNumber: latest });
  const back = await pub.getBlock({ blockNumber: latest - 20_000n });
  const blockTime = Number(head.timestamp - back.timestamp) / 20_000;
  const span = BigInt(Math.ceil((days * 86_400) / blockTime));
  const logs = [];
  const opened = [];
  for (let to = latest; to > latest - span; to -= MAX_SPAN) {
    const from = to - MAX_SPAN + 1n;
    logs.push(...(await pub.getLogs({ address: ESCROW, event: CHARGED, fromBlock: from, toBlock: to })));
    opened.push(...(await pub.getLogs({ address: ESCROW, event: OPENED, fromBlock: from, toBlock: to })));
    await sleep(150);
  }
  // The funding transaction of a task (openTask), the L1 counterpart of a rollup deposit.
  const openFees = [];
  for (const l of opened.slice(0, 10)) {
    const rcpt = await pub.getTransactionReceipt({ hash: l.transactionHash! });
    openFees.push(Number(rcpt.gasUsed * rcpt.effectiveGasPrice) / 1e18);
    await sleep(100);
  }
  const rows = [];
  for (const l of logs) {
    const [rcpt, tx] = await Promise.all([pub.getTransactionReceipt({ hash: l.transactionHash! }), pub.getTransaction({ hash: l.transactionHash! })]);
    const feeWei = rcpt.gasUsed * rcpt.effectiveGasPrice;
    rows.push({
      tx: l.transactionHash!,
      block: Number(l.blockNumber),
      gasUsed: Number(rcpt.gasUsed),
      gasLimit: Number(tx.gas),
      gasPriceGwei: Number(rcpt.effectiveGasPrice) / 1e9,
      feeQor: Number(feeWei) / 1e18,
      status: rcpt.status,
    });
    await sleep(100);
  }
  return {
    blockTimeSec: blockTime,
    blockGasLimit: Number(head.gasLimit),
    scannedBlocks: Number(span),
    openTaskFeeQorMedian: med(openFees),
    openTaskSamples: openFees.length,
    rows: rows.sort((a, b) => a.block - b.block),
  };
}

async function rdkTxs(rest: RestClient, type: string, pages = 1) {
  const txs = await rest.searchTxs(`message.action='/qorechain.rdk.v1.${type}'`, { pageLimit: 100, maxPages: pages });
  return txs
    .filter((t) => Number(t.code ?? 0) === 0)
    .map((t) => {
      const msgs = (((t.tx as Raw)?.body as Raw)?.messages as Raw[]) ?? [];
      const fee = Number(((((t.tx as Raw)?.auth_info as Raw)?.fee as Raw)?.amount as Raw[])?.[0]?.amount ?? 0);
      const events = (t.events as Raw[]) ?? [];
      const posted = events
        .filter((e) => e.type === "rdk_data_posted")
        .map((e) => Object.fromEntries(((e.attributes as Raw[]) ?? []).map((a) => [String(a.key), String(a.value)])));
      return {
        hash: String(t.txhash),
        height: Number(t.height),
        gasUsed: Number(t.gas_used),
        feeUqor: fee,
        msgs: msgs.length,
        posts: posted.map((p) => ({ size: Number(p.size), feeUqor: Number(String(p.fee).replace(/uqor$/, "")) })),
        txCount: msgs[0]?.tx_count !== undefined ? Number(msgs[0].tx_count) : undefined,
      };
    });
}

async function main() {
  const args = process.argv.slice(2);
  const n = Number(args.find((a) => /^\d+$/.test(a)) ?? 64);
  const days = Number(args[args.indexOf("--days") + 1] ?? 3) || 3;
  const net = qoreNetwork();
  const rest = new RestClient(net.rest);
  console.log(`benchmark: N=${n} task charges, ${net.chainId}, ${new Date().toISOString()}\n`);

  // ---- L1 TaskEscrow (real) ----
  const l1 = await l1Charges(net, days);
  const ok = l1.rows.filter((r) => r.status === "success");
  const l1Fee = med(ok.map((r) => r.feeQor));
  const l1Gas = med(ok.map((r) => r.gasUsed));
  console.log(`L1 TaskEscrow.charge: ${ok.length} real charges in the last ${days} days (blocks scanned: ${l1.scannedBlocks})`);
  console.log(`  gas used median ${l1Gas}, fee median ${l1Fee.toFixed(6)} QOR (min ${Math.min(...ok.map((r) => r.feeQor)).toFixed(6)}, max ${Math.max(...ok.map((r) => r.feeQor)).toFixed(6)})`);
  console.log(`  block time ${l1.blockTimeSec.toFixed(2)} s, block gas limit ${l1.blockGasLimit}`);

  // ---- Rollup on the real chain (other rollups' txs) ----
  const posts = await rdkTxs(rest, "MsgPostRollupData", 2);
  const single = posts.filter((p) => p.msgs === 1 && p.posts.length === 1 && p.posts[0]!.size === 3783);
  const multi = posts.filter((p) => p.msgs > 1 && p.posts.length === p.msgs);
  const postFee = med(single.map((p) => p.feeUqor + p.posts[0]!.feeUqor));
  const postGas = med(single.map((p) => p.gasUsed));
  const multiPerPost = multi.map((p) => (p.feeUqor + p.posts.reduce((a, x) => a + x.feeUqor, 0)) / p.msgs);
  const multiPerByte = multi.map((p) => (p.feeUqor + p.posts.reduce((a, x) => a + x.feeUqor, 0)) / p.posts.reduce((a, x) => a + Math.max(1024, x.size), 0));
  const multiTransferEquiv = med(multiPerByte) * 3783;
  await sleep(300);
  const batches = await rdkTxs(rest, "MsgSubmitBatch");
  const batchFee = med(batches.map((b) => b.feeUqor));
  const batchGas = med(batches.map((b) => b.gasUsed));
  await sleep(300);
  const deposits = (await rdkTxs(rest, "MsgDepositToRollup")).filter((d) => d.msgs === 1);
  await sleep(300);
  const withdrawals = await rdkTxs(rest, "MsgExecuteWithdrawal");
  const depFee = med(deposits.map((d) => d.feeUqor));
  const wFee = med(withdrawals.map((d) => d.feeUqor));
  // Finality: real batches' submitted -> finalized distance.
  const fin = [];
  for (const id of ["vigil-1", "veil-pay-1", "coherence-diana"]) {
    for (const b of await rest.listBatches(id)) if (b.finalizedAt > 0) fin.push(b.finalizedAt - b.submittedAt);
    await sleep(200);
  }
  const finBlocks = med(fin);
  console.log(`\nrollup (qledger-v1, real testnet txs of registered rollups):`);
  console.log(`  post of one 3,783-byte transfer: ${single.length} txs, gas median ${postGas}, fee+data fee median ${qor(postFee).toFixed(6)} QOR`);
  console.log(`  posts packed several per tx: ${multi.length} txs, ${med(multi.map((p) => p.msgs))} posts median; per 3,783-byte-equivalent post ${qor(multiTransferEquiv).toFixed(6)} QOR`);
  console.log(`  submitBatch: ${batches.length} txs, gas median ${batchGas}, fee median ${qor(batchFee).toFixed(6)} QOR`);
  console.log(`  deposit fee median ${qor(depFee).toFixed(6)} QOR, executeWithdrawal fee median ${qor(wFee).toFixed(6)} QOR`);
  console.log(`  batch finality: ${finBlocks} blocks median (${fin.length} real batches) = ${((finBlocks * l1.blockTimeSec) / 60).toFixed(1)} min`);

  // ---- Local: the Qorax components on this machine (simulated L1) ----
  const demo = await runDemo({ charges: n });
  const local = demo.timings;
  console.log(`\nlocal (this machine, real ML-DSA code, simulated L1): ${n} charges`);
  console.log(
    `  charge creation + admission ${local.acceptMs} ms (${((n / local.acceptMs) * 1000).toFixed(0)} charges/s; includes the gateway's ML-DSA-87 signing and the agent's ML-DSA-44 signing of each charge), batch build+anchor ${local.batchMs} ms, watchtower replay ${local.watchMs} ms`,
  );

  // ---- Comparison for N charges ----
  const batchesNeeded = Math.ceil(n / 64);
  const openFee = Number.isFinite(l1.openTaskFeeQorMedian) ? l1.openTaskFeeQorMedian : 0;
  const l1Total = openFee + n * l1Fee;
  const rollupTotal = qor(depFee + n * postFee + batchesNeeded * batchFee);
  const rollupPacked = qor(depFee + n * multiTransferEquiv + batchesNeeded * batchFee);
  const kMed = med(multi.map((p) => p.msgs));
  const postsPerBlock = Math.floor(524_288 / 3783);
  console.log(`  L1 funding tx (openTask) fee median ${openFee.toFixed(6)} QOR (${l1.openTaskSamples} samples)`);
  const table = [
    ["", "L1 TaskEscrow.charge", "Rollup, one post per tx", `Rollup, ${kMed} posts per tx (observed median)`],
    ["L1 txs for N charges", `${1 + n} (openTask + charges)`, `${1 + n + batchesNeeded} (deposit + posts + batches)`, `${1 + Math.ceil(n / kMed) + batchesNeeded}`],
    ["Cost for N charges (QOR)", l1Total.toFixed(4), rollupTotal.toFixed(4), rollupPacked.toFixed(4)],
    ["Cost per charge, all txs included (QOR)", (l1Total / n).toFixed(6), (rollupTotal / n).toFixed(6), (rollupPacked / n).toFixed(6)],
    ["Provider paid (final) after", `1 block (${l1.blockTimeSec.toFixed(1)} s)`, `batch + challenge window: ${((finBlocks * l1.blockTimeSec) / 60).toFixed(0)} min, then a withdrawal tx`, "same"],
    ["L1 capacity per block", `${Math.floor(l1.blockGasLimit / l1Gas)} charges by gas; 1,000 per window`, `${postsPerBlock} transfer posts (512 KiB/block, all rollups); 64 entries/batch, 10 batches/block`, "same"],
    ["Per-payment signature", "secp256k1 inside an ML-DSA-87-authorised window; receipt ML-DSA-87 (pqcVerify)", "ML-DSA-44 per transfer; batch anchor ML-DSA-87", "same"],
  ];
  console.log(`\nN = ${n}`);
  for (const row of table) console.log(`| ${row.join(" | ")} |`);

  const here = dirname(fileURLToPath(import.meta.url));
  const dir = resolve(here, "../data");
  mkdirSync(dir, { recursive: true });
  const out = resolve(dir, `bench-${Date.now()}.json`);
  writeFileSync(
    out,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        n,
        chain: net.chainId,
        l1: { ...l1, medianFeeQor: l1Fee, medianGas: l1Gas },
        rollup: {
          singlePosts: single.length,
          postGasMedian: postGas,
          postFeeUqorMedian: postFee,
          packedPostTxs: multi.length,
          packedPerTransferUqor: multiTransferEquiv,
          batchFeeUqorMedian: batchFee,
          batchGasMedian: batchGas,
          depositFeeUqorMedian: depFee,
          withdrawalFeeUqorMedian: wFee,
          finalityBlocksMedian: finBlocks,
          examples: { post: single[0]?.hash, packed: multi[0]?.hash, batch: batches[0]?.hash, deposit: deposits[0]?.hash, withdrawal: withdrawals[0]?.hash },
        },
        local,
        table,
      },
      (_k, v) => (typeof v === "bigint" ? v.toString() : v),
      2,
    ),
  );
  console.log(`\nsaved ${out}`);
}

await main();
