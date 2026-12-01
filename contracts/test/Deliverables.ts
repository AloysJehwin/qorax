import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { network } from "hardhat";
import { bytesToHex, concat, keccak256, parseEther, toHex, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
// The client code under test: the same functions the agent and the owner run on testnet.
import { deriveUnifiedAccount, evmToQor } from "@qorechain/sdk";
import {
  anchorDeliverable,
  acceptDeliverable,
  deliverableSignBytes,
  deliverableUri,
  deriveOwnerKemKeypair,
  openDeliverableFile,
  publishOwnerKemKey,
  readOwnerKemKey,
  sealDeliverable,
  verifyDeliverable,
} from "../../packages/core/src/deliver.ts";
import { deliverableConnectImpl, fetchSealedFromChain, postSealedData } from "../../packages/core/src/deliver-data.ts";
import type { QoreNetwork } from "../../packages/core/src/network.ts";

const PQC_VERIFY: Address = "0x0000000000000000000000000000000000000a01";
const PQC_KEYS: Address = "0x0000000000000000000000000000000000000a02";
// Only the endpoints are unused here: every call below gets the local chain's clients.
const net: QoreNetwork = {
  name: "testnet",
  chainId: "qorechain-diana",
  evmChainId: 31337,
  rest: "http://unused",
  rpc: "http://unused",
  evmRpc: "http://unused",
  explorer: "https://explore.qore.network",
};
const PHRASE = `${"abandon ".repeat(23)}art`;

describe("Deliverables: DeliverableData, the registry interface and the Qorax client", async () => {
  const { viem, networkHelpers } = await network.create();
  const publicClient = (await viem.getPublicClient()) as unknown as PublicClient;
  const [owner, agent, gateway, provider, stranger] = await viem.getWalletClients();
  const asWallet = (w: unknown) => w as WalletClient;
  const agentKey = toHex("stand-in for the agent's 2592-byte ML-DSA-87 public key");
  const otherKey = toHex("an attacker's key");
  const taskId = keccak256(toHex("task-1"));
  const realRegistries = new Set<string>();
  after(() => console.log(`    (ran against ${realRegistries.size ? `the real ${[...realRegistries].join(" and ")}` : "the registry stand-ins"})`));

  // MockQorePQC's stand-in signature: keccak256(pubkey ++ message).
  const mockSign = (pubkey: Hex) => (message: Uint8Array): Hex => keccak256(concat([pubkey, bytesToHex(message)]));
  const mockVerify = (k: Uint8Array, m: Uint8Array, s: Uint8Array) => bytesToHex(s) === keccak256(concat([bytesToHex(k), bytesToHex(m)]));

  const ownerAccount = await deriveUnifiedAccount(PHRASE, 0);
  const ownerSealKeys = deriveOwnerKemKeypair(ownerAccount, PHRASE);
  const report = new TextEncoder().encode("# Pricing\n\nNotion $10, Asana $10.99, ClickUp $7.\n".repeat(30));
  // The client functions need only privateKey/pqc when no wallet is injected; here one always is.
  const agentAcc = { privateKey: "0x", cosmos: "qor1agent", pqc: { secretKey: new Uint8Array(), publicKey: new Uint8Array() } } as never;

  async function deployFixture() {
    const mock = await viem.deployContract("MockQorePQC");
    const code = await publicClient.getCode({ address: mock.address });
    await networkHelpers.setCode(PQC_VERIFY, code!);
    await networkHelpers.setCode(PQC_KEYS, code!);
    const keys = await viem.getContractAt("MockQorePQC", PQC_KEYS);
    await keys.write.setKey([agent.account.address, agentKey, true]);

    const escrow = await viem.deployContract("TaskEscrow");
    const expiresAt = BigInt((await networkHelpers.time.latest()) + 3600);
    await escrow.write.openTask([taskId, agent.account.address, gateway.account.address, parseEther("1"), expiresAt, [provider.account.address]], {
      value: parseEther("2"),
      account: owner.account,
    });
    // AgentRegistry checks an address's own ML-DSA-87 key when it registers itself.
    await keys.write.setKey([owner.account.address, toHex("stand-in for the owner's ML-DSA-87 key"), true]);
    const registry = await deployRealOr("DeliverableRegistry", () => viem.deployContract("DeliverableRegistryStandIn", [escrow.address]), [escrow.address]);
    const data = await viem.deployContract("DeliverableData");
    const agents = await deployRealOr("AgentRegistry", () => viem.deployContract("AgentRegistryStandIn"), [escrow.address]);
    return { escrow, registry, data, agents, keys };
  }

  /**
   * The real registries once they are compiled in this tree (after the merge), so this whole
   * suite then runs against them; until then the stand-ins, which mirror their interface.
   */
  async function deployRealOr<T>(name: string, standIn: () => Promise<T>, args: unknown[]): Promise<T> {
    try {
      const real = (await viem.deployContract(name as never, args as never)) as T;
      realRegistries.add(name);
      return real;
    } catch (e) {
      if (!/HHE1000|not found/.test(e instanceof Error ? e.message : String(e))) throw e;
      return standIn();
    }
  }

  /** The agent's side: seal to the owner's published key, post the bytes, anchor. */
  async function deliver(f: Awaited<ReturnType<typeof deployFixture>>) {
    await publishOwnerKemKey(net, { privateKey: "0x", evm: owner.account.address, cosmos: evmToQor(owner.account.address) }, f.agents.address, ownerSealKeys.publicKey, {
      publicClient,
      walletClient: asWallet(owner),
    });
    const ownerKey = await readOwnerKemKey(net, f.agents.address, owner.account.address, { publicClient });
    assert.ok(ownerKey);
    const sealed = sealDeliverable(report, ownerKey, { name: "report.md", mime: "text/markdown" });
    const posted = await postSealedData(net, agentAcc, f.data.address, sealed.sealed, { publicClient, walletClient: asWallet(agent) });
    const anchored = await anchorDeliverable(
      net,
      agentAcc,
      f.registry.address,
      { taskId, contentHash: sealed.contentHash, sealedHash: sealed.sealedHash },
      { publicClient, walletClient: asWallet(agent), sign: mockSign(agentKey) },
    );
    return { sealed, posted, anchored };
  }

  it("signs exactly the bytes the contract's deliverableMessage returns", async () => {
    const { registry } = await networkHelpers.loadFixture(deployFixture);
    const contentHash = keccak256(toHex("content"));
    const sealedHash = keccak256(toHex("sealed"));
    const uri = deliverableUri(sealedHash);
    const onChain = await registry.read.deliverableMessage([taskId, contentHash, sealedHash, uri]);
    const offChain = deliverableSignBytes(await publicClient.getChainId(), registry.address, taskId, contentHash, sealedHash, uri);
    assert.equal(onChain, bytesToHex(offChain));
  });

  it("anchors a sealed deliverable, mints it to the task owner, and verifies from the chain alone", async () => {
    const f = await networkHelpers.loadFixture(deployFixture);
    const { sealed, posted, anchored } = await deliver(f);
    assert.equal(posted.alreadyPosted, false);
    assert.equal(anchored.tokenId, 1n);
    assert.equal(anchored.uri, `qorax://${sealed.sealedHash}`);
    assert.equal((await f.registry.read.ownerOf([1n])).toLowerCase(), owner.account.address.toLowerCase());
    assert.equal(await f.registry.read.balanceOf([owner.account.address]), 1n);

    // A third party with only the chain: record, escrow, signature, bytes.
    const v = await verifyDeliverable(net, f.registry.address, 1n, (r) => fetchSealedFromChain(net, f.data.address, r.sealedHash, { publicClient }), {
      publicClient,
      verifySignature: mockVerify,
    });
    assert.deepEqual(v.problems, []);
    assert.equal(v.ok, true);
    assert.deepEqual(v.checks, { record: "ok", uri: "ok", escrow: "ok", signature: "ok", sealedBytes: "ok" });
    assert.equal(v.record?.taskId, taskId);
    assert.equal(v.record?.owner.toLowerCase(), owner.account.address.toLowerCase());
    assert.equal(v.record?.anchorTx, anchored.txHash);

    // The owner opens it with the key derived from the phrase.
    const bytes = await fetchSealedFromChain(net, f.data.address, sealed.sealedHash, { publicClient });
    const opened = openDeliverableFile(ownerSealKeys, bytes!, { contentHash: v.record!.contentHash, sealedHash: v.record!.sealedHash });
    assert.deepEqual(opened.plaintext, report);
    assert.equal(opened.name, "report.md");
  });

  it("emits DeliverableAnchored with the hashes and uri", async () => {
    const f = await networkHelpers.loadFixture(deployFixture);
    const contentHash = keccak256(toHex("c"));
    const sealedHash = keccak256(toHex("s"));
    const uri = deliverableUri(sealedHash);
    const msg = await f.registry.read.deliverableMessage([taskId, contentHash, sealedHash, uri]);
    const sig = keccak256(concat([agentKey, msg]));
    await viem.assertions.emitWithArgs(
      f.registry.write.anchor([taskId, contentHash, sealedHash, uri, sig], { account: agent.account }),
      f.registry,
      "DeliverableAnchored",
      [taskId, 1n, contentHash, sealedHash, uri],
    );
  });

  it("lets only the task's agent anchor, with its own registered key, and only once per task and content", async () => {
    const f = await networkHelpers.loadFixture(deployFixture);
    const contentHash = keccak256(toHex("c"));
    const sealedHash = keccak256(toHex("s"));
    const uri = deliverableUri(sealedHash);
    const msg = await f.registry.read.deliverableMessage([taskId, contentHash, sealedHash, uri]);
    const good = keccak256(concat([agentKey, msg]));

    await viem.assertions.revertWithCustomError(
      f.registry.write.anchor([taskId, contentHash, sealedHash, uri, good], { account: stranger.account }),
      f.registry,
      "NotTaskAgent",
    );
    await viem.assertions.revertWithCustomError(
      f.registry.write.anchor([taskId, contentHash, sealedHash, uri, keccak256(concat([otherKey, msg]))], { account: agent.account }),
      f.registry,
      "BadPqcSignature",
    );
    await viem.assertions.revertWithCustomError(
      f.registry.write.anchor([keccak256(toHex("no-task")), contentHash, sealedHash, uri, good], { account: agent.account }),
      f.registry,
      "UnknownTask",
    );
    await f.registry.write.anchor([taskId, contentHash, sealedHash, uri, good], { account: agent.account });
    // The same file sealed again (new encapsulation, new sealed hash) is still a duplicate.
    const resealed = keccak256(toHex("s2"));
    const uri2 = deliverableUri(resealed);
    const msg2 = await f.registry.read.deliverableMessage([taskId, contentHash, resealed, uri2]);
    await viem.assertions.revertWithCustomErrorWithArgs(
      f.registry.write.anchor([taskId, contentHash, resealed, uri2, keccak256(concat([agentKey, msg2]))], { account: agent.account }),
      f.registry,
      "DeliverableAlreadyAnchored",
      [1n],
    );
  });

  it("publishes the owner's seal key once, then replaces it", async () => {
    const f = await networkHelpers.loadFixture(deployFixture);
    const who = { privateKey: "0x", evm: owner.account.address, cosmos: evmToQor(owner.account.address) };
    const deps = { publicClient, walletClient: asWallet(owner) };
    assert.equal(await readOwnerKemKey(net, f.agents.address, owner.account.address, { publicClient }), undefined);
    const first = await publishOwnerKemKey(net, who, f.agents.address, ownerSealKeys.mlkemPublicKey, deps);
    assert.equal(first.updated, false);
    assert.deepEqual(await readOwnerKemKey(net, f.agents.address, owner.account.address, { publicClient }), ownerSealKeys.mlkemPublicKey);
    const second = await publishOwnerKemKey(net, who, f.agents.address, ownerSealKeys.publicKey, deps);
    assert.equal(second.updated, true);
    assert.deepEqual(await readOwnerKemKey(net, f.agents.address, owner.account.address, { publicClient }), ownerSealKeys.publicKey);
    await assert.rejects(publishOwnerKemKey(net, who, f.agents.address, new Uint8Array(10), deps), /seal key/);
  });

  it("refuses an agent whose ML-DSA-87 key is missing or unproven", async () => {
    const f = await networkHelpers.loadFixture(deployFixture);
    const sealedHash = keccak256(toHex("s"));
    const args = [taskId, keccak256(toHex("c")), sealedHash, deliverableUri(sealedHash), "0x00"] as const;
    await f.keys.write.setKey([agent.account.address, "0x", false]);
    await viem.assertions.revertWithCustomError(f.registry.write.anchor(args, { account: agent.account }), f.registry, "SignerKeyNotRegistered");
    await f.keys.write.setKey([agent.account.address, agentKey, false]);
    await viem.assertions.revertWithCustomError(f.registry.write.anchor(args, { account: agent.account }), f.registry, "SignerKeyNotProven");
  });

  it("lets only the owner accept, once", async () => {
    const f = await networkHelpers.loadFixture(deployFixture);
    await deliver(f);
    await viem.assertions.revertWithCustomError(f.registry.write.accept([1n], { account: stranger.account }), f.registry, "NotTaskOwner");
    await viem.assertions.emitWithArgs(
      acceptDeliverable(net, { privateKey: "0x" }, f.registry.address, 1n, { publicClient, walletClient: asWallet(owner) }).then((r) => r.txHash),
      f.registry,
      "DeliverableAccepted",
      [taskId, 1n, owner.account.address],
    );
    await viem.assertions.revertWithCustomError(f.registry.write.accept([1n], { account: owner.account }), f.registry, "AlreadyAccepted");
    await viem.assertions.revertWithCustomError(f.registry.write.accept([9n], { account: owner.account }), f.registry, "UnknownDeliverable");
  });

  it("gives Qore Connect a JSON verdict and finds a task's token", async () => {
    const f = await networkHelpers.loadFixture(deployFixture);
    const { sealed } = await deliver(f);
    const impl = deliverableConnectImpl({ data: f.data.address, escrow: f.escrow.address, deps: { publicClient, verifySignature: mockVerify } });
    assert.equal(await impl.tokenForTask(net, f.registry.address, taskId), 1n);
    assert.equal(await impl.tokenForTask(net, f.registry.address, keccak256(toHex("other-task"))), undefined);
    const v = await impl.verify(net, f.registry.address, 1n);
    // What the MCP tool returns must survive JSON (no bigints, no null record).
    const roundTrip = JSON.parse(JSON.stringify(v)) as typeof v;
    assert.equal(roundTrip.ok, true);
    assert.equal(roundTrip.record?.tokenId, "1");
    assert.equal(roundTrip.record?.sealedHash, sealed.sealedHash);
    assert.equal(roundTrip.checks.sealedBytes, "ok");
    const missing = await impl.verify(net, f.registry.address, 5n);
    assert.equal(missing.ok, false);
    assert.equal("record" in missing, false);
  });

  it("flags swapped bytes, a forged signature and unknown tokens when verifying", async () => {
    const f = await networkHelpers.loadFixture(deployFixture);
    await deliver(f);
    const swapped = await verifyDeliverable(net, f.registry.address, 1n, new Uint8Array([1, 2, 3]), { publicClient, verifySignature: mockVerify });
    assert.equal(swapped.ok, false);
    assert.equal(swapped.checks.sealedBytes, "failed");
    assert.equal(swapped.checks.signature, "ok");

    const forged = await verifyDeliverable(net, f.registry.address, 1n, undefined, { publicClient, verifySignature: () => false });
    assert.equal(forged.ok, false);
    assert.equal(forged.checks.signature, "failed");

    // The agent rotated to a key that never signed this: re-verification fails off chain.
    await f.keys.write.setKey([agent.account.address, otherKey, true]);
    const rotated = await verifyDeliverable(net, f.registry.address, 1n, undefined, { publicClient, verifySignature: mockVerify });
    assert.equal(rotated.checks.signature, "failed");

    const missing = await verifyDeliverable(net, f.registry.address, 7n, undefined, { publicClient, verifySignature: mockVerify });
    assert.equal(missing.ok, false);
    assert.equal(missing.record, null);
  });

  it("DeliverableData indexes bytes by their own sha256, once, and refuses empty posts", async () => {
    const f = await networkHelpers.loadFixture(deployFixture);
    const bytes = new Uint8Array([7, 7, 7, 7]);
    const first = await postSealedData(net, agentAcc, f.data.address, bytes, { publicClient, walletClient: asWallet(stranger) });
    const again = await postSealedData(net, agentAcc, f.data.address, bytes, { publicClient, walletClient: asWallet(agent) });
    assert.equal(again.alreadyPosted, true);
    assert.equal(again.blockNumber, first.blockNumber);
    assert.deepEqual(await fetchSealedFromChain(net, f.data.address, first.sealedHash, { publicClient }), bytes);
    assert.equal(await fetchSealedFromChain(net, f.data.address, keccak256(toHex("nothing")), { publicClient }), undefined);
    await viem.assertions.revertWithCustomError(f.data.write.post(["0x"]), f.data, "Empty");
    await viem.assertions.emitWithArgs(f.data.write.post(["0x0102"]), f.data, "Posted", [
      "0xa12871fee210fb8619291eaea194581cbd2531e4b23759d225f6806923f63222",
      owner.account.address,
      2n,
    ]);
  });
});
