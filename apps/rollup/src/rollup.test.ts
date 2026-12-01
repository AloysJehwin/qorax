import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { deriveUnifiedAccount, generateMnemonic, pqcSign, type UnifiedAccount } from "@qorechain/sdk";
import { anchorSignBytesForBatch, bytesToHex, encodeQledgerTx, qledgerKeypairFromSeed, signQledgerTx, type QledgerEntry } from "@qorechain/rdk";
import { Accounting, AccountingError } from "./accounting.ts";
import { Batcher } from "./batcher.ts";
import { payReceipt, signL2ChargeReceipt } from "./charges.ts";
import { postedPayloads } from "./entries.ts";
import { L1Refusal, type RollupReader } from "./l1.ts";
import { runDemo } from "./demo.ts";
import { ChargeRejected, Sequencer } from "./sequencer.ts";
import { SimulatedL1 } from "./sim-l1.ts";
import { Watchtower } from "./watchtower.ts";

const QOR = 1_000_000n;
const acct = async (): Promise<UnifiedAccount> => deriveUnifiedAccount(generateMnemonic(256), 0);

async function setup() {
  const sim = new SimulatedL1();
  const owner = await acct();
  const gateway = await acct();
  const watcher = await acct();
  for (const a of [owner, gateway, watcher]) sim.registerPqcKey(a.cosmos, a.pqc.publicKey);
  sim.fund(owner.cosmos, 13_000n * QOR);
  sim.fund(watcher.cosmos, 2n * QOR);
  const rollupId = "qorax-test";
  const w = sim.as(owner.cosmos);
  await w.createRollup({ rollupId, stakeUqor: 10_000n * QOR });
  await w.bondSubmitter(rollupId, 1_000n * QOR);
  const payer = qledgerKeypairFromSeed(randomBytes(32));
  const provider = qledgerKeypairFromSeed(randomBytes(32));
  return { sim, owner, gateway, watcher, rollupId, w, payer, provider };
}

test("registration needs the live stake and a registered ML-DSA-87 key", async () => {
  const sim = new SimulatedL1();
  const a = await acct();
  sim.fund(a.cosmos, 20_000n * QOR);
  await assert.rejects(sim.as(a.cosmos).createRollup({ rollupId: "x", stakeUqor: 10_000n * QOR }), /no ML-DSA-87 key/);
  sim.registerPqcKey(a.cosmos, a.pqc.publicKey);
  await assert.rejects(sim.as(a.cosmos).createRollup({ rollupId: "x", stakeUqor: 9_999n * QOR }), /below min_stake_for_rollup/);
  const ok = await sim.as(a.cosmos).createRollup({ rollupId: "x", stakeUqor: 10_000n * QOR });
  assert.equal(ok.simulated, true);
  assert.match(ok.hash, /^SIM-/);
  assert.equal(sim.burnedUqor, 100n * QOR);
});

test("batch admission: bond, data hash, parent root and anchor key are enforced", async () => {
  const { sim, owner, gateway, rollupId, w, payer } = await setup();
  await w.deposit(rollupId, payer.accountId, 2n * QOR);
  const ref = await w.post(rollupId, encodeQledgerTx(signQledgerTx({ chainId: sim.chainId, rollupId, ...payer, nonce: 0, to: randomBytes(32), amount: 1 })));
  assert.equal(ref.inboxSequence, 2);
  assert.equal(ref.feeUqor! - BigInt(Math.round(329_889 * 0.2164)), 37_830n, "posted-data fee: 10 uqor x 3,783 bytes");
  const b = new Batcher({ chainId: sim.chainId, rollupId, reader: sim, writer: w });
  const plan = (await b.plan())!;
  assert.equal(plan.entries.length, 2);
  await assert.rejects(w.submitBatch({ ...plan.input, dataHash: randomBytes(32) }), /data_hash/);
  await assert.rejects(w.submitBatch({ ...plan.input, prevStateRoot: randomBytes(32) }), /prev_state_root/);
  sim.fund(gateway.cosmos, QOR);
  await assert.rejects(sim.as(gateway.cosmos).submitBatch(plan.input), /bond/);
  const rollup = await sim.getRollup(rollupId);
  const msg = anchorSignBytesForBatch({ chainId: sim.chainId, layerId: rollup.layerId, batchIndex: 0, stateRoot: plan.input.stateRoot, txCount: plan.input.txCount });
  await assert.rejects(w.submitBatch({ ...plan.input, anchorSignature: pqcSign(gateway.pqc.secretKey, msg) }), /anchor signature/);
  await w.submitBatch({ ...plan.input, anchorSignature: pqcSign(owner.pqc.secretKey, msg) });
  assert.equal((await sim.listBatches(rollupId)).length, 1);
});

