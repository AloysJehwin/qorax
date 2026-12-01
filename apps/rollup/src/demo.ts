/**
 * The full rollup scenario, end to end, on the LOCAL SIMULATION of x/rdk (SimulatedL1).
 *
 * register -> deposit -> N task charges (sequencer) -> batch (ML-DSA-87 anchor) ->
 * withdrawal started -> a dishonest batch from a test sequencer key -> the watchtower
 * replays L1 data, proves the fraud and challenges -> the bond is slashed -> the honest
 * batch replaces it -> the challenge window passes -> the withdrawal is paid with a
 * Merkle proof, once.
 *
 * The cryptography is real (ML-DSA-44 L2 transactions, ML-DSA-87 receipts and anchors,
 * the chain's own executor, state tree, inbox commitments and fraud rule from the RDK);
 * the chain is not. Every transaction hash in the output starts with "SIM-".
 */
import { randomBytes } from "node:crypto";
import { deriveUnifiedAccount, generateMnemonic, type UnifiedAccount } from "@qorechain/sdk";
import { bytesToHex, encodeQledgerTx, signQledgerTx } from "@qorechain/rdk";
import { receiptMessage, type UsageReceipt } from "@qorax/core";
import { Accounting, AccountingError } from "./accounting.ts";
import { Batcher } from "./batcher.ts";
import { l2AccountFromMnemonic, l2AccountFromSeed, l2TxId, payReceipt, signL2ChargeReceipt, type L2Account, type SignedL2ChargeReceipt } from "./charges.ts";
import { L1Refusal, type TxRef } from "./l1.ts";
import { ChargeRejected, Sequencer } from "./sequencer.ts";
import { SimulatedL1 } from "./sim-l1.ts";
import { Watchtower, type BatchReport } from "./watchtower.ts";

const QOR = 1_000_000n;

export interface DemoStep {
  step: string;
  ok: boolean;
  tx?: TxRef;
  detail?: string;
}

export interface DemoResult {
  mode: "simulated";
  rollupId: string;
  charges: number;
  steps: DemoStep[];
  watchtower: BatchReport[];
  links: ReturnType<Accounting["allLinks"]>;
  summary: Record<string, string>;
  violations: string[];
  balances: Record<string, string>;
  burnedUqor: string;
  timings: { acceptMs: number; postMs: number; batchMs: number; watchMs: number };
}

async function account(): Promise<{ acc: UnifiedAccount; mnemonic: string }> {
  const mnemonic = generateMnemonic(256);
  return { acc: await deriveUnifiedAccount(mnemonic, 0), mnemonic };
}

