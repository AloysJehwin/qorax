import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { concat, keccak256, parseEther, toHex, type Address, type Hex } from "viem";
import {
  L2State,
  ZERO32,
  accountKey,
  batchMessage,
  batchWithdrawals,
  channelKey,
  computeRoot,
  decodeBatch,
  encodeBatch,
  leafHash,
  qoreSignBytes,
  replayBatch,
  sequencerMessage,
  voucherMessage,
  withdrawMessage,
  withdrawalProof,
  withdrawalsRoot,
  type L2Op,
  type L2Step,
  type RollupDomain,
  type StepContext,
  type Witness,
} from "../../packages/core/src/l2-codec.ts";

// Real QoreChain precompile addresses: the mock is installed exactly where AgentRollup looks.
const PQC_VERIFY: Address = "0x0000000000000000000000000000000000000a01";
const PQC_KEYS: Address = "0x0000000000000000000000000000000000000a02";
const WINDOW = 600n;
const COSMOS_CHAIN = "qorechain-diana";
const INVALID_OP = 1;
const WRONG_ROOT = 2;

/** MockQorePQC's stand-in signature: keccak256(pubkey ++ message). */
const mockSign = (pubkey: Hex, message: Hex): Hex => keccak256(concat([pubkey, message]));

type Voucher = Extract<L2Step, { kind: "voucher" }>;
type Withdraw = Extract<L2Step, { kind: "withdraw" }>;