test("challenges: a correct batch is dismissed, a wrong one is rejected and slashed 50/50", async () => {
  const { sim, watcher, rollupId, w, payer } = await setup();
  await w.deposit(rollupId, payer.accountId, 2n * QOR);
  const honest = new Batcher({ chainId: sim.chainId, rollupId, reader: sim, writer: w });
  await honest.submit((await honest.plan())!);
  const tower = new Watchtower({ chainId: sim.chainId, rollupId, reader: sim, challenger: sim.as(watcher.cosmos) });
  assert.deepEqual((await tower.scan()).map((r) => r.verdict), ["valid"]);
  // A proof against a correct batch is refused by the module's own fraud rule.
  await w.post(rollupId, encodeQledgerTx(signQledgerTx({ chainId: sim.chainId, rollupId, ...payer, nonce: 0, to: randomBytes(32), amount: 5 })));
  const p = (await honest.plan())!;
  await honest.submit(p, { corrupt: true });
  const before = await sim.balance(watcher.cosmos);
  const [, bad] = await tower.scan();
  assert.equal(bad!.verdict, "fraud");
  assert.equal(bad!.proofDecides, true);
  assert.ok(bad!.challenge?.tx && !bad!.challenge.refused);
  const after = await sim.balance(watcher.cosmos);
  assert.equal(after - before + bad!.challenge!.tx!.feeUqor!, 500n * QOR, "challenger receives half the 1,000 QOR bond");
  assert.equal((await sim.listBatches(rollupId)).length, 1, "the rejected batch is no longer listed");
  assert.equal((await sim.getInbox(rollupId)).consumedSequence, 1, "the inbox rolled back");
  assert.deepEqual(await honest.sync(), { final: [], rejected: [1] });
  // The honest submitter has no bond left; a fresh bond lets it settle the same entries correctly.
  await w.bondSubmitter(rollupId, 1_000n * QOR);
  await honest.submit((await honest.plan())!);
  assert.deepEqual((await tower.scan()).map((r) => r.verdict), ["valid", "valid"]);
  await assert.rejects(sim.as(watcher.cosmos).challengeBatch(rollupId, 1n, randomBytes(64)), /does not apply|malformed/);
});

test("withdrawals: refused before finality and with a bad proof, paid once after", async () => {
  const { sim, owner, rollupId, w, payer } = await setup();
  await w.deposit(rollupId, payer.accountId, 3n * QOR);
  await w.post(rollupId, encodeQledgerTx(signQledgerTx({ chainId: sim.chainId, rollupId, ...payer, nonce: 0, recipient: owner.cosmos, amount: 2n * QOR })));
  const b = new Batcher({ chainId: sim.chainId, rollupId, reader: sim, writer: w });
  await b.submit((await b.plan())!);
  const input = b.withdrawalInput(0, 0n);
  await assert.rejects(w.executeWithdrawal(input), /not final/);
  sim.advance(3_600);
  assert.deepEqual((await b.sync()).final, [0]);
  await assert.rejects(w.executeWithdrawal({ ...input, amount: input.amount + 1n }), /Merkle proof/);
  const before = await sim.balance(owner.cosmos);
  const paid = await w.executeWithdrawal(input);
  assert.equal(await sim.balance(owner.cosmos), before - paid.feeUqor! + 2n * QOR);
  await assert.rejects(w.executeWithdrawal(input), /already paid/);
});