export async function runDemo(opts: { charges?: number; perChargeUqor?: bigint; log?: (s: string) => void } = {}): Promise<DemoResult> {
  const n = opts.charges ?? 8;
  const per = opts.perChargeUqor ?? 10_000n; // 0.01 QOR per metered call
  const log = opts.log ?? (() => {});
  const steps: DemoStep[] = [];
  const record = (step: string, ok: boolean, tx?: TxRef, detail?: string) => {
    steps.push({ step, ok, tx, detail });
    log(`${ok ? "ok     " : "REFUSED"} ${step}${tx ? `  [${tx.hash.slice(0, 20)}… block ${tx.height}]` : ""}${detail ? `  ${detail}` : ""}`);
  };

  const sim = new SimulatedL1();
  const chainId = sim.chainId;
  const rollupId = `qorax-pay-${randomBytes(3).toString("hex")}`;

  // Actors. Throwaway keys, made for this run only.
  const owner = await account(); // rollup creator: stake, honest submitter bond, ML-DSA-87 anchor key
  const gateway = await account(); // signs ML-DSA-87 usage receipts
  const agent = await account(); // pays charges from its L2 account (ML-DSA-44)
  const provider = await account(); // earns on L2, withdraws to its qor1 address
  const testSequencer = await account(); // a second bonded submitter that will lie
  const watcher = await account(); // the independent watchtower
  const agentL2: L2Account = l2AccountFromMnemonic(agent.acc.cosmos, agent.mnemonic);
  const providerL2: L2Account = l2AccountFromSeed(randomBytes(32));
  for (const a of [owner, gateway, testSequencer, watcher]) sim.registerPqcKey(a.acc.cosmos, a.acc.pqc.publicKey);
  sim.fund(owner.acc.cosmos, 12_010n * QOR);
  sim.fund(testSequencer.acc.cosmos, 1_005n * QOR);
  sim.fund(watcher.acc.cosmos, 5n * QOR);

  const book = new Accounting();
  const ownerW = sim.as(owner.acc.cosmos);
  const seq = new Sequencer({
    chainId,
    rollupId,
    writer: ownerW,
    book,
    gateways: [gateway.acc.cosmos],
    gatewayKey: (a) => sim.pqcPublicKey(a),
    escrowSettled: async () => false, // no TaskEscrow in the simulation; on testnet: TaskEscrow.receiptSettled
  });
  const batcher = new Batcher({ chainId, rollupId, reader: sim, writer: ownerW, anchorSecretKey: owner.acc.pqc.secretKey, book });
  const tower = new Watchtower({ chainId, rollupId, reader: sim, challenger: sim.as(watcher.acc.cosmos), log: (s) => log(`  watchtower: ${s}`) });

  // 1. Register.
  const params = await sim.params();
  record("createRollup (qledger-v1, based, stake 10,000 QOR)", true, await ownerW.createRollup({ rollupId, stakeUqor: BigInt(params.minStakeForRollup) }));
  record("bond the honest submitter (1,000 QOR)", true, await ownerW.bondSubmitter(rollupId, BigInt(params.minSubmitterBond!)));

  // 2. Open a rollup task and deposit its budget into the agent's L2 account.
  const taskId = bytesToHex(randomBytes(32));
  const budget = per * BigInt(n) + 1n * QOR;
  book.openTask({ taskId, venue: "rollup", perCallUqor: per, budgetUqor: budget, providers: [bytesToHex(providerL2.accountId)], payerAccount: bytesToHex(agentL2.accountId) });
  const dep = await ownerW.deposit(rollupId, agentL2.accountId, budget);
  book.recordDeposit(taskId, budget);
  seq.noteDeposit(agentL2.accountId, budget);
  record(`deposit ${Number(budget) / 1e6} QOR for the task's L2 payer account`, true, dep, `inbox #${dep.inboxSequence}`);

  // 3. N metered calls -> N charges.
  const receipts: SignedL2ChargeReceipt[] = [];
  const t0 = Date.now();
  for (let i = 0; i < n; i++) {
    const r = signL2ChargeReceipt(gateway.acc, {
      chainId,
      rollupId,
      taskId,
      receiptId: bytesToHex(randomBytes(32)),
      providerAccount: bytesToHex(providerL2.accountId),
      amountUqor: per,
      resultHash: bytesToHex(randomBytes(32)),
    });
    const payload = payReceipt(chainId, agentL2, seq.nextNonce(agentL2.accountId), r);
    await seq.acceptCharge(r, payload);
    receipts.push(r);
  }
  const acceptMs = Date.now() - t0;
  record(`sequencer accepted ${n} charges (receipt ML-DSA-87 + transfer ML-DSA-44 checked)`, true, undefined, `${acceptMs} ms`);

  // Refusals the rules must produce.
  const replay = receipts[0]!;
  try {
    await seq.acceptCharge(replay, payReceipt(chainId, agentL2, seq.nextNonce(agentL2.accountId), replay));
    record("replayed receipt", false, undefined, "ACCEPTED (bug)");
  } catch (e) {
    record("replayed receipt refused", e instanceof AccountingError, undefined, (e as Error).message);
  }
  {
    // An escrow-domain receipt (TaskEscrow's "Qorax:receipt:v1") cannot back an L2 charge.
    const escrowReceipt: UsageReceipt = { taskId: `0x${taskId}`, receiptId: `0x${bytesToHex(randomBytes(32))}`, provider: "0x0000000000000000000000000000000000000001", amountWei: per * 1_000_000_000_000n, resultHash: `0x${bytesToHex(randomBytes(32))}` };
    const { pqcSign } = await import("@qorechain/sdk");
    const sig = bytesToHex(pqcSign(gateway.acc.pqc.secretKey, receiptMessage(9800, "0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0", escrowReceipt)));
    const forged: SignedL2ChargeReceipt = { chainId, rollupId, taskId, receiptId: escrowReceipt.receiptId.slice(2), providerAccount: bytesToHex(providerL2.accountId), amountUqor: per, resultHash: escrowReceipt.resultHash.slice(2), gateway: gateway.acc.cosmos, signature: sig };
    try {
      await seq.acceptCharge(forged, payReceipt(chainId, agentL2, seq.nextNonce(agentL2.accountId), forged));
      record("TaskEscrow receipt used on L2", false, undefined, "ACCEPTED (bug)");
    } catch (e) {
      record("TaskEscrow-domain receipt refused on L2 (no double counting)", e instanceof ChargeRejected, undefined, (e as Error).message);
    }
  }

  const t1 = Date.now();
  const posts = await seq.flush();
  const postMs = Date.now() - t1;
  const postFees = posts.reduce((a, p) => a + (p.tx?.feeUqor ?? 0n), 0n);
  record(`posted ${posts.filter((p) => p.tx).length} charges to the inbox (one L1 tx each)`, posts.every((p) => p.tx), posts[0]?.tx, `fees ${Number(postFees) / 1e6} QOR (simulated, at measured testnet gas)`);

  // 4. Batches of up to 64 entries, anchored with the creator's ML-DSA-87 key.
  const t2 = Date.now();
  for (let plan = await batcher.plan(); plan; plan = await batcher.plan()) {
    const res = await batcher.submit(plan);
    record(`batch ${plan.input.batchIndex}: ${plan.entries.length} entries, root ${res.stateRoot.slice(0, 12)}…, anchored=${res.anchored}`, true, res.tx);
  }
  const batchMs = Date.now() - t2;

  // 5. The provider starts a withdrawal of its earnings to its qor1 address.
  const earned = per * BigInt(n);
  const wtx = encodeQledgerTx(signQledgerTx({ chainId, rollupId, secretKey: providerL2.secretKey, publicKey: providerL2.publicKey, nonce: seq.nextNonce(providerL2.accountId), recipient: provider.acc.cosmos, amount: earned }));
  const wid = seq.acceptWithdrawal(taskId, wtx);
  const wpost = await seq.flush();
  record(`provider withdrawal of ${Number(earned) / 1e6} QOR posted (L2 tx ${wid.slice(0, 12)}…)`, !!wpost[0]?.tx, wpost[0]?.tx);
  const wplan = await batcher.plan();
  const wres = await batcher.submit(wplan!);
  record(`batch ${wplan!.input.batchIndex}: carries withdrawal #${wplan!.withdrawals[0]?.index}, withdrawals root ${bytesToHex(wplan!.input.withdrawalsRoot).slice(0, 12)}…`, true, wres.tx);
  const wBatch = Number(wplan!.input.batchIndex);
  const wIndex = wplan!.withdrawals[0]!.index;
  try {
    await ownerW.executeWithdrawal(batcher.withdrawalInput(wBatch, wIndex));
    record("withdrawal before the challenge window ends", false, undefined, "PAID (bug)");
  } catch (e) {
    record("withdrawal before the challenge window ends refused", e instanceof L1Refusal, (e as L1Refusal).tx, (e as Error).message);
  }

  // 6. One more charge, then a dishonest batch from a test sequencer key.
  const extra = signL2ChargeReceipt(gateway.acc, { chainId, rollupId, taskId, receiptId: bytesToHex(randomBytes(32)), providerAccount: bytesToHex(providerL2.accountId), amountUqor: per, resultHash: bytesToHex(randomBytes(32)) });
  // The task budget includes a 1 QOR margin, so one more charge fits.
  await seq.acceptCharge(extra, payReceipt(chainId, agentL2, seq.nextNonce(agentL2.accountId), extra));
  await seq.flush();
  const liar = sim.as(testSequencer.acc.cosmos);
  record("test sequencer bonds 1,000 QOR", true, await liar.bondSubmitter(rollupId, BigInt(params.minSubmitterBond!)));
  const liarBatcher = new Batcher({ chainId, rollupId, reader: sim, writer: liar });
  const badPlan = await liarBatcher.plan();
  const bad = await liarBatcher.submit(badPlan!, { corrupt: true });
  record(`test sequencer submits batch ${badPlan!.input.batchIndex} with a WRONG state root (unanchored)`, true, bad.tx, `published …${bad.stateRoot.slice(-8)}, honest …${bytesToHex(badPlan!.input.stateRoot).slice(-8)} (last bit flipped)`);

  // 7. The watchtower replays L1 data, proves the fraud and challenges.
  const t3 = Date.now();
  const reports = await tower.scan();
  const watchMs = Date.now() - t3;
  const fraud = reports.find((r) => r.verdict === "fraud");
  record(
    `watchtower: batch ${fraud?.batchIndex} is fraudulent, challenge ${fraud?.challenge?.tx && !fraud.challenge.refused ? "upheld" : "not sent"}`,
    !!fraud?.challenge?.tx && !fraud.challenge.refused,
    fraud?.challenge?.tx,
    `${reports.filter((r) => r.verdict === "valid").length} batches replayed valid`,
  );
  const sync = await batcher.sync();
  const inboxNow = await sim.getInbox(rollupId);
  record(`honest batcher: own batches rejected ${JSON.stringify(sync.rejected)}; inbox rolled back to consumed=${inboxNow.consumedSequence} of ${inboxNow.headSequence}`, sync.rejected.length === 0);

  // 8. The honest submitter re-batches the same entries.
  const again = await batcher.plan();
  const againRes = await batcher.submit(again!);
  record(`batch ${again!.input.batchIndex} resubmitted honestly (${again!.entries.length} entries), anchored=${againRes.anchored}`, true, againRes.tx);
  const recheck = await tower.scan();
  record(`watchtower re-scan: ${recheck.filter((r) => r.verdict === "valid").length}/${recheck.length} batches valid`, recheck.every((r) => r.verdict === "valid"));

  // 9. Let the one hour window pass; the withdrawal is paid once.
  sim.advance(3_601);
  const fin = await batcher.sync();
  record(`challenge window over: batches ${fin.final.join(",")} final`, fin.final.length > 0);
  const before = await sim.balance(provider.acc.cosmos);
  // Anyone may submit a final withdrawal; the owner pays the fee, the provider receives the amount.
  const paid = await ownerW.executeWithdrawal(batcher.withdrawalInput(wBatch, wIndex)).catch((e: L1Refusal) => e);
  if (paid instanceof L1Refusal) {
    record("withdrawal after finality", false, paid.tx, paid.reason);
  } else {
    book.markPaid(wid, paid.hash);
    const after = await sim.balance(provider.acc.cosmos);
    record(`withdrawal #${wIndex} paid with a Merkle proof`, true, paid, `provider L1 ${Number(before) / 1e6} -> ${Number(after) / 1e6} QOR`);
  }
  const twice = await ownerW.executeWithdrawal(batcher.withdrawalInput(wBatch, wIndex)).catch((e: L1Refusal) => e);
  record("the same withdrawal again refused", twice instanceof L1Refusal, twice instanceof L1Refusal ? twice.tx : twice, twice instanceof L1Refusal ? twice.reason : "PAID TWICE (bug)");

  const balances: Record<string, string> = {};
  for (const [k, a] of Object.entries({ owner, testSequencer, watcher, provider })) balances[k] = String(await sim.balance(a.acc.cosmos));
  return {
    mode: "simulated",
    rollupId,
    charges: n,
    steps,
    watchtower: reports,
    links: book.allLinks(),
    summary: book.summary(),
    violations: book.violations(),
    balances,
    burnedUqor: String(sim.burnedUqor),
    timings: { acceptMs, postMs, batchMs, watchMs },
  };
}

export { l2TxId };
