import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePqcKeypair, pqcSign, type UnifiedAccount } from "@qorechain/sdk";
import { bytesToHex, getAddress, hexToBytes, keccak256, parseEther, type Address } from "viem";
import { l2Client, qoreNetwork, qoreSignBytes, sequencerMessage, verifyPaymentReceipt } from "@qorax/core";
import { SimulatedAgentL1 } from "./agent-l1.ts";
import { l2Handler } from "./l2-api.ts";
import { postCheatBatch } from "./l2-cheat.ts";
import { L2Sequencer } from "./l2-sequencer.ts";
import { L2Watchtower } from "./l2-watchtower.ts";

const net = qoreNetwork({});
const actor = (n: number): UnifiedAccount => {
  const pqc = generatePqcKeypair(new Uint8Array(32).fill(n));
  const evm = getAddress(`0x${keccak256(pqc.publicKey).slice(-40)}`);
  return { evm, pqc } as unknown as UnifiedAccount;
};

async function setup(o: { maxOps?: number } = {}) {
  const sim = new SimulatedAgentL1({ challengeWindow: 600 });
  const owner: Address = "0x00000000000000000000000000000000000000aa";
  const watcher: Address = "0x00000000000000000000000000000000000000bb";
  const agent = actor(1);
  const provider = actor(2);
  const thief = actor(3);
  for (const a of [agent, provider, thief]) sim.setKey(a.evm as Address, bytesToHex(a.pqc.publicKey));
  const seqKey = generatePqcKeypair(new Uint8Array(32).fill(9));
  const cheatKey = generatePqcKeypair(new Uint8Array(32).fill(8));
  const w = sim.writer(owner);
  for (const k of [seqKey, cheatKey]) {
    const id = keccak256(k.publicKey);
    await w.registerSequencer(bytesToHex(k.publicKey), bytesToHex(pqcSign(k.secretKey, hexToBytes(sequencerMessage(sim.domain, owner, id)))), parseEther("1"));
  }
  await w.deposit(agent.evm as Address, parseEther("5"));
  const seq = new L2Sequencer({ reader: sim, writer: w, key: seqKey, maxOps: o.maxOps });
  const api = l2Handler(seq);
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => (await api(new Request(url as string, init)))!) as typeof fetch;
  const client = l2Client(net, { sequencerUrl: "http://sequencer.test", fetchImpl });
  return { sim, owner, watcher, agent, provider, thief, seqKey, cheatKey, w, seq, client };
}