describe("AgentRollup", async () => {
  const { viem, networkHelpers } = await network.create();
  const publicClient = await viem.getPublicClient();
  const [operator, payer, payee, challenger, cheatOperator, stranger] = await viem.getWalletClients();
  const chainId = await publicClient.getChainId();
  const payerKey = toHex("payer ML-DSA-87 key (stand-in)");
  const payeeKey = toHex("payee ML-DSA-87 key (stand-in)");
  const seqKey = toHex("honest sequencer ML-DSA-87 key");
  const cheatKey = toHex("test sequencer ML-DSA-87 key");
  const keyOf = new Map<string, Hex>([
    [payer.account.address.toLowerCase(), payerKey],
    [payee.account.address.toLowerCase(), payeeKey],
  ]);
  const P = payer.account.address;
  const Q = payee.account.address;

  async function deployFixture() {
    const mock = await viem.deployContract("MockQorePQC");
    const code = await publicClient.getCode({ address: mock.address });
    await networkHelpers.setCode(PQC_VERIFY, code!);
    await networkHelpers.setCode(PQC_KEYS, code!);
    const keys = await viem.getContractAt("MockQorePQC", PQC_KEYS);
    await keys.write.setKey([P, payerKey, true]);
    await keys.write.setKey([Q, payeeKey, true]);
    const rollup = await viem.deployContract("AgentRollup", [WINDOW, parseEther("1"), COSMOS_CHAIN]);
    const domain: RollupDomain = { chainId, rollup: rollup.address, cosmosChainId: COSMOS_CHAIN };
    for (const [w, key] of [
      [operator, seqKey],
      [cheatOperator, cheatKey],
    ] as const) {
      const id = keccak256(key);
      await rollup.write.registerSequencer([key, mockSign(key, sequencerMessage(domain, w.account.address, id))], { value: parseEther("1"), account: w.account });
    }
    return { rollup, keys, domain };
  }
  type Rollup = Awaited<ReturnType<typeof deployFixture>>["rollup"];

  /** The off-chain side, mirroring the contract: deposits and signature checks. */
  function ctxFor(domain: RollupDomain, deposits: { account: Address; amount: bigint }[], o: { trustAll?: boolean } = {}): StepContext {
    return {
      domain,
      deposit: (i) => deposits[Number(i)],
      verify: async (account, sig, message) => {
        if (o.trustAll) return true;
        const k = keyOf.get(account.toLowerCase());
        return Boolean(k) && (sig === mockSign(k!, message) || sig === mockSign(k!, qoreSignBytes(COSMOS_CHAIN, message)));
      },
    };
  }

  /** A context whose only deposit is a fake credit: how the tests fabricate a dishonest root. */
  const minting = (domain: RollupDomain, account: Address, amount: bigint): StepContext => ({ ...ctxFor(domain, []), deposit: () => ({ account, amount }) });

  /** Apply steps to `state` and produce batch ops (a lying context makes a fraudulent batch). */
  async function build(state: L2State, steps: L2Step[], ctx: StepContext): Promise<L2Op[]> {
    const ops: L2Op[] = [];
    for (const s of steps) {
      const r = await state.apply(s, ctx);
      assert.ok(r.valid, `build: ${!r.valid ? r.reason : ""}`);
      ops.push({ ...s, postRoot: r.root } as L2Op);
    }
    return ops;
  }

  async function submit(rollup: Rollup, ops: L2Op[], key = seqKey, as = operator) {
    const data = encodeBatch(ops);
    const index = await rollup.read.batchCount();
    const tip = await rollup.read.tip();
    const prev = tip === 0n ? ZERO32 : (await rollup.read.getBatch([tip - 1n])).stateRoot;
    const sig = mockSign(key, batchMessage({ chainId, rollup: rollup.address }, index, prev, keccak256(data)));
    const hash = await rollup.write.submitBatch([data, key, sig], { account: as.account });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    return { data, index, gasUsed: receipt.gasUsed };
  }

  const voucher = (domain: RollupDomain, cumulative: bigint, signer = payerKey): Voucher => ({
    kind: "voucher",
    payer: P,
    payee: Q,
    cumulative,
    sig: mockSign(signer, voucherMessage(domain, P, Q, cumulative)),
  });

  const withdrawal = (domain: RollupDomain, amount: bigint, nonce: bigint, o: { signer?: Hex; recipient?: Address } = {}): Withdraw => {
    const recipient = o.recipient ?? Q;
    return { kind: "withdraw", account: Q, recipient, amount, nonce, sig: mockSign(o.signer ?? payeeKey, withdrawMessage(domain, Q, recipient, amount, nonce)) };
  };

  /** One deposit of 5 QOR for the payer, included with a first 0.001 voucher in batch 0. */
  async function fundedFixture() {
    const f = await deployFixture();
    await f.rollup.write.deposit([P], { value: parseEther("5"), account: payer.account });
    const deposits = [{ account: P, amount: parseEther("5") }];
    const ctx = ctxFor(f.domain, deposits);
    const state = new L2State();
    const ops = await build(state, [{ kind: "deposit", index: 0n }, voucher(f.domain, parseEther("0.001"))], ctx);
    const b0 = await submit(f.rollup, ops);
    return { ...f, deposits, ctx, state, b0 };
  }
  /** The fixture with its own copy of the off-chain state (loadFixture shares JS objects). */
  const funded = async () => {
    const f = await networkHelpers.loadFixture(fundedFixture);
    return { ...f, state: f.state.clone() };
  };
  type Funded = Awaited<ReturnType<typeof funded>>;

  // ---------------------------------------------------------------- the tree

  it("computes keys, leaves and sparse-Merkle roots exactly as the TypeScript codec does", async () => {
    const { rollup, domain } = await networkHelpers.loadFixture(deployFixture);
    const ctx = ctxFor(domain, [
      { account: P, amount: 7n },
      { account: Q, amount: 3n },
    ]);
    const s = new L2State();
    await s.apply({ kind: "deposit", index: 0n }, ctx);
    assert.equal(await rollup.read.accountKey([P]), accountKey(P));
    assert.equal(await rollup.read.channelKey([P, Q]), channelKey(P, Q));
    assert.equal(await rollup.read.leafHash([accountKey(P), 7n, 0n]), leafHash(accountKey(P), 7n, 0n));
    const r = await s.clone().apply({ kind: "deposit", index: 1n }, ctx);
    const w = r.witnesses[0]!;
    const key = accountKey(Q);
    assert.equal(await rollup.read.computeRoot([key, leafHash(key, w.a, w.b), w.bitmap, w.siblings]), s.root());
    assert.equal(computeRoot(key, leafHash(key, w.a, w.b), w.bitmap, w.siblings), s.root());
    assert.ok(r.valid);
    if (r.valid) assert.equal(await rollup.read.computeRoot([key, leafHash(key, 3n, 0n), w.bitmap, w.siblings]), r.root);
  });

  // ---------------------------------------------------------------- sequencers

  it("bonds a sequencer key only with proof of possession and the minimum bond", async () => {
    const { rollup, domain } = await networkHelpers.loadFixture(deployFixture);
    const key = toHex("another sequencer");
    const id = keccak256(key);
    const pop = mockSign(key, sequencerMessage(domain, stranger.account.address, id));
    await viem.assertions.revertWithCustomError(rollup.write.registerSequencer([key, pop], { value: parseEther("0.5"), account: stranger.account }), rollup, "BondTooSmall");
    await viem.assertions.revertWithCustomError(
      rollup.write.registerSequencer([key, mockSign(toHex("wrong"), sequencerMessage(domain, stranger.account.address, id))], { value: parseEther("1"), account: stranger.account }),
      rollup,
      "BadProofOfPossession",
    );
    // A proof made for another owner does not let a stranger squat the key.
    const forOperator = mockSign(key, sequencerMessage(domain, operator.account.address, id));
    await viem.assertions.revertWithCustomError(rollup.write.registerSequencer([key, forOperator], { value: parseEther("1"), account: stranger.account }), rollup, "BadProofOfPossession");
    await viem.assertions.emitWithArgs(rollup.write.registerSequencer([key, pop], { value: parseEther("1"), account: stranger.account }), rollup, "SequencerRegistered", [
      id,
      stranger.account.address,
      parseEther("1"),
    ]);
  });

  it("refuses a batch without a valid sequencer signature, or from an unbonded key; anyone may relay a signed one", async () => {
    const { rollup, domain } = await networkHelpers.loadFixture(deployFixture);
    await rollup.write.deposit([P], { value: parseEther("1"), account: payer.account });
    const ops = await build(new L2State(), [{ kind: "deposit", index: 0n }], ctxFor(domain, [{ account: P, amount: parseEther("1") }]));
    const data = encodeBatch(ops);
    const goodMsg = batchMessage(domain, 0n, ZERO32, keccak256(data));
    await viem.assertions.revertWithCustomError(rollup.write.submitBatch([data, seqKey, mockSign(cheatKey, goodMsg)]), rollup, "BadSequencerSignature");
    // Signed for another position: refused.
    await viem.assertions.revertWithCustomError(rollup.write.submitBatch([data, seqKey, mockSign(seqKey, batchMessage(domain, 1n, ZERO32, keccak256(data)))]), rollup, "BadSequencerSignature");
    const unbonded = toHex("never bonded");
    await viem.assertions.revertWithCustomError(rollup.write.submitBatch([data, unbonded, mockSign(unbonded, goodMsg)]), rollup, "NotBonded");
    await viem.assertions.revertWithCustomError(rollup.write.submitBatch(["0x", seqKey, mockSign(seqKey, batchMessage(domain, 0n, ZERO32, keccak256("0x")))]), rollup, "EmptyBatch");
    await rollup.write.submitBatch([data, seqKey, mockSign(seqKey, goodMsg)], { account: stranger.account });
    assert.equal(await rollup.read.batchCount(), 1n);
    assert.equal((await rollup.read.getBatch([0n])).stateRoot, ops[0]!.postRoot);
  });

  it("refuses deposits out of order, and any batch that sits on a deposit older than the window", async () => {
    const { rollup, domain } = await networkHelpers.loadFixture(deployFixture);
    for (const v of ["1", "2"]) await rollup.write.deposit([P], { value: parseEther(v), account: payer.account });
    const ctx = ctxFor(domain, [
      { account: P, amount: parseEther("1") },
      { account: P, amount: parseEther("2") },
    ]);
    await assert.rejects(submit(rollup, await build(new L2State(), [{ kind: "deposit", index: 1n }], ctx)), /DepositOutOfOrder/);
    const firstOnly = await build(new L2State(), [{ kind: "deposit", index: 0n }], ctx);
    await networkHelpers.time.increase(Number(WINDOW) + 5);
    await assert.rejects(submit(rollup, firstOnly), /DepositOutOfOrder/);
    await submit(rollup, await build(new L2State(), [{ kind: "deposit", index: 0n }, { kind: "deposit", index: 1n }], ctx));
    assert.equal(await rollup.read.nextDeposit(), 2n);
  });

  // ---------------------------------------------------------------- honest flow

  it("runs the honest flow: vouchers, batches, a withdrawal paid after the window, once", async () => {
    const f = await funded();
    // 300 micro-payments of 0.001 since batch 0 settle as ONE voucher: the latest total.
    const ops1 = await build(f.state, [voucher(f.domain, parseEther("0.301")), withdrawal(f.domain, parseEther("0.3"), 0n)], f.ctx);
    const b1 = await submit(f.rollup, ops1);
    console.log(`      gas: batch 0 (deposit + voucher) ${f.b0.gasUsed}, batch 1 (voucher + withdrawal) ${b1.gasUsed}  [mock PQC]`);

    const onChain = await f.rollup.read.getBatch([1n]);
    assert.equal(onChain.stateRoot, f.state.root());
    const ws = batchWithdrawals(decodeBatch(b1.data));
    assert.equal(onChain.withdrawalsRoot, withdrawalsRoot(ws));
    assert.equal(onChain.withdrawalCount, 1);
    assert.equal(f.state.account(Q).balance, parseEther("0.001"));
    assert.equal(f.state.account(P).balance, parseEther("4.699"));

    // The watchtower's replay finds both batches valid, and an honest step cannot be challenged.
    const r0 = await replayBatch(new L2State(), decodeBatch(f.b0.data), f.ctx);
    assert.ok(r0.ok);
    if (!r0.ok) return;
    const r1 = await replayBatch(r0.state, decodeBatch(b1.data), f.ctx);
    assert.ok(r1.ok);
    const step = await r0.state.clone().apply(voucher(f.domain, parseEther("0.301")), f.ctx);
    await viem.assertions.revertWithCustomError(f.rollup.write.challenge([1n, b1.data, 0n, step.witnesses], { account: challenger.account }), f.rollup, "NoFraud");

    const w = ws[0]!;
    const args = [1n, 0n, w.account, w.recipient, w.amount, w.nonce, withdrawalProof(ws, 0)] as const;
    await viem.assertions.revertWithCustomError(f.rollup.write.claim(args), f.rollup, "NotFinal");
    await networkHelpers.time.increase(Number(WINDOW));
    assert.equal(await f.rollup.read.isFinal([1n]), true);
    // A forged leaf (another amount) does not match the root.
    await viem.assertions.revertWithCustomError(f.rollup.write.claim([1n, 0n, w.account, w.recipient, parseEther("1"), w.nonce, withdrawalProof(ws, 0)]), f.rollup, "BadWithdrawalProof");
    await viem.assertions.balancesHaveChanged(f.rollup.write.claim(args, { account: stranger.account }), [
      { address: Q, amount: parseEther("0.3") },
      { address: f.rollup.address, amount: -parseEther("0.3") },
    ]);
    await viem.assertions.revertWithCustomError(f.rollup.write.claim(args), f.rollup, "AlreadyClaimed");
  });

  it("pays every withdrawal of a batch against its Merkle root", async () => {
    const f = await funded();
    const ops = await build(
      f.state,
      [
        voucher(f.domain, parseEther("1")),
        withdrawal(f.domain, parseEther("0.2"), 0n),
        withdrawal(f.domain, parseEther("0.3"), 1n, { recipient: stranger.account.address }),
        withdrawal(f.domain, parseEther("0.4"), 2n),
      ],
      f.ctx,
    );
    const b = await submit(f.rollup, ops);
    await networkHelpers.time.increase(Number(WINDOW));
    const ws = batchWithdrawals(decodeBatch(b.data));
    assert.equal(ws.length, 3);
    for (const w of ws) await f.rollup.write.claim([b.index, BigInt(w.index), w.account, w.recipient, w.amount, w.nonce, withdrawalProof(ws, w.index)]);
    assert.equal(await f.rollup.read.totalClaimed(), parseEther("0.9"));
  });

  // ---------------------------------------------------------------- fraud

  /** The test sequencer posts `ops`; the watchtower replays from L1 data and finds the bad step. */
  async function postAndJudge(f: Funded, ops: L2Op[]) {
    const bad = await submit(f.rollup, ops, cheatKey, cheatOperator);
    const r0 = await replayBatch(new L2State(), decodeBatch(f.b0.data), f.ctx);
    if (!r0.ok) throw new Error("batch 0 should be valid");
    const verdict = await replayBatch(r0.state, decodeBatch(bad.data), f.ctx);
    if (verdict.ok) throw new Error("the watchtower should find fraud");
    return { bad, verdict };
  }

  async function assertUpheld(f: Funded, bad: { index: bigint; data: Hex }, opIndex: number, witnesses: Witness[], reason: number): Promise<bigint> {
    const before = await publicClient.getBalance({ address: challenger.account.address });
    const hash = await f.rollup.write.challenge([bad.index, bad.data, BigInt(opIndex), witnesses], { account: challenger.account });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    const events = await f.rollup.getEvents.ChallengeUpheld({}, { blockHash: r.blockHash });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.args.reason, reason);
    assert.equal(events[0]!.args.reward, parseEther("0.5"));
    assert.equal(events[0]!.args.kept, parseEther("0.5"));
    assert.equal((await f.rollup.read.getBatch([bad.index])).status, 2);
    assert.equal(await f.rollup.read.tip(), bad.index);
    assert.equal(await f.rollup.read.slashedKept(), parseEther("0.5"));
    const [, bond, , slashed] = await f.rollup.read.sequencers([keccak256(cheatKey)]);
    assert.equal(bond, 0n);
    assert.equal(slashed, true);
    const after = await publicClient.getBalance({ address: challenger.account.address });
    assert.equal(after - before, parseEther("0.5") - r.gasUsed * r.effectiveGasPrice, "the challenger gets half the bond");
    return r.gasUsed;
  }

  it("upholds a challenge against a voucher with a forged payer signature (theft) and slashes the bond", async () => {
    const f = await funded();
    // The test sequencer moves 2 QOR from the payer to the payee with a signature it made itself.
    const ops = await build(f.state.clone(), [voucher(f.domain, parseEther("2"), cheatKey)], ctxFor(f.domain, f.deposits, { trustAll: true }));
    const { bad, verdict } = await postAndJudge(f, ops);
    assert.equal(verdict.opIndex, 0);
    assert.match(verdict.reason, /bad payer signature/);
    const gas = await assertUpheld(f, bad, verdict.opIndex, verdict.witnesses, INVALID_OP);
    console.log(`      gas: challenge (forged signature) ${gas}  [mock PQC]`);
    // The slashed key can post nothing more; the honest sequencer continues from batch 0.
    await assert.rejects(submit(f.rollup, ops, cheatKey, cheatOperator), /SequencerSlashed/);
    const b = await submit(f.rollup, await build(f.state, [voucher(f.domain, parseEther("0.002"))], f.ctx));
    assert.equal((await f.rollup.read.getBatch([b.index])).prevStateRoot, (await f.rollup.read.getBatch([0n])).stateRoot);
  });

  it("upholds a challenge against a replayed voucher (total not above what is settled)", async () => {
    const f = await funded();
    // The payer's real 0.001 voucher from batch 0, posted again as if it paid a second time.
    const replayed = decodeBatch(f.b0.data)[1] as Extract<L2Op, { kind: "voucher" }>;
    const fake = f.state.clone();
    await fake.apply({ kind: "deposit", index: 0n }, minting(f.domain, Q, parseEther("0.001")));
    const { bad, verdict } = await postAndJudge(f, [{ ...replayed, postRoot: fake.root() }]);
    assert.match(verdict.reason, /does not exceed the settled/);
    await assertUpheld(f, bad, verdict.opIndex, verdict.witnesses, INVALID_OP);
  });

  it("upholds a challenge against a voucher that spends more than the payer holds", async () => {
    const f = await funded();
    // Correctly signed by the payer, but 50 QOR is far above its 4.999 balance; the cheat credits the payee anyway.
    const fake = f.state.clone();
    await fake.apply({ kind: "deposit", index: 0n }, minting(f.domain, Q, parseEther("50")));
    const { bad, verdict } = await postAndJudge(f, [{ ...voucher(f.domain, parseEther("50")), postRoot: fake.root() }]);
    assert.match(verdict.reason, /payer balance/);
    assert.equal(verdict.witnesses.length, 2);
    await assertUpheld(f, bad, verdict.opIndex, verdict.witnesses, INVALID_OP);
  });

  it("upholds a challenge against a valid step whose published state root is wrong", async () => {
    const f = await funded();
    const honest = f.state.clone();
    const okOps = await build(honest, [voucher(f.domain, parseEther("0.5"))], f.ctx);
    // The withdrawal itself is valid, but the root after it inflates the payee by 1 QOR.
    const w = withdrawal(f.domain, parseEther("0.2"), 0n);
    const inflated = honest.clone();
    await inflated.apply(w, f.ctx);
    await inflated.apply({ kind: "deposit", index: 0n }, minting(f.domain, Q, parseEther("1")));
    const ops: L2Op[] = [...okOps, { ...w, postRoot: inflated.root() }];
    const { bad, verdict } = await postAndJudge(f, ops);
    assert.equal(verdict.opIndex, 1);
    assert.equal(verdict.invalid, false);
    const gas = await assertUpheld(f, bad, verdict.opIndex, verdict.witnesses, WRONG_ROOT);
    console.log(`      gas: challenge (wrong root after a withdrawal) ${gas}  [mock PQC]`);
    // A rejected batch's withdrawal is never payable.
    await networkHelpers.time.increase(Number(WINDOW) + 1);
    const ws = batchWithdrawals(ops);
    await viem.assertions.revertWithCustomError(
      f.rollup.write.claim([bad.index, 0n, ws[0]!.account, ws[0]!.recipient, ws[0]!.amount, ws[0]!.nonce, withdrawalProof(ws, 0)]),
      f.rollup,
      "NotFinal",
    );
  });

  for (const [name, make] of [
    ["a signature by another key", (d: RollupDomain) => withdrawal(d, parseEther("0.0005"), 0n, { signer: payerKey })],
    ["a nonce already used", (d: RollupDomain) => withdrawal(d, parseEther("0.0005"), 3n)],
    ["more than the balance", (d: RollupDomain) => withdrawal(d, parseEther("0.5"), 0n)],
  ] as const) {
    it(`upholds a challenge against a withdrawal with ${name}`, async () => {
      const f = await funded();
      const fake = f.state.clone();
      await fake.apply({ kind: "deposit", index: 0n }, minting(f.domain, stranger.account.address, 1n));
      const { bad, verdict } = await postAndJudge(f, [{ ...make(f.domain), postRoot: fake.root() }]);
      assert.equal(verdict.invalid, true);
      await assertUpheld(f, bad, verdict.opIndex, verdict.witnesses, INVALID_OP);
    });
  }

  it("rejects the challenged batch and every later one, and makes their deposits consumable again", async () => {
    const f = await funded();
    const cheatState = f.state.clone();
    const ops = await build(cheatState, [voucher(f.domain, parseEther("1"), cheatKey)], ctxFor(f.domain, f.deposits, { trustAll: true }));
    const bad = await submit(f.rollup, ops, cheatKey, cheatOperator);
    await f.rollup.write.deposit([Q], { value: parseEther("1"), account: payee.account });
    const deposits = [...f.deposits, { account: Q, amount: parseEther("1") }];
    const b2 = await submit(f.rollup, await build(cheatState, [{ kind: "deposit", index: 1n }], ctxFor(f.domain, deposits)));
    assert.equal(await f.rollup.read.nextDeposit(), 2n);
    const verdict = await replayBatch(f.state, decodeBatch(bad.data), ctxFor(f.domain, deposits));
    if (verdict.ok) throw new Error("expected fraud");
    await f.rollup.write.challenge([bad.index, bad.data, BigInt(verdict.opIndex), verdict.witnesses], { account: challenger.account });
    assert.equal((await f.rollup.read.getBatch([b2.index])).status, 2);
    assert.equal(await f.rollup.read.tip(), 1n);
    assert.equal(await f.rollup.read.nextDeposit(), 1n);
    // The honest sequencer re-includes deposit 1 on top of batch 0.
    const again = await submit(f.rollup, await build(f.state, [{ kind: "deposit", index: 1n }], ctxFor(f.domain, deposits)));
    assert.equal((await f.rollup.read.getBatch([again.index])).status, 1);
  });

  it("refuses challenges with forged witnesses, on honest steps, with other data, or after the window", async () => {
    const f = await funded();
    const ops = await build(f.state.clone(), [voucher(f.domain, parseEther("2"), cheatKey)], ctxFor(f.domain, f.deposits, { trustAll: true }));
    const { bad, verdict } = await postAndJudge(f, ops);
    const honest = await new L2State().apply({ kind: "deposit", index: 0n }, f.ctx);
    await viem.assertions.revertWithCustomError(f.rollup.write.challenge([0n, f.b0.data, 0n, honest.witnesses]), f.rollup, "NoFraud");
    // A forged witness (a balance the payer never had) is refused, not taken as proof.
    await viem.assertions.revertWithCustomError(f.rollup.write.challenge([0n, f.b0.data, 0n, [{ ...honest.witnesses[0]!, a: 123n }]]), f.rollup, "BadWitness");
    await viem.assertions.revertWithCustomError(f.rollup.write.challenge([bad.index, f.b0.data, 0n, verdict.witnesses]), f.rollup, "WrongData");
    await viem.assertions.revertWithCustomError(f.rollup.write.challenge([bad.index, bad.data, 5n, verdict.witnesses]), f.rollup, "BadOpIndex");
    await networkHelpers.time.increase(Number(WINDOW) + 1);
    await viem.assertions.revertWithCustomError(f.rollup.write.challenge([bad.index, bad.data, 0n, verdict.witnesses]), f.rollup, "WindowClosed");
  });

  // ---------------------------------------------------------------- QoreX (QoreSign) signatures

  it("accepts vouchers and withdrawals signed in QoreX's signArbitrary form, bound to this chain id only", async () => {
    const f = await funded();
    assert.equal(await f.rollup.read.qoreSignChainId(), COSMOS_CHAIN);
    const voucherMsg = voucherMessage(f.domain, P, Q, parseEther("0.5"));
    assert.equal(await f.rollup.read.qoreSignMessage([voucherMsg]), qoreSignBytes(COSMOS_CHAIN, voucherMsg));
    // Both authorizations signed the way a browser wallet does.
    const v: Voucher = { ...voucher(f.domain, parseEther("0.5")), sig: mockSign(payerKey, qoreSignBytes(COSMOS_CHAIN, voucherMsg)) };
    const wMsg = withdrawMessage(f.domain, Q, Q, parseEther("0.1"), 0n);
    const w: Withdraw = { ...withdrawal(f.domain, parseEther("0.1"), 0n), sig: mockSign(payeeKey, qoreSignBytes(COSMOS_CHAIN, wMsg)) };
    const parent = f.state.clone();
    const ops = await build(f.state, [v, w], f.ctx);
    const b = await submit(f.rollup, ops);
    // Honest steps: the contract re-executes them (QoreSign form accepted) and finds nothing.
    const s1 = await parent.clone().apply(v, f.ctx);
    await viem.assertions.revertWithCustomError(f.rollup.write.challenge([b.index, b.data, 0n, s1.witnesses]), f.rollup, "NoFraud");
    const afterV = parent.clone();
    await afterV.apply(v, f.ctx);
    const s2 = await afterV.clone().apply(w, f.ctx);
    await viem.assertions.revertWithCustomError(f.rollup.write.challenge([b.index, b.data, 1n, s2.witnesses]), f.rollup, "NoFraud");
    // The same form signed for another chain id is not an authorization here.
    const other = await funded();
    const foreign: Voucher = { ...voucher(other.domain, parseEther("0.5")), sig: mockSign(payerKey, qoreSignBytes("qorechain-vladi", voucherMessage(other.domain, P, Q, parseEther("0.5")))) };
    const fake = other.state.clone();
    await fake.apply({ kind: "deposit", index: 0n }, minting(other.domain, Q, 1n));
    const { bad, verdict } = await postAndJudge(other, [{ ...foreign, postRoot: fake.root() }]);
    assert.match(verdict.reason, /bad payer signature/);
    await assertUpheld(other, bad, verdict.opIndex, verdict.witnesses, INVALID_OP);
  });

  // ---------------------------------------------------------------- bonds and edges

  it("returns a bond only to its owner, after every batch of the sequencer is past its window", async () => {
    const f = await funded();
    const id = keccak256(seqKey);
    await viem.assertions.revertWithCustomError(f.rollup.write.unbond([id], { account: stranger.account }), f.rollup, "NotSequencerOwner");
    await viem.assertions.revertWithCustomError(f.rollup.write.unbond([id], { account: operator.account }), f.rollup, "StillChallengeable");
    await networkHelpers.time.increase(Number(WINDOW) + 1);
    await viem.assertions.balancesHaveChanged(f.rollup.write.unbond([id], { account: operator.account }), [{ address: f.rollup.address, amount: -parseEther("1") }]);
    await assert.rejects(submit(f.rollup, await build(f.state, [voucher(f.domain, parseEther("0.002"))], f.ctx)), /NotBonded/);
  });

  it("refuses zero deposits and claims on unknown batches", async () => {
    const f = await funded();
    await viem.assertions.revertWithCustomError(f.rollup.write.deposit([P], { value: 0n }), f.rollup, "ZeroAmount");
    await viem.assertions.revertWithCustomError(f.rollup.write.claim([9n, 0n, Q, Q, 1n, 0n, []]), f.rollup, "NotFinal");
    assert.equal(await f.rollup.read.depositCount(), 1n);
    assert.equal(await f.rollup.read.totalDeposited(), parseEther("5"));
  });
});
