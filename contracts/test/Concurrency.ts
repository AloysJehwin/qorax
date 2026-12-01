/**
 * Spend enforcement under concurrency (blueprint 14: "concurrent agents exceed shared
 * budget"; blueprint 19: "maximum spend enforcement under concurrent execution").
 *
 * Automining is switched off, every charge is sent at once with explicit nonces, and one
 * block mines them all, so the contract sees them back to back in a single block. Whatever
 * the order, the task never pays out more than its deposit.
 *
 * With QORAX_METRICS_OUT set, the measured counts are written there as JSON (pnpm metrics).
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { concat, keccak256, parseEther, toHex, type Address, type Hex } from "viem";

const PQC_VERIFY: Address = "0x0000000000000000000000000000000000000a01";
const PQC_KEYS: Address = "0x0000000000000000000000000000000000000a02";
const results: Record<string, unknown> = {};

describe("TaskEscrow under concurrent charges", async () => {
  const { viem, networkHelpers } = await network.create();
  const publicClient = await viem.getPublicClient();
  const [owner, agent, gateway, provider, stranger, agentB] = await viem.getWalletClients();
  const gatewayKey = toHex("stand-in for the gateway's ML-DSA-87 public key");
  const mockSign = (pubkey: Hex, message: Hex): Hex => keccak256(concat([pubkey, message]));

  async function deploy() {
    const mock = await viem.deployContract("MockQorePQC");
    const code = await publicClient.getCode({ address: mock.address });
    await networkHelpers.setCode(PQC_VERIFY, code!);
    await networkHelpers.setCode(PQC_KEYS, code!);
    const keys = await viem.getContractAt("MockQorePQC", PQC_KEYS);
    await keys.write.setKey([gateway.account.address, gatewayKey, true]);
    const escrow = await viem.deployContract("TaskEscrow");
    return { escrow };
  }
  type Escrow = Awaited<ReturnType<typeof deploy>>["escrow"];

  async function open(escrow: Escrow, label: string, agentAddr: Address, budget: bigint, perCall: bigint) {
    const taskId = keccak256(toHex(label));
    const expiresAt = BigInt((await networkHelpers.time.latest()) + 3600);
    await escrow.write.openTask([taskId, agentAddr, gateway.account.address, perCall, expiresAt, [provider.account.address]], { value: budget, account: owner.account });
    return taskId;
  }

  async function signed(escrow: Escrow, taskId: Hex, id: string, amount: bigint) {
    const receiptId = keccak256(toHex(id));
    const resultHash = keccak256(toHex(`result ${id}`));
    const msg = await escrow.read.receiptMessage([taskId, receiptId, provider.account.address, amount, resultHash]);
    return [taskId, receiptId, provider.account.address, amount, resultHash, mockSign(gatewayKey, msg)] as const;
  }

  /** Send every call in the same block, nonces assigned up front, then mine once. */
  async function sameBlock(calls: { from: typeof agent; args: Awaited<ReturnType<typeof signed>> }[], escrow: Escrow) {
    await publicClient.request({ method: "evm_setAutomine" as never, params: [false] as never });
    const nonces = new Map<string, number>();
    const hashes: Hex[] = [];
    for (const c of calls) {
      const a = c.from.account.address;
      if (!nonces.has(a)) nonces.set(a, await publicClient.getTransactionCount({ address: a, blockTag: "pending" }));
      const nonce = nonces.get(a)!;
      nonces.set(a, nonce + 1);
      hashes.push(await escrow.write.charge(c.args, { account: c.from.account, gas: 400_000n, nonce }));
    }
    await publicClient.request({ method: "evm_mine" as never, params: [] as never });
    await publicClient.request({ method: "evm_setAutomine" as never, params: [true] as never });
    const receipts = await Promise.all(hashes.map((hash) => publicClient.getTransactionReceipt({ hash })));
    const blocks = new Set(receipts.map((r) => r.blockNumber));
    return { receipts, blocks: blocks.size, ok: receipts.filter((r) => r.status === "success").length, reverted: receipts.filter((r) => r.status === "reverted").length };
  }

  it("20 concurrent 1-QOR charges against a 3-QOR budget: exactly 3 settle, nothing more leaves", async () => {
    const { escrow } = await networkHelpers.loadFixture(deploy);
    const budget = parseEther("3");
    const task = await open(escrow, "concurrent-1", agent.account.address, budget, parseEther("1"));
    const before = await publicClient.getBalance({ address: provider.account.address });
    const calls = await Promise.all(Array.from({ length: 20 }, async (_, i) => ({ from: agent, args: await signed(escrow, task, `r${i}`, parseEther("1")) })));
    const r = await sameBlock(calls, escrow);
    const [, , , , , left, , spent] = await escrow.read.tasks([task]);
    const gained = (await publicClient.getBalance({ address: provider.account.address })) - before;

    assert.equal(r.blocks, 1, "all charges were mined in one block");
    assert.equal(r.ok, 3);
    assert.equal(r.reverted, 17);
    assert.equal(spent, budget);
    assert.equal(left, 0n);
    assert.equal(gained, budget, "the provider received exactly the budget");
    assert.equal(await publicClient.getBalance({ address: escrow.address }), 0n);
    results.singleTask = { attempted: 20, settled: r.ok, reverted: r.reverted, blocks: r.blocks, budgetWei: budget.toString(), spentWei: spent.toString(), providerGainWei: gained.toString() };
  });

  it("two tasks charged in the same block stay within their own budgets, and a receipt id settles once", async () => {
    const { escrow } = await networkHelpers.loadFixture(deploy);
    const a = await open(escrow, "concurrent-a", agent.account.address, parseEther("2"), parseEther("0.5"));
    const b = await open(escrow, "concurrent-b", agentB.account.address, parseEther("1"), parseEther("0.5"));
    const calls = [
      // The same receipt presented twice in the block (a replay racing the original).
      { from: agent, args: await signed(escrow, a, "dup", parseEther("0.5")) },
      { from: agent, args: await signed(escrow, a, "dup", parseEther("0.5")) },
      ...(await Promise.all(Array.from({ length: 6 }, async (_, i) => ({ from: agent, args: await signed(escrow, a, `a${i}`, parseEther("0.5")) })))),
      ...(await Promise.all(Array.from({ length: 6 }, async (_, i) => ({ from: agentB, args: await signed(escrow, b, `b${i}`, parseEther("0.5")) })))),
      // A stranger tries to drain task a in the same block.
      ...(await Promise.all(Array.from({ length: 4 }, async (_, i) => ({ from: stranger, args: await signed(escrow, a, `s${i}`, parseEther("0.5")) })))),
    ];
    const r = await sameBlock(calls, escrow);
    const [, , , , , leftA, , spentA] = await escrow.read.tasks([a]);
    const [, , , , , leftB, , spentB] = await escrow.read.tasks([b]);
    assert.equal(r.blocks, 1);
    assert.equal(spentA, parseEther("2"), "task a pays out its 2 QOR and no more");
    assert.equal(spentB, parseEther("1"), "task b pays out its 1 QOR and no more");
    assert.equal(leftA + leftB, 0n);
    assert.equal(r.ok, 4 + 2, "4 charges of a (the replayed receipt once) and 2 of b");
    assert.equal(await escrow.read.receiptSettled([keccak256(toHex("dup"))]), true, "the receipt settled once");
    assert.equal(r.receipts[1]!.status, "reverted", "its replay in the same block was refused");
    results.twoTasks = { attempted: calls.length, settled: r.ok, reverted: r.reverted, blocks: r.blocks, budgetsWei: [parseEther("2").toString(), parseEther("1").toString()], spentWei: [spentA.toString(), spentB.toString()] };
    if (process.env.QORAX_METRICS_OUT) writeFileSync(process.env.QORAX_METRICS_OUT, JSON.stringify({ at: new Date().toISOString(), network: "hardhat (edr-simulated), MockQorePQC at the real precompile addresses", ...results }, null, 2));
  });
});