describe("QoreAgent L2 (sequencer, batches, watchtower) on the simulated AgentRollup", () => {
  it("settles many micro-payments of one pair as one voucher operation", async () => {
    const t = await setup();
    const tick = parseEther("0.001");
    const receipts = [];
    for (let i = 0; i < 25; i++) receipts.push(await t.client.pay(t.agent, t.provider.evm as Address, tick, `tick ${i}`));
    // Every receipt is signed by the bonded sequencer key and binds its own fields.
    for (const r of receipts) assert.deepEqual(verifyPaymentReceipt(r, t.seqKey.publicKey, t.sim.domain), { ok: true });
    assert.equal(receipts.at(-1)!.cumulativeWei, (tick * 25n).toString());
    const posted = await t.seq.post();
    assert.ok(posted);
    assert.equal(posted.payments, 25);
    assert.equal(posted.ops, 2, "the deposit plus ONE voucher for 25 payments");
    const b = await t.client.balance(t.provider.evm as Address);
    assert.equal(b.pending, tick * 25n);
    assert.equal(b.finalized, 0n);
    const rs = await t.client.receipts(t.agent.evm as Address, 5);
    assert.equal(rs[0]!.status, "posted");
    assert.equal(rs[0]!.batchIndex, 0);
    t.sim.advance(601);
    assert.equal((await t.client.balance(t.provider.evm as Address)).finalized, tick * 25n);
    assert.equal((await t.client.receipts(t.agent.evm as Address, 1))[0]!.status, "final");
  });

  it("refuses a payment over the balance, a stale total and a forged voucher", async () => {
    const t = await setup();
    await assert.rejects(t.client.pay(t.agent, t.provider.evm as Address, parseEther("6"), "too much"), /balance/);
    await t.client.pay(t.agent, t.provider.evm as Address, parseEther("0.1"), "ok");
    // A payer that is not the signer: the provider signs a voucher "from" the agent.
    const forged = await (async () => {
      const res = await t.seq.pay({ payer: t.agent.evm as Address, payee: t.thief.evm as Address, amountWei: 1n, cumulativeWei: 1n, memo: "", sig: bytesToHex(pqcSign(t.thief.pqc.secretKey, new Uint8Array([1]))) }).catch((e: Error) => e);
      return res;
    })();
    assert.ok(forged instanceof Error && /signature/.test(forged.message));
    await assert.rejects(t.seq.pay({ payer: t.agent.evm as Address, payee: t.provider.evm as Address, amountWei: 1n, cumulativeWei: 1n, memo: "", sig: "0x00" }), /voucher total must be/);
  });

  it("keeps separate pairs apart, and orders operations so every balance check holds", async () => {
    const t = await setup();
    // agent pays provider; provider pays thief (only possible with what it received); agent pays provider again.
    await t.client.pay(t.agent, t.provider.evm as Address, parseEther("0.5"), "a");
    await t.client.pay(t.provider, t.thief.evm as Address, parseEther("0.4"), "b");
    await t.client.pay(t.agent, t.provider.evm as Address, parseEther("0.5"), "c");
    await t.client.pay(t.agent, t.provider.evm as Address, parseEther("0.5"), "d");
    const posted = await t.seq.post();
    assert.ok(posted);
    // deposit, agent->provider (a), provider->thief (b), agent->provider (c+d merged into a: nothing touched the agent in between).
    assert.equal(posted.ops, 3);
    const s = t.seq.confirmedState();
    assert.equal(s.account(t.thief.evm as Address).balance, parseEther("0.4"));
    assert.equal(s.account(t.provider.evm as Address).balance, parseEther("1.1"));
  });

  it("withdraws to L1 after the challenge window, once", async () => {
    const t = await setup();
    for (let i = 0; i < 5; i++) await t.client.pay(t.agent, t.provider.evm as Address, parseEther("0.01"), `t${i}`);
    const exit = await t.client.withdraw(t.provider, parseEther("0.04"));
    assert.match(exit.exitId, /^0:0$/);
    await assert.rejects(t.client.claim(t.provider, exit.exitId), /claimable from/);
    const e = (await t.seq.exitWithStatus(exit.exitId))!;
    const claimInput = { batchIndex: e.batchIndex, withdrawalIndex: e.withdrawalIndex, account: e.account, recipient: e.recipient, amount: BigInt(e.amountWei), nonce: BigInt(e.nonce), proof: e.proof };
    await assert.rejects(t.w.claim(claimInput), /NotFinal/);
    t.sim.advance(601);
    await t.w.claim(claimInput);
    assert.equal(t.sim.balances.get((t.provider.evm as string).toLowerCase()), parseEther("0.04"));
    await assert.rejects(t.w.claim(claimInput), /AlreadyClaimed/);
    assert.equal((await t.client.balance(t.provider.evm as Address)).pending, parseEther("0.01"));
  });

  it("rebuilds its state from L1 data alone after a cold start", async () => {
    const t = await setup();
    for (let i = 0; i < 4; i++) await t.client.pay(t.agent, t.provider.evm as Address, parseEther("0.02"), `t${i}`);
    await t.seq.post();
    await t.client.pay(t.agent, t.thief.evm as Address, parseEther("0.03"), "other pair");
    await t.seq.post();
    const cold = new L2Sequencer({ reader: t.sim, writer: t.w, key: t.seqKey });
    await cold.rebuild();
    assert.equal(cold.confirmedState().root(), t.seq.confirmedState().root());
    assert.equal((await cold.balance(t.provider.evm as Address)).pending, parseEther("0.08"));
    assert.equal(cold.channel(t.agent.evm as Address, t.provider.evm as Address), parseEther("0.08"));
    // The cold sequencer continues where the other left off.
    const api = l2Handler(cold);
    const client = l2Client(net, { sequencerUrl: "http://cold.test", fetchImpl: (async (u: string | URL | Request, i?: RequestInit) => (await api(new Request(u as string, i)))!) as typeof fetch });
    await client.pay(t.agent, t.provider.evm as Address, parseEther("0.02"), "after restart");
    const p = await cold.post();
    assert.equal(p?.index, 2);
  });

  it("a cold start that only syncs from L1 still shows the agent's payments, one aggregate receipt per voucher", async () => {
    const t = await setup();
    for (let i = 0; i < 3; i++) await t.client.pay(t.agent, t.provider.evm as Address, parseEther("0.02"), `t${i}`);
    await t.seq.post();
    await t.client.pay(t.agent, t.provider.evm as Address, parseEther("0.01"), "second batch");
    await t.seq.post();
    // A fresh process (a Vercel cold start): no rebuild() and no sync() call; the first
    // receipts request reads the batches back from L1 itself.
    const cold = new L2Sequencer({ reader: t.sim, writer: t.w, key: t.seqKey });
    const receipts = await cold.receiptsOf(t.agent.evm as Address);
    assert.deepEqual(
      receipts.map((r) => [r.batchIndex, r.amountWei, r.cumulativeWei]),
      [
        [1, parseEther("0.01").toString(), parseEther("0.07").toString()],
        [0, parseEther("0.06").toString(), parseEther("0.06").toString()],
      ],
    );
    assert.match(receipts[1]!.memo, /rebuilt from L1/);
    // Batches read the same way: gas, fee and vouchers on a cold process's very first answer.
    const coldBatches = await new L2Sequencer({ reader: t.sim, writer: t.w, key: t.seqKey }).batches();
    assert.deepEqual(
      coldBatches.map((b) => [b.index, b.vouchers]),
      [
        [1, 1],
        [0, 1],
      ],
    );
    // Syncing again adds nothing twice.
    await cold.sync();
    assert.equal((await cold.receiptsOf(t.agent.evm as Address)).length, 2);
  });

  it("the watchtower catches a test sequencer's forged-signature batch and wins the challenge", async () => {
    const t = await setup();
    await t.client.pay(t.agent, t.provider.evm as Address, parseEther("0.01"), "honest");
    await t.seq.post();
    const cheat = await postCheatBatch(t.sim, t.sim.writer(t.owner), t.cheatKey, { victim: t.agent.evm as Address, thief: t.thief.evm as Address, amount: parseEther("2") });
    assert.equal(cheat.index, 1);
    // The honest sequencer refuses to build on it.
    await t.client.pay(t.agent, t.provider.evm as Address, parseEther("0.01"), "queued meanwhile");
    await assert.rejects(t.seq.post(), /does not replay/);

    const tower = new L2Watchtower({ reader: t.sim, challenger: t.sim.writer(t.watcher) });
    const reports = await tower.scan();
    assert.deepEqual(reports.map((r) => r.verdict), ["valid", "fraud"]);
    const fraud = reports[1]!;
    assert.equal(fraud.invalidOp, true);
    assert.match(fraud.reason!, /bad payer signature/);
    assert.ok(fraud.challenge?.tx, `challenge sent: ${JSON.stringify(fraud.challenge)}`);
    assert.equal((await t.sim.batch(1)).status, "rejected");
    assert.equal(t.sim.balances.get(t.watcher.toLowerCase()), parseEther("0.5"), "half the bond to the watchtower");
    assert.equal(t.sim.slashedKept, parseEther("0.5"));

    // The honest sequencer continues on batch 0 with the payment it held.
    const p = await t.seq.post();
    assert.equal(p?.index, 2);
    assert.equal((await t.sim.batch(2)).prevStateRoot, (await t.sim.batch(0)).stateRoot);
    const again = await tower.scan();
    assert.deepEqual(again.map((r) => r.verdict), ["valid", "rejected", "valid"]);
  });

  it("the watchtower catches a wrong state root", async () => {
    const t = await setup();
    await t.client.pay(t.agent, t.provider.evm as Address, parseEther("0.01"), "honest");
    await t.seq.post();
    await postCheatBatch(t.sim, t.sim.writer(t.owner), t.cheatKey, { kind: "wrong-root", victim: t.agent.evm as Address, thief: t.thief.evm as Address, amount: parseEther("3") });
    const reports = await new L2Watchtower({ reader: t.sim, challenger: t.sim.writer(t.watcher) }).scan();
    assert.equal(reports[1]!.verdict, "fraud");
    assert.ok(reports[1]!.challenge?.tx);
    assert.equal((await t.sim.batch(1)).status, "rejected");
  });

  it("keeps admitting payments while a batch is on its way to L1, without folding them into it", async () => {
    const t = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = { ...t.w, submitBatch: async (...a: Parameters<typeof t.w.submitBatch>) => (await gate, t.w.submitBatch(...a)) };
    const seq = new L2Sequencer({ reader: t.sim, writer: slow, key: t.seqKey });
    const api = l2Handler(seq);
    const client = l2Client(net, { sequencerUrl: "http://s.test", fetchImpl: (async (u: string | URL | Request, i?: RequestInit) => (await api(new Request(u as string, i)))!) as typeof fetch });
    for (let i = 0; i < 3; i++) await client.pay(t.agent, t.provider.evm as Address, parseEther("0.01"), `a${i}`);
    const posting = seq.post();
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 4; i++) await client.pay(t.agent, t.provider.evm as Address, parseEther("0.01"), `b${i}`);
    release();
    const first = await posting;
    assert.equal(first?.payments, 3);
    assert.equal(seq.pendingPayments(), 4);
    const second = await seq.post();
    assert.equal(second?.payments, 4);
    assert.equal(seq.confirmedState().channel(t.agent.evm as Address, t.provider.evm as Address), parseEther("0.07"));
  });

  it("takes payments and withdrawals signed the way QoreX signs in a browser (QoreSign form)", async () => {
    const t = await setup();
    const api = l2Handler(t.seq);
    // What a browser wallet does: signArbitrary(chainId, qor1, messageBytes), ML-DSA-87 part only.
    const browser = l2Client(net, {
      sequencerUrl: "http://s.test",
      fetchImpl: (async (u: string | URL | Request, i?: RequestInit) => (await api(new Request(u as string, i)))!) as typeof fetch,
      sign: async (_acc, message) => bytesToHex(pqcSign(t.agent.pqc.secretKey, hexToBytes(qoreSignBytes("qorechain-diana", message)))),
    });
    for (let i = 0; i < 3; i++) await browser.pay(t.agent, t.provider.evm as Address, parseEther("0.01"), `b${i}`);
    const exit = await browser.withdraw(t.agent, parseEther("0.1"));
    assert.match(exit.exitId, /^0:0$/);
    // The simulated contract re-executes the withdrawal step on challenge: honest, so nothing is proven.
    const reports = await new L2Watchtower({ reader: t.sim }).scan();
    assert.deepEqual(reports.map((r) => r.verdict), ["valid"]);
  });

  it("splits a long queue into batches of at most maxOps operations", async () => {
    const t = await setup({ maxOps: 2 });
    const others = [actor(4), actor(5), actor(6)];
    for (const o of others) t.sim.setKey(o.evm as Address, bytesToHex(o.pqc.publicKey));
    for (const o of others) await t.client.pay(t.agent, o.evm as Address, parseEther("0.01"), "x");
    const posted = await t.seq.flush();
    assert.deepEqual(posted.map((p) => p.ops), [2, 2]);
  });
});