test("sequencer admission refuses bad charges before anything reaches L1", async () => {
  const { sim, gateway, rollupId, w, payer, provider } = await setup();
  const book = new Accounting();
  const taskId = bytesToHex(randomBytes(32));
  book.openTask({ taskId, venue: "rollup", perCallUqor: 50_000n, budgetUqor: QOR, providers: [bytesToHex(provider.accountId)], payerAccount: bytesToHex(payer.accountId) });
  let settledOnL1 = false;
  const seq = new Sequencer({ chainId: sim.chainId, rollupId, writer: w, book, gateways: [gateway.cosmos], gatewayKey: (a) => sim.pqcPublicKey(a), escrowSettled: async () => settledOnL1 });
  await w.deposit(rollupId, payer.accountId, QOR);
  book.recordDeposit(taskId, QOR);
  seq.noteDeposit(payer.accountId, QOR);
  const mk = (amount = 10_000n) => signL2ChargeReceipt(gateway, { chainId: sim.chainId, rollupId, taskId, receiptId: bytesToHex(randomBytes(32)), providerAccount: bytesToHex(provider.accountId), amountUqor: amount, resultHash: bytesToHex(randomBytes(32)) });

  const r1 = mk();
  await assert.rejects(seq.acceptCharge(r1, payReceipt(sim.chainId, payer, 5n, r1)), /nonce 5, expected 0/);
  await assert.rejects(seq.acceptCharge({ ...r1, amountUqor: 9_999n }, payReceipt(sim.chainId, payer, 0n, r1)), /bad ML-DSA-87/);
  await assert.rejects(seq.acceptCharge(r1, payReceipt(sim.chainId, provider, 0n, r1)), /not from the task's payer/);
  await assert.rejects(seq.acceptCharge(r1, payReceipt(sim.chainId, payer, 0n, { ...r1, amountUqor: 9_000n })), /amount differs/);
  const stranger = await acct();
  sim.registerPqcKey(stranger.cosmos, stranger.pqc.publicKey);
  const rs = signL2ChargeReceipt(stranger, { ...r1 });
  await assert.rejects(seq.acceptCharge(rs, payReceipt(sim.chainId, payer, 0n, rs)), /not trusted/);
  const big = mk(60_000n);
  await assert.rejects(seq.acceptCharge(big, payReceipt(sim.chainId, payer, 0n, big)), AccountingError);
  settledOnL1 = true;
  await assert.rejects(seq.acceptCharge(r1, payReceipt(sim.chainId, payer, 0n, r1)), /already settled in TaskEscrow/);
  settledOnL1 = false;
  const link = await seq.acceptCharge(r1, payReceipt(sim.chainId, payer, 0n, r1));
  assert.equal(link.status, "reserved");
  await assert.rejects(seq.acceptCharge(r1, payReceipt(sim.chainId, payer, 1n, r1)), /already charged/);
  const [posted] = await seq.flush();
  assert.ok(posted?.tx);
  const l = book.link(r1.receiptId)!;
  assert.equal(l.status, "posted");
  assert.equal(l.inboxSequence, 2);
  assert.equal(l.l2TxId, posted!.l2TxId);
  assert.ok(seq.acceptCharge instanceof Function && ChargeRejected);
});

test("the watchtower refuses data that does not match the batch's data_hash, and never challenges on it", async () => {
  const { sim, watcher, rollupId, w, payer } = await setup();
  await w.deposit(rollupId, payer.accountId, 2n * QOR);
  const b = new Batcher({ chainId: sim.chainId, rollupId, reader: sim, writer: w });
  await b.submit((await b.plan())!, { corrupt: true });
  // A node that serves altered entries (here: a different deposit amount).
  const lying: RollupReader = Object.create(sim);
  lying.readEntries = async (id: string, from: number, to: number): Promise<QledgerEntry[]> => {
    const es = await sim.readEntries(id, from, to);
    return es.map((e) => ({ ...e, payload: Uint8Array.from(e.payload, (x, i) => (i === e.payload.length - 1 ? x ^ 1 : x)) }));
  };
  const tower = new Watchtower({ chainId: sim.chainId, rollupId, reader: lying, challenger: sim.as(watcher.cosmos) });
  const [r] = await tower.scan();
  assert.equal(r!.verdict, "data-mismatch");
  assert.equal(r!.challenge, undefined);
  // Report-only mode: fraud found, nothing sent.
  const quiet = new Watchtower({ chainId: sim.chainId, rollupId, reader: sim });
  const [q] = await quiet.scan();
  assert.equal(q!.verdict, "fraud");
  assert.match(q!.challenge?.skipped ?? "", /report-only/);
});

test("posted payloads are found inside nested authz MsgExec messages", () => {
  const data = Buffer.from("hello rollup");
  const msgs = [{ "@type": "/cosmos.authz.v1beta1.MsgExec", msgs: [{ "@type": "/qorechain.rdk.v1.MsgPostRollupData", data: data.toString("base64") }] }];
  const found = postedPayloads(msgs);
  assert.equal(found.size, 1);
  assert.deepEqual(Buffer.from([...found.values()][0]!), data);
});

test("end to end (simulated): charges, batches, a caught fraud, a paid withdrawal, consistent books", async () => {
  const r = await runDemo({ charges: 4 });
  const failed = r.steps.filter((s) => !s.ok);
  assert.deepEqual(failed, []);
  assert.deepEqual(r.violations, []);
  assert.equal(r.links.length, 5);
  assert.ok(r.links.every((l) => l.status === "final" && l.l2TxId && l.inboxSequence));
  assert.equal(r.summary.withdrawalsPaid, "40000");
  assert.ok(r.watchtower.some((x) => x.verdict === "fraud" && x.proofDecides));
  assert.ok(r.steps.every((s) => !s.tx || s.tx.simulated));
});
