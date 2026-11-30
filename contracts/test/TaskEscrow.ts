import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { concat, encodePacked, keccak256, parseEther, toHex, type Address, type Hex } from "viem";

// Real QoreChain precompile addresses: the mock is installed exactly where TaskEscrow looks.
const PQC_VERIFY: Address = "0x0000000000000000000000000000000000000a01";
const PQC_KEYS: Address = "0x0000000000000000000000000000000000000a02";

describe("TaskEscrow", async () => {
  const { viem, networkHelpers } = await network.create();
  const publicClient = await viem.getPublicClient();
  const [owner, agent, gateway, provider, stranger] = await viem.getWalletClients();
  const gatewayKey = toHex("stand-in for the gateway's 2592-byte ML-DSA-87 public key");
  const otherKey = toHex("an attacker's key");
  const taskId = keccak256(toHex("task-1"));
  const ONE = parseEther("1");

  // MockQorePQC's stand-in signature: keccak256(pubkey ++ message).
  const mockSign = (pubkey: Hex, message: Hex): Hex => keccak256(concat([pubkey, message]));

  async function deployFixture() {
    const mock = await viem.deployContract("MockQorePQC");
    const code = await publicClient.getCode({ address: mock.address });
    await networkHelpers.setCode(PQC_VERIFY, code!);
    await networkHelpers.setCode(PQC_KEYS, code!);
    const keys = await viem.getContractAt("MockQorePQC", PQC_KEYS);
    await keys.write.setKey([gateway.account.address, gatewayKey, true]);

    const escrow = await viem.deployContract("TaskEscrow");
    const expiresAt = BigInt((await networkHelpers.time.latest()) + 3600);
    await escrow.write.openTask(
      [taskId, agent.account.address, gateway.account.address, ONE, expiresAt, [provider.account.address]],
      { value: parseEther("3"), account: owner.account },
    );
    return { escrow, keys, expiresAt };
  }
  type Escrow = Awaited<ReturnType<typeof deployFixture>>["escrow"];

  /** A gateway-signed receipt, ready to pass to charge(). */
  async function receipt(
    escrow: Escrow,
    r: { id?: string; to?: Address; amount?: bigint; signAmount?: bigint; key?: Hex } = {},
  ) {
    const receiptId = keccak256(toHex(r.id ?? "receipt-1"));
    const to = r.to ?? provider.account.address;
    const amount = r.amount ?? parseEther("0.5");
    const resultHash = keccak256(toHex("tool result"));
    const signed = await escrow.read.receiptMessage([taskId, receiptId, to, r.signAmount ?? amount, resultHash]);
    return [taskId, receiptId, to, amount, resultHash, mockSign(r.key ?? gatewayKey, signed)] as const;
  }

  it("builds the receipt message bound to chain, contract and task", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    const receiptId = keccak256(toHex("r"));
    const resultHash = keccak256(toHex("x"));
    const expected = encodePacked(
      ["string", "uint256", "address", "bytes32", "bytes32", "address", "uint256", "bytes32"],
      ["Qorax:receipt:v1", BigInt(await publicClient.getChainId()), escrow.address, taskId, receiptId, provider.account.address, ONE, resultHash],
    );
    assert.equal(await escrow.read.receiptMessage([taskId, receiptId, provider.account.address, ONE, resultHash]), expected);
  });

  it("pays an approved provider against a valid gateway receipt", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    const args = await receipt(escrow);
    await viem.assertions.balancesHaveChanged(escrow.write.charge(args, { account: agent.account }), [
      { address: provider.account.address, amount: parseEther("0.5") },
      { address: escrow.address, amount: -parseEther("0.5") },
    ]);
    const [, , , , closed, budget, , spent] = await escrow.read.tasks([taskId]);
    assert.equal(closed, false);
    assert.equal(budget, parseEther("2.5"));
    assert.equal(spent, parseEther("0.5"));
  });

  it("emits Charged with the receipt details", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    const args = await receipt(escrow);
    await viem.assertions.emitWithArgs(escrow.write.charge(args, { account: agent.account }), escrow, "Charged", [
      taskId,
      args[1],
      provider.account.address,
      parseEther("0.5"),
      args[4],
    ]);
  });

  it("settles each receipt only once", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    const args = await receipt(escrow);
    await escrow.write.charge(args, { account: agent.account });
    await viem.assertions.revertWithCustomError(escrow.write.charge(args, { account: agent.account }), escrow, "ReceiptAlreadySettled");
  });

  it("lets only the task's agent charge", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    await viem.assertions.revertWithCustomError(escrow.write.charge(await receipt(escrow), { account: stranger.account }), escrow, "NotAgent");
  });

  it("refuses to pay a provider the owner did not approve", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    const args = await receipt(escrow, { to: stranger.account.address });
    await viem.assertions.revertWithCustomError(escrow.write.charge(args, { account: agent.account }), escrow, "ProviderNotApproved");
  });

  it("caps every call at perCallCap", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    const args = await receipt(escrow, { amount: parseEther("1.5") });
    await viem.assertions.revertWithCustomErrorWithArgs(escrow.write.charge(args, { account: agent.account }), escrow, "OverPerCallCap", [
      parseEther("1.5"),
      ONE,
    ]);
  });

  it("never spends more than the deposited budget", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    for (const id of ["a", "b", "c"]) await escrow.write.charge(await receipt(escrow, { id, amount: ONE }), { account: agent.account });
    const args = await receipt(escrow, { id: "d", amount: parseEther("0.5") });
    await viem.assertions.revertWithCustomErrorWithArgs(escrow.write.charge(args, { account: agent.account }), escrow, "OverBudget", [
      parseEther("0.5"),
      0n,
    ]);
  });

  it("rejects a receipt signed with another key", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    const args = await receipt(escrow, { key: otherKey });
    await viem.assertions.revertWithCustomError(escrow.write.charge(args, { account: agent.account }), escrow, "BadReceiptSignature");
  });

  it("rejects a receipt whose amount was altered after signing", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    const args = await receipt(escrow, { amount: parseEther("0.9"), signAmount: parseEther("0.5") });
    await viem.assertions.revertWithCustomError(escrow.write.charge(args, { account: agent.account }), escrow, "BadReceiptSignature");
  });

  it("requires the gateway's key to be registered and proven on chain", async () => {
    const { escrow, keys } = await networkHelpers.loadFixture(deployFixture);
    await keys.write.setKey([gateway.account.address, "0x", false]);
    await viem.assertions.revertWithCustomError(escrow.write.charge(await receipt(escrow), { account: agent.account }), escrow, "GatewayKeyNotRegistered");
    await keys.write.setKey([gateway.account.address, gatewayKey, false]);
    await viem.assertions.revertWithCustomError(escrow.write.charge(await receipt(escrow), { account: agent.account }), escrow, "GatewayKeyNotProven");
  });

  it("fails closed when the PQC precompile is not active", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    const args = await receipt(escrow);
    await networkHelpers.setCode(PQC_VERIFY, "0x");
    await assert.rejects(escrow.write.charge(args, { account: agent.account }));
  });

  it("stops all charges after expiry", async () => {
    const { escrow, expiresAt } = await networkHelpers.loadFixture(deployFixture);
    const args = await receipt(escrow);
    await networkHelpers.time.increaseTo(expiresAt + 1n);
    await viem.assertions.revertWithCustomError(escrow.write.charge(args, { account: agent.account }), escrow, "TaskExpired");
  });

  it("lets only the owner close early, and anyone after expiry, always refunding the owner", async () => {
    const { escrow, expiresAt } = await networkHelpers.loadFixture(deployFixture);
    await escrow.write.charge(await receipt(escrow), { account: agent.account });
    await viem.assertions.revertWithCustomError(escrow.write.close([taskId], { account: stranger.account }), escrow, "NotOwner");

    await networkHelpers.time.increaseTo(expiresAt + 1n);
    await viem.assertions.balancesHaveChanged(escrow.write.close([taskId], { account: stranger.account }), [
      { address: owner.account.address, amount: parseEther("2.5") },
      { address: escrow.address, amount: -parseEther("2.5") },
    ]);
    await viem.assertions.revertWithCustomError(escrow.write.close([taskId], { account: owner.account }), escrow, "TaskIsClosed");
    await viem.assertions.revertWithCustomError(escrow.write.charge(await receipt(escrow, { id: "late" }), { account: agent.account }), escrow, "TaskIsClosed");
  });

  it("refuses a duplicate task id and a past expiry", async () => {
    const { escrow } = await networkHelpers.loadFixture(deployFixture);
    const later = BigInt((await networkHelpers.time.latest()) + 60);
    await viem.assertions.revertWithCustomError(
      escrow.write.openTask([taskId, agent.account.address, gateway.account.address, ONE, later, []]),
      escrow,
      "TaskExists",
    );
    await viem.assertions.revertWithCustomError(
      escrow.write.openTask([keccak256(toHex("task-2")), agent.account.address, gateway.account.address, ONE, 1n, []]),
      escrow,
      "BadExpiry",
    );
  });
});
