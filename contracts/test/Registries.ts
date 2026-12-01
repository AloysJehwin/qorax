import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { concat, keccak256, parseEther, sha256, toHex, type Address, type Hex } from "viem";
import {
  deliverableMessage,
  grantHash,
  identityRegistrationMessage,
  publishMessage,
  qorAddressOf,
  receiptBatchMessage,
  receiptBatchRoot,
  sortCapabilityKeys,
  versionKey,
  type GrantTerms,
} from "../../packages/core/src/registry-messages.ts";

// Real QoreChain precompile addresses: the mock is installed exactly where the contracts look.
const PQC_VERIFY: Address = "0x0000000000000000000000000000000000000a01";
const PQC_KEYS: Address = "0x0000000000000000000000000000000000000a02";
const ZERO32: Hex = `0x${"0".repeat(64)}`;

describe("Qorax registries", async () => {
  const { viem, networkHelpers } = await network.create();
  const publicClient = await viem.getPublicClient();
  const chainId = await publicClient.getChainId();
  const [owner, agent, gateway, provider, stranger, validator, child] = await viem.getWalletClients();
  const KEY = {
    owner: toHex("owner ML-DSA-87 key (stand-in)"),
    agent: toHex("agent ML-DSA-87 key (stand-in)"),
    gateway: toHex("gateway ML-DSA-87 key (stand-in)"),
    child: toHex("child agent ML-DSA-87 key (stand-in)"),
    attacker: toHex("an attacker's key"),
  };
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
    await keys.write.setKey([owner.account.address, KEY.owner, true]);
    await keys.write.setKey([agent.account.address, KEY.agent, true]);
    await keys.write.setKey([gateway.account.address, KEY.gateway, true]);
    await keys.write.setKey([child.account.address, KEY.child, true]);

    const escrow = await viem.deployContract("TaskEscrow");
    const expiresAt = BigInt((await networkHelpers.time.latest()) + 3600);
    await escrow.write.openTask(
      [taskId, agent.account.address, gateway.account.address, ONE, expiresAt, [provider.account.address]],
      { value: parseEther("3"), account: owner.account },
    );
    const agents = await viem.deployContract("AgentRegistry", [escrow.address]);
    const caps = await viem.deployContract("CapabilityRegistry", [agents.address]);
    const policy = await viem.deployContract("PolicyManager", [escrow.address, caps.address]);
    const receipts = await viem.deployContract("ReceiptRegistry", [escrow.address]);
    const deliverables = await viem.deployContract("DeliverableRegistry", [escrow.address]);
    return { keys, escrow, expiresAt, agents, caps, policy, receipts, deliverables };
  }
  type Fx = Awaited<ReturnType<typeof deployFixture>>;

  const identity = (evmAddress: Address, mlkem: Hex = "0x") => ({
    qorAddress: qorAddressOf(evmAddress),
    evmAddress,
    mlkemPublicKey: mlkem,
    endpoint: `https://${evmAddress.slice(2, 10)}.example`,
    metadataHash: keccak256(toHex(`metadata of ${evmAddress}`)),
  });

  /** The owner registers `subject` with the subject's ML-DSA-87 consent. */
  async function registerFor(fx: Fx, subject: Address, key: Hex) {
    const input = identity(subject);
    const msg = await fx.agents.read.registrationMessage([owner.account.address, input]);
    await fx.agents.write.register([input, mockSign(key, msg)], { account: owner.account });
    return fx.agents.read.agentIdOf([subject]);
  }

  /** Owner, gateway (provider) and agent identities: ids 1, 2, 3. */
  async function withIdentities() {
    const fx = await networkHelpers.loadFixture(deployFixture);
    await fx.agents.write.register([identity(owner.account.address), "0x"], { account: owner.account });
    const gatewayId = await registerFor(fx, gateway.account.address, KEY.gateway);
    const agentId = await registerFor(fx, agent.account.address, KEY.agent);
    return { ...fx, gatewayId, agentId };
  }

  /** A receipt the escrow settled, as a PaymentProof. */
  async function settledReceipt(fx: Fx, id = "receipt-1", amount = parseEther("0.5")) {
    const receiptId = keccak256(toHex(id));
    const resultHash = keccak256(toHex(`result of ${id}`));
    const signed = await fx.escrow.read.receiptMessage([taskId, receiptId, provider.account.address, amount, resultHash]);
    const gatewaySignature = mockSign(KEY.gateway, signed);
    await fx.escrow.write.charge([taskId, receiptId, provider.account.address, amount, resultHash, gatewaySignature], {
      account: agent.account,
    });
    return { taskId, receiptId, provider: provider.account.address, amount, resultHash, gatewaySignature };
  }

  const manifestOf = (capabilityId: string, version: string, extra = "") =>
    toHex(JSON.stringify({ capabilityId, version, providerId: "qor1gateway", extra }));

  /** The owner publishes a version for the gateway (provider), signed with the gateway's key. */
  async function publish(
    fx: Fx & { gatewayId: bigint },
    o: { id?: string; version?: string; manifest?: Hex; price?: bigint; signManifest?: Hex; signPrice?: bigint; key?: Hex; from?: typeof owner } = {},
  ) {
    const capabilityId = o.id ?? "research.competitors";
    const version = o.version ?? "1.0.0";
    const manifest = o.manifest ?? manifestOf(capabilityId, version);
    const priceWei = o.price ?? parseEther("0.5");
    const x402TermsHash = sha256(toHex(`x402 terms of ${capabilityId}@${version}`));
    const message = await fx.caps.read.publishMessage([
      fx.gatewayId,
      capabilityId,
      version,
      sha256(o.signManifest ?? manifest),
      o.signPrice ?? priceWei,
      x402TermsHash,
    ]);
    const input = { capabilityId, version, providerAgentId: fx.gatewayId, priceWei, x402TermsHash, manifest };
    return { input, write: fx.caps.write.publish([input, mockSign(o.key ?? KEY.gateway, message)], { account: (o.from ?? owner).account }) };
  }

  describe("AgentRegistry: identity", () => {
    it("registers its own address with the key reference read from the chain", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const input = identity(owner.account.address, toHex("ML-KEM-1024 public key (stand-in)"));
      await viem.assertions.emitWithArgs(fx.agents.write.register([input, "0x"], { account: owner.account }), fx.agents, "IdentityRegistered", [
        1n,
        owner.account.address,
        owner.account.address,
        input.qorAddress,
        input.endpoint,
        keccak256(KEY.owner),
        keccak256(input.mlkemPublicKey),
        input.metadataHash,
      ]);
      const id = await fx.agents.read.getIdentity([1n]);
      assert.equal(id.owner.toLowerCase(), owner.account.address.toLowerCase());
      assert.equal(id.qorAddress, input.qorAddress);
      assert.equal(id.mldsaKeyRef, keccak256(KEY.owner));
      assert.equal(id.mlkemPublicKey, input.mlkemPublicKey);
      assert.equal(id.revoked, false);
      assert.equal(await fx.agents.read.agentIdOf([owner.account.address]), 1n);
      assert.equal(await fx.agents.read.agentIdOfQor([input.qorAddress]), 1n);
    });

    it("derives the qor1 address on chain exactly as QoreChain does", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      // Real testnet accounts: the owner and the gateway (bech32 checked by @qorechain/sdk).
      const vectors: [Address, string][] = [
        ["0xE60EAAa4240b2eb3a3a9325e813Def12f3e632d4", "qor1uc824fpypvht8gafxf0gz000zte7vvk5puphaw"],
        ["0x80E53fd56E3A41957C9EABd17817a8BaaB68F68f", "qor1srjnl4tw8fqe2ly740ghs9agh24k3a50jr9c87"],
      ];
      for (const [evm, qor] of vectors) {
        assert.equal(await fx.agents.read.qorAddressOf([evm]), qor);
        assert.equal(qorAddressOf(evm), qor);
      }
      for (const w of [owner, agent, gateway, stranger]) {
        assert.equal(await fx.agents.read.qorAddressOf([w.account.address]), qorAddressOf(w.account.address));
      }
    });

    it("refuses a qor1 address that is not the caller's own account (no squatting)", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      await fx.keys.write.setKey([stranger.account.address, toHex("stranger key"), true]);
      // The stranger registers its own key but claims the owner's qor1 address.
      const squat = { ...identity(stranger.account.address), qorAddress: qorAddressOf(owner.account.address) };
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.agents.write.register([squat, "0x"], { account: stranger.account }),
        fx.agents,
        "QorAddressMismatch",
        [qorAddressOf(stranger.account.address)],
      );
      await fx.agents.write.register([identity(owner.account.address), "0x"], { account: owner.account });
      assert.equal(await fx.agents.read.agentIdOfQor([qorAddressOf(owner.account.address)]), 1n);
    });

    it("builds the consent message the TypeScript helper builds", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const input = identity(gateway.account.address);
      const onChain = await fx.agents.read.registrationMessage([owner.account.address, input]);
      assert.equal(onChain, identityRegistrationMessage(chainId, fx.agents.address, owner.account.address, 0n, input));
    });

    it("registers another address only with that address's ML-DSA-87 consent", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const input = identity(gateway.account.address);
      await viem.assertions.revertWithCustomError(fx.agents.write.register([input, "0x"], { account: owner.account }), fx.agents, "BadPqcSignature");
      const msg = await fx.agents.read.registrationMessage([owner.account.address, input]);
      await viem.assertions.revertWithCustomError(
        fx.agents.write.register([input, mockSign(KEY.attacker, msg)], { account: owner.account }),
        fx.agents,
        "BadPqcSignature",
      );
      await fx.agents.write.register([input, mockSign(KEY.gateway, msg)], { account: owner.account });
      const id = await fx.agents.read.getIdentity([1n]);
      assert.equal(id.owner.toLowerCase(), owner.account.address.toLowerCase());
      assert.equal(id.evmAddress.toLowerCase(), gateway.account.address.toLowerCase());
    });

    it("does not accept a consent signature twice, even after the identity is revoked", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const input = identity(gateway.account.address);
      const consent = mockSign(KEY.gateway, await fx.agents.read.registrationMessage([owner.account.address, input]));
      await fx.agents.write.register([input, consent], { account: owner.account });
      await fx.agents.write.revoke([1n], { account: owner.account });
      assert.equal(await fx.agents.read.agentIdOf([gateway.account.address]), 0n);
      await viem.assertions.revertWithCustomError(fx.agents.write.register([input, consent], { account: owner.account }), fx.agents, "BadPqcSignature");
    });

    it("requires a registered, proven ML-DSA-87 key and unique addresses", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(
        fx.agents.write.register([identity(stranger.account.address), "0x"], { account: stranger.account }),
        fx.agents,
        "SignerKeyNotRegistered",
      );
      await fx.keys.write.setKey([stranger.account.address, toHex("unproven"), false]);
      await viem.assertions.revertWithCustomError(
        fx.agents.write.register([identity(stranger.account.address), "0x"], { account: stranger.account }),
        fx.agents,
        "SignerKeyNotProven",
      );
      await fx.agents.write.register([identity(owner.account.address), "0x"], { account: owner.account });
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.agents.write.register([identity(owner.account.address), "0x"], { account: owner.account }),
        fx.agents,
        "AlreadyRegistered",
        [owner.account.address],
      );
    });

    it("lets the owner or the address update and revoke, nobody else", async () => {
      const fx = await withIdentities();
      const mlkem = toHex("owner's new ML-KEM-1024 key");
      await viem.assertions.revertWithCustomError(fx.agents.write.setMlkemPublicKey([1n, mlkem], { account: stranger.account }), fx.agents, "NotAuthorized");
      await fx.agents.write.setMlkemPublicKey([1n, mlkem], { account: owner.account });
      assert.equal((await fx.agents.read.getIdentity([1n])).mlkemPublicKey, mlkem);

      // The gateway updates its own entry (the owner registered it).
      await fx.agents.write.update([fx.gatewayId, "https://gw.example/v2", "0x", ZERO32], { account: gateway.account });
      assert.equal((await fx.agents.read.getIdentity([fx.gatewayId])).endpoint, "https://gw.example/v2");

      await viem.assertions.revertWithCustomError(fx.agents.write.revoke([fx.agentId], { account: stranger.account }), fx.agents, "NotAuthorized");
      await fx.agents.write.revoke([fx.agentId], { account: agent.account });
      assert.equal(await fx.agents.read.isActive([fx.agentId]), false);
      await viem.assertions.revertWithCustomError(
        fx.agents.write.update([fx.agentId, "x", "0x", ZERO32], { account: owner.account }),
        fx.agents,
        "IdentityIsRevoked",
      );
    });

    it("tracks a rotated ML-DSA-87 key only when refreshed", async () => {
      const fx = await withIdentities();
      await fx.keys.write.setKey([gateway.account.address, toHex("rotated gateway key"), true]);
      assert.equal((await fx.agents.read.getIdentity([fx.gatewayId])).mldsaKeyRef, keccak256(KEY.gateway));
      await fx.agents.write.refreshKeyRef([fx.gatewayId], { account: stranger.account });
      assert.equal((await fx.agents.read.getIdentity([fx.gatewayId])).mldsaKeyRef, keccak256(toHex("rotated gateway key")));
    });
  });

  describe("AgentRegistry: reputation", () => {
    it("lets a client that paid rate the gateway, once per settled receipt", async () => {
      const fx = await withIdentities();
      const proof = await settledReceipt(fx);
      const tag = keccak256(toHex("quality"));
      await viem.assertions.emitWithArgs(
        fx.agents.write.giveFeedback([fx.gatewayId, 90, tag, "ipfs://feedback-1", ZERO32, proof], { account: owner.account }),
        fx.agents,
        "FeedbackGiven",
        [fx.gatewayId, owner.account.address, proof.receiptId, 0n, 90, tag, taskId, "ipfs://feedback-1", ZERO32],
      );
      await viem.assertions.revertWithCustomError(
        fx.agents.write.giveFeedback([fx.gatewayId, 10, tag, "", ZERO32, proof], { account: owner.account }),
        fx.agents,
        "FeedbackAlreadyGiven",
      );
      const proof2 = await settledReceipt(fx, "receipt-2");
      await fx.agents.write.giveFeedback([fx.agentId, 70, tag, "", ZERO32, proof2], { account: owner.account });
      assert.deepEqual(await fx.agents.read.getSummary([fx.gatewayId]), [1n, 90n]);
      assert.deepEqual(await fx.agents.read.getSummary([fx.agentId]), [1n, 70n]);
    });

    it("refuses feedback without a real payment by the caller", async () => {
      const fx = await withIdentities();
      const proof = await settledReceipt(fx);
      const tag = ZERO32;
      // Not the task owner.
      await viem.assertions.revertWithCustomError(
        fx.agents.write.giveFeedback([fx.gatewayId, 90, tag, "", ZERO32, proof], { account: stranger.account }),
        fx.agents,
        "NotTaskOwner",
      );
      // A receipt the escrow never paid.
      const unpaid = { ...proof, receiptId: keccak256(toHex("never settled")) };
      await viem.assertions.revertWithCustomError(
        fx.agents.write.giveFeedback([fx.gatewayId, 90, tag, "", ZERO32, unpaid], { account: owner.account }),
        fx.agents,
        "ReceiptNotSettled",
      );
      // A settled receipt with altered details: the gateway's signature no longer verifies.
      const inflated = { ...proof, amount: parseEther("0.9") };
      await viem.assertions.revertWithCustomError(
        fx.agents.write.giveFeedback([fx.gatewayId, 90, tag, "", ZERO32, inflated], { account: owner.account }),
        fx.agents,
        "BadPqcSignature",
      );
      // An identity that had nothing to do with the task.
      await fx.keys.write.setKey([stranger.account.address, toHex("stranger key"), true]);
      await fx.agents.write.register([identity(stranger.account.address), "0x"], { account: stranger.account });
      const strangerId = await fx.agents.read.agentIdOf([stranger.account.address]);
      await viem.assertions.revertWithCustomError(
        fx.agents.write.giveFeedback([strangerId, 0, tag, "", ZERO32, proof], { account: owner.account }),
        fx.agents,
        "AgentNotPartOfTask",
      );
      await viem.assertions.revertWithCustomError(
        fx.agents.write.giveFeedback([fx.gatewayId, 101, tag, "", ZERO32, proof], { account: owner.account }),
        fx.agents,
        "ScoreOutOfRange",
      );
    });

    it("lets only the client withdraw its rating", async () => {
      const fx = await withIdentities();
      const proof = await settledReceipt(fx);
      await fx.agents.write.giveFeedback([fx.gatewayId, 80, ZERO32, "", ZERO32, proof], { account: owner.account });
      await viem.assertions.revertWithCustomError(fx.agents.write.revokeFeedback([fx.gatewayId, 0n], { account: stranger.account }), fx.agents, "NotAuthorized");
      await fx.agents.write.revokeFeedback([fx.gatewayId, 0n], { account: owner.account });
      assert.deepEqual(await fx.agents.read.getSummary([fx.gatewayId]), [0n, 0n]);
      assert.equal((await fx.agents.read.getFeedback([fx.gatewayId, 0n])).revoked, true);
    });
  });

  describe("AgentRegistry: validation", () => {
    it("lets only the named validator answer a request for a capability version", async () => {
      const fx = await withIdentities();
      const manifestHash = sha256(manifestOf("research.competitors", "1.0.0"));
      const requestHash = keccak256(toHex("validation request 1"));
      await viem.assertions.revertWithCustomError(
        fx.agents.write.requestValidation([fx.gatewayId, validator.account.address, manifestHash, "ipfs://req", requestHash], { account: stranger.account }),
        fx.agents,
        "NotAuthorized",
      );
      await fx.agents.write.requestValidation([fx.gatewayId, validator.account.address, manifestHash, "ipfs://req", requestHash], { account: gateway.account });
      await viem.assertions.revertWithCustomError(
        fx.agents.write.requestValidation([fx.gatewayId, validator.account.address, manifestHash, "ipfs://req", requestHash], { account: owner.account }),
        fx.agents,
        "ValidationExists",
      );
      await viem.assertions.revertWithCustomError(
        fx.agents.write.respondValidation([requestHash, 100, "", ZERO32, ZERO32], { account: stranger.account }),
        fx.agents,
        "NotValidator",
      );
      const tag = keccak256(toHex("artifact-reproduced"));
      await viem.assertions.emitWithArgs(
        fx.agents.write.respondValidation([requestHash, 95, "ipfs://resp", keccak256(toHex("resp")), tag], { account: validator.account }),
        fx.agents,
        "ValidationResponded",
        [requestHash, fx.gatewayId, validator.account.address, manifestHash, 95, "ipfs://resp", keccak256(toHex("resp")), tag],
      );
      const v = await fx.agents.read.getValidation([requestHash]);
      assert.equal(v.response, 95);
      assert.equal(v.responded, true);
      assert.deepEqual(await fx.agents.read.validationsOf([manifestHash]), [requestHash]);
    });
  });

  describe("CapabilityRegistry", () => {
    it("publishes a provider-signed version, hashing the manifest on chain", async () => {
      const fx = await withIdentities();
      const { input, write } = await publish(fx);
      const vk = versionKey("research.competitors", "1.0.0");
      await viem.assertions.emitWithArgs(write, fx.caps, "CapabilityPublished", [
        keccak256(toHex("research.competitors")),
        vk,
        fx.gatewayId,
        "research.competitors",
        "1.0.0",
        sha256(input.manifest),
        input.priceWei,
        input.x402TermsHash,
      ]);
      const v = await fx.caps.read.getVersion(["research.competitors", "1.0.0"]);
      assert.equal(v.manifest, input.manifest);
      assert.equal(v.manifestHash, sha256(input.manifest));
      assert.equal(v.providerId, qorAddressOf(gateway.account.address));
      assert.equal(v.status, 1);
      assert.deepEqual(await fx.caps.read.latestVersion(["research.competitors"]), ["1.0.0", vk]);
      assert.equal(await fx.caps.read.versionKey(["research.competitors", "1.0.0"]), vk);
      assert.equal(await fx.caps.read.isPinned(["research.competitors", "1.0.0", sha256(input.manifest)]), true);
      assert.equal(await fx.caps.read.isPinned(["research.competitors", "1.0.0", sha256(toHex("other"))]), false);
      assert.equal(await fx.caps.read.capabilityCount(), 1n);
      const info = await fx.caps.read.capabilityAt([0n]);
      assert.equal(info.capabilityId, "research.competitors");
      assert.equal(info.versionCount, 1n);
    });

    it("builds the publish message the TypeScript helper builds", async () => {
      const fx = await withIdentities();
      const fields = {
        providerAgentId: fx.gatewayId,
        capabilityId: "docs.outline",
        version: "1.0.0",
        manifestHash: sha256(toHex("m")),
        priceWei: 250_000_000_000_000_000n,
        x402TermsHash: sha256(toHex("t")),
      };
      const onChain = await fx.caps.read.publishMessage([
        fields.providerAgentId,
        fields.capabilityId,
        fields.version,
        fields.manifestHash,
        fields.priceWei,
        fields.x402TermsHash,
      ]);
      assert.equal(onChain, publishMessage(chainId, fx.caps.address, fields));
    });

    it("refuses a tampered manifest or price (the provider's signature no longer verifies)", async () => {
      const fx = await withIdentities();
      const genuine = manifestOf("research.competitors", "1.0.0");
      const tampered = manifestOf("research.competitors", "1.0.0", "payTo: attacker");
      await viem.assertions.revertWithCustomErrorWithArgs(
        (await publish(fx, { manifest: tampered, signManifest: genuine })).write,
        fx.caps,
        "BadPqcSignature",
        [gateway.account.address],
      );
      await viem.assertions.revertWithCustomError(
        (await publish(fx, { price: parseEther("5"), signPrice: parseEther("0.5") })).write,
        fx.caps,
        "BadPqcSignature",
      );
      await viem.assertions.revertWithCustomError((await publish(fx, { key: KEY.attacker })).write, fx.caps, "BadPqcSignature");
    });

    it("pins versions: a published version and a published manifest cannot be replayed or changed", async () => {
      const fx = await withIdentities();
      const first = await publish(fx);
      await first.write;
      // The same publish again (same signature) is refused.
      await viem.assertions.revertWithCustomError((await publish(fx)).write, fx.caps, "VersionAlreadyPublished");
      // New content under a pinned version is refused.
      await viem.assertions.revertWithCustomError(
        (await publish(fx, { manifest: manifestOf("research.competitors", "1.0.0", "changed") })).write,
        fx.caps,
        "VersionAlreadyPublished",
      );
      // The same manifest under another version is refused.
      await viem.assertions.revertWithCustomError(
        (await publish(fx, { version: "1.0.1", manifest: first.input.manifest })).write,
        fx.caps,
        "ManifestAlreadyPublished",
      );
    });

    it("keeps a capability id with its first provider and its controllers", async () => {
      const fx = await withIdentities();
      await (await publish(fx)).write;
      // The agent's identity tries to publish version 2 of the gateway's capability.
      const manifest = manifestOf("research.competitors", "2.0.0");
      const x402TermsHash = sha256(toHex("x"));
      const msg = await fx.caps.read.publishMessage([fx.agentId, "research.competitors", "2.0.0", sha256(manifest), 1n, x402TermsHash]);
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.caps.write.publish(
          [{ capabilityId: "research.competitors", version: "2.0.0", providerAgentId: fx.agentId, priceWei: 1n, x402TermsHash, manifest }, mockSign(KEY.agent, msg)],
          { account: agent.account },
        ),
        fx.caps,
        "CapabilityOwnedByAnotherProvider",
        [fx.gatewayId],
      );
      // A stranger cannot submit for the provider, even with a valid provider signature.
      await viem.assertions.revertWithCustomError((await publish(fx, { id: "docs.outline", from: stranger })).write, fx.caps, "NotProvider");
      // The provider's own address can.
      await (await publish(fx, { id: "docs.outline", from: gateway })).write;
    });

    it("refuses a signature from a rotated key until the identity is refreshed", async () => {
      const fx = await withIdentities();
      const rotated = toHex("rotated gateway key");
      await fx.keys.write.setKey([gateway.account.address, rotated, true]);
      await viem.assertions.revertWithCustomError((await publish(fx, { key: rotated })).write, fx.caps, "ProviderKeyRotated");
      await fx.agents.write.refreshKeyRef([fx.gatewayId]);
      await (await publish(fx, { key: rotated })).write;
    });

    it("deprecates, revokes and moves the latest pointer; a revoked version is unusable", async () => {
      const fx = await withIdentities();
      await (await publish(fx, { version: "1.0.0" })).write;
      await (await publish(fx, { version: "1.1.0" })).write;
      const v1 = versionKey("research.competitors", "1.0.0");
      const v11 = versionKey("research.competitors", "1.1.0");
      assert.deepEqual(await fx.caps.read.latestVersion(["research.competitors"]), ["1.1.0", v11]);
      assert.deepEqual(await fx.caps.read.versionKeysOf(["research.competitors"]), [v1, v11]);

      await viem.assertions.revertWithCustomError(
        fx.caps.write.revokeVersion(["research.competitors", "1.1.0", "bad build"], { account: stranger.account }),
        fx.caps,
        "NotProvider",
      );
      await fx.caps.write.revokeVersion(["research.competitors", "1.1.0", "bad build"], { account: gateway.account });
      assert.equal(await fx.caps.read.isUsable([v11]), false);
      assert.deepEqual(await fx.caps.read.latestVersion(["research.competitors"]), ["", ZERO32]);
      await viem.assertions.revertWithCustomError(
        fx.caps.write.setLatest(["research.competitors", "1.1.0"], { account: owner.account }),
        fx.caps,
        "VersionNotActive",
      );
      await fx.caps.write.setLatest(["research.competitors", "1.0.0"], { account: owner.account });
      assert.deepEqual(await fx.caps.read.latestVersion(["research.competitors"]), ["1.0.0", v1]);

      await fx.caps.write.deprecateVersion(["research.competitors", "1.0.0", "use 1.2.0"], { account: owner.account });
      assert.equal((await fx.caps.read.getVersionByKey([v1])).status, 2);
      assert.equal(await fx.caps.read.isUsable([v1]), true, "deprecated versions stay usable for pinned callers");
    });

    it("fails closed when the PQC precompile is not active", async () => {
      const fx = await withIdentities();
      await networkHelpers.setCode(PQC_VERIFY, "0x");
      await assert.rejects((await publish(fx)).write);
    });

    it("makes every version unusable once the provider identity is revoked", async () => {
      const fx = await withIdentities();
      await (await publish(fx)).write;
      await fx.agents.write.revoke([fx.gatewayId], { account: owner.account });
      assert.equal(await fx.caps.read.isUsable([versionKey("research.competitors", "1.0.0")]), false);
      await viem.assertions.revertWithCustomError((await publish(fx, { id: "docs.outline" })).write, fx.caps, "ProviderInactive");
    });
  });

  describe("PolicyManager", () => {
    async function withCapabilities() {
      const fx = await withIdentities();
      for (const id of ["research.competitors", "docs.outline", "model.claude"]) await (await publish(fx, { id })).write;
      const keys = sortCapabilityKeys(["research.competitors", "docs.outline", "model.claude"].map((id) => versionKey(id, "1.0.0")));
      const terms = (o: Partial<GrantTerms> = {}): GrantTerms => ({
        taskId,
        agent: agent.account.address,
        capabilities: keys,
        budget: parseEther("2"),
        perCallCap: parseEther("0.5"),
        maxCalls: 6,
        expiresAt: fx.expiresAt - 60n,
        nonce: 1n,
        ...o,
      });
      return { ...fx, keys, terms };
    }

    it("records the owner's root grant under the hash the TypeScript helper computes", async () => {
      const fx = await withCapabilities();
      const t = fx.terms();
      const h = grantHash(chainId, fx.policy.address, owner.account.address, ZERO32, t);
      assert.equal(await fx.policy.read.grantHash([owner.account.address, ZERO32, t]), h);
      await fx.policy.write.recordGrant([t], { account: owner.account });
      assert.equal(await fx.policy.read.isActive([h]), true);
      const g = await fx.policy.read.getGrant([h]);
      assert.equal(g.agent.toLowerCase(), agent.account.address.toLowerCase());
      assert.deepEqual(g.capabilities, fx.keys);
      assert.equal(await fx.policy.read.authorizes([h, agent.account.address, fx.keys[0]!, parseEther("0.5")]), true);
      assert.equal(await fx.policy.read.authorizes([h, agent.account.address, fx.keys[0]!, parseEther("0.6")]), false);
      assert.equal(await fx.policy.read.authorizes([h, stranger.account.address, fx.keys[0]!, 1n]), false);
      assert.equal(await fx.policy.read.authorizes([h, agent.account.address, keccak256(toHex("other")), 1n]), false);
      assert.deepEqual(await fx.policy.read.grantsOfTask([taskId]), [h]);
    });

    it("lets only the task owner record a grant, within the escrowed task", async () => {
      const fx = await withCapabilities();
      const p = fx.policy;
      await viem.assertions.revertWithCustomError(p.write.recordGrant([fx.terms()], { account: stranger.account }), p, "NotTaskOwner");
      await viem.assertions.revertWithCustomError(p.write.recordGrant([fx.terms({ agent: stranger.account.address })], { account: owner.account }), p, "AgentMismatch");
      await viem.assertions.revertWithCustomError(p.write.recordGrant([fx.terms({ budget: parseEther("4") })], { account: owner.account }), p, "ExceedsTask");
      await viem.assertions.revertWithCustomError(p.write.recordGrant([fx.terms({ expiresAt: fx.expiresAt + 1n })], { account: owner.account }), p, "ExceedsTask");
      await viem.assertions.revertWithCustomError(p.write.recordGrant([fx.terms({ capabilities: [...fx.keys].reverse() })], { account: owner.account }), p, "CapabilitiesNotSorted");
      await viem.assertions.revertWithCustomError(p.write.recordGrant([fx.terms({ capabilities: [] })], { account: owner.account }), p, "NoCapabilities");
      await viem.assertions.revertWithCustomError(p.write.recordGrant([fx.terms({ taskId: keccak256(toHex("nope")) })], { account: owner.account }), p, "UnknownTask");
      await p.write.recordGrant([fx.terms()], { account: owner.account });
      await viem.assertions.revertWithCustomError(p.write.recordGrant([fx.terms({ budget: parseEther("1") })], { account: owner.account }), p, "NonceUsed");
    });

    it("refuses a grant that names a revoked capability version", async () => {
      const fx = await withCapabilities();
      await fx.caps.write.revokeVersion(["docs.outline", "1.0.0", "compromised"], { account: gateway.account });
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.policy.write.recordGrant([fx.terms()], { account: owner.account }),
        fx.policy,
        "CapabilityNotUsable",
        [versionKey("docs.outline", "1.0.0")],
      );
    });

    it("lets the grantee delegate less, never more, than it holds", async () => {
      const fx = await withCapabilities();
      const p = fx.policy;
      await p.write.recordGrant([fx.terms()], { account: owner.account });
      const root = grantHash(chainId, p.address, owner.account.address, ZERO32, fx.terms());
      const research = versionKey("research.competitors", "1.0.0");
      const sub = (o: Partial<GrantTerms> = {}) =>
        fx.terms({ agent: child.account.address, capabilities: [research], budget: parseEther("1"), perCallCap: parseEther("0.5"), maxCalls: 2, nonce: 7n, ...o });

      await viem.assertions.revertWithCustomError(p.write.delegate([root, sub()], { account: stranger.account }), p, "NotGrantee");
      await viem.assertions.revertWithCustomErrorWithArgs(p.write.delegate([root, sub({ budget: parseEther("3") })], { account: agent.account }), p, "ExceedsParentBudget", [
        parseEther("3"),
        parseEther("2"),
      ]);
      await viem.assertions.revertWithCustomError(p.write.delegate([root, sub({ perCallCap: parseEther("0.6") })], { account: agent.account }), p, "ExceedsParentPerCallCap");
      await viem.assertions.revertWithCustomError(p.write.delegate([root, sub({ maxCalls: 7 })], { account: agent.account }), p, "ExceedsParentCalls");
      await viem.assertions.revertWithCustomError(p.write.delegate([root, sub({ expiresAt: fx.expiresAt })], { account: agent.account }), p, "ExceedsParentExpiry");
      const notGranted = versionKey("research.competitors", "1.0.0-other");
      await viem.assertions.revertWithCustomError(
        p.write.delegate([root, sub({ capabilities: sortCapabilityKeys([research, notGranted]) })], { account: agent.account }),
        p,
        "CapabilityNotUsable",
      );

      await p.write.delegate([root, sub()], { account: agent.account });
      const c1 = grantHash(chainId, p.address, owner.account.address, root, sub());
      assert.equal(await p.read.isActive([c1]), true);
      assert.deepEqual(await p.read.childrenOf([root]), [c1]);
      // Children together never exceed the parent: 1 of 2 is already delegated.
      await viem.assertions.revertWithCustomErrorWithArgs(
        p.write.delegate([root, sub({ budget: parseEther("1.5"), nonce: 8n })], { account: agent.account }),
        p,
        "ExceedsParentBudget",
        [parseEther("1.5"), parseEther("1")],
      );
      // The child cannot widen its own capability set by delegating onward.
      await viem.assertions.revertWithCustomErrorWithArgs(
        p.write.delegate([c1, sub({ agent: stranger.account.address, capabilities: [versionKey("docs.outline", "1.0.0")], nonce: 9n })], { account: child.account }),
        p,
        "CapabilityNotInParent",
        [versionKey("docs.outline", "1.0.0")],
      );
    });

    it("revokes a grant and everything delegated from it", async () => {
      const fx = await withCapabilities();
      const p = fx.policy;
      await p.write.recordGrant([fx.terms()], { account: owner.account });
      const root = grantHash(chainId, p.address, owner.account.address, ZERO32, fx.terms());
      const childTerms = fx.terms({ agent: child.account.address, budget: parseEther("1"), maxCalls: 2, nonce: 2n });
      await p.write.delegate([root, childTerms], { account: agent.account });
      const c1 = grantHash(chainId, p.address, owner.account.address, root, childTerms);

      await viem.assertions.revertWithCustomError(p.write.revoke([root], { account: stranger.account }), p, "NotAuthorized");
      await p.write.revoke([root], { account: owner.account });
      assert.equal(await p.read.isActive([root]), false);
      assert.equal(await p.read.isActive([c1]), false, "the child stops with its parent");
      assert.equal(await p.read.authorizes([c1, child.account.address, fx.keys[0]!, 1n]), false);
      await viem.assertions.revertWithCustomError(p.write.delegate([root, fx.terms({ nonce: 3n })], { account: agent.account }), p, "GrantNotActive");
      await viem.assertions.revertWithCustomError(p.write.revoke([root], { account: owner.account }), p, "AlreadyRevoked");
    });

    it("deactivates grants at expiry and when the escrow task closes", async () => {
      const fx = await withCapabilities();
      await fx.policy.write.recordGrant([fx.terms()], { account: owner.account });
      const root = grantHash(chainId, fx.policy.address, owner.account.address, ZERO32, fx.terms());
      await fx.escrow.write.close([taskId], { account: owner.account });
      assert.equal(await fx.policy.read.isActive([root]), false);
    });

    it("expires a grant", async () => {
      const fx = await withCapabilities();
      await fx.policy.write.recordGrant([fx.terms()], { account: owner.account });
      const root = grantHash(chainId, fx.policy.address, owner.account.address, ZERO32, fx.terms());
      await networkHelpers.time.increaseTo(fx.expiresAt - 59n);
      assert.equal(await fx.policy.read.isActive([root]), false);
    });
  });

  describe("ReceiptRegistry", () => {
    const ids = [keccak256(toHex("x402-1")), keccak256(toHex("x402-2"))];
    const commitments = [keccak256(toHex("commitment-1")), keccak256(toHex("commitment-2"))];

    it("anchors a commitment once and detects a tampered receipt", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.emitWithArgs(fx.receipts.write.anchor([ids[0]!, commitments[0]!], { account: gateway.account }), fx.receipts, "ReceiptAnchored", [
        ids[0]!,
        gateway.account.address,
        commitments[0]!,
        ZERO32,
      ]);
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.receipts.write.anchor([ids[0]!, commitments[1]!], { account: gateway.account }),
        fx.receipts,
        "ReceiptAlreadyAnchored",
        [ids[0]!],
      );
      assert.equal(await fx.receipts.read.verifyCommitment([ids[0]!, commitments[0]!]), true);
      assert.equal(await fx.receipts.read.verifyCommitment([ids[0]!, commitments[1]!]), false);
      const a = await fx.receipts.read.getAnchor([ids[0]!]);
      assert.equal(a.signer.toLowerCase(), gateway.account.address.toLowerCase());
      await viem.assertions.revertWithCustomError(fx.receipts.write.anchor([ids[1]!, ZERO32]), fx.receipts, "ZeroCommitment");
    });

    it("anchors a batch under one ML-DSA-87 signature, relayed by anyone, and refuses a replay", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const root = receiptBatchRoot(ids, commitments);
      assert.equal(await fx.receipts.read.batchRoot([ids, commitments]), root);
      const msg = await fx.receipts.read.batchMessage([gateway.account.address, root]);
      assert.equal(msg, receiptBatchMessage(chainId, fx.receipts.address, gateway.account.address, root));

      await viem.assertions.revertWithCustomError(
        fx.receipts.write.anchorBatch([gateway.account.address, ids, commitments, mockSign(KEY.attacker, msg)], { account: stranger.account }),
        fx.receipts,
        "BadPqcSignature",
      );
      const sig = mockSign(KEY.gateway, msg);
      await viem.assertions.emitWithArgs(
        fx.receipts.write.anchorBatch([gateway.account.address, ids, commitments, sig], { account: stranger.account }),
        fx.receipts,
        "BatchAnchored",
        [root, gateway.account.address, 2n],
      );
      assert.equal((await fx.receipts.read.getAnchor([ids[1]!])).batchRoot, root);
      assert.equal(await fx.receipts.read.anchoredCount(), 2n);
      await viem.assertions.revertWithCustomError(
        fx.receipts.write.anchorBatch([gateway.account.address, ids, commitments, sig], { account: stranger.account }),
        fx.receipts,
        "ReceiptAlreadyAnchored",
      );
      await viem.assertions.revertWithCustomError(
        fx.receipts.write.anchorBatch([gateway.account.address, ids, [commitments[0]!], sig]),
        fx.receipts,
        "LengthMismatch",
      );
    });

    it("refuses a receipt id TaskEscrow already settled", async () => {
      const fx = await withIdentities();
      const proof = await settledReceipt(fx);
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.receipts.write.anchor([proof.receiptId, commitments[0]!], { account: gateway.account }),
        fx.receipts,
        "ReceiptSettledInEscrow",
        [proof.receiptId],
      );
    });
  });

  describe("DeliverableRegistry", () => {
    const contentHash = sha256(toHex("presentation.pptx bytes"));
    const sealedHash = sha256(toHex("sealed presentation.pptx bytes"));
    const uri = "ipfs://sealed-deck";

    async function agentSignature(fx: Fx, o: { key?: Hex; content?: Hex } = {}) {
      const msg = await fx.deliverables.read.deliverableMessage([taskId, o.content ?? contentHash, sealedHash, uri]);
      return mockSign(o.key ?? KEY.agent, msg);
    }

    it("mints a token to the task owner when the task's agent anchors with its ML-DSA-87 signature", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      assert.equal(
        await fx.deliverables.read.deliverableMessage([taskId, contentHash, sealedHash, uri]),
        deliverableMessage(chainId, fx.deliverables.address, taskId, contentHash, sealedHash, uri),
      );
      await viem.assertions.emitWithArgs(
        fx.deliverables.write.anchor([taskId, contentHash, sealedHash, uri, await agentSignature(fx)], { account: agent.account }),
        fx.deliverables,
        "DeliverableAnchored",
        [taskId, 1n, contentHash, sealedHash, uri],
      );
      assert.equal((await fx.deliverables.read.ownerOf([1n])).toLowerCase(), owner.account.address.toLowerCase());
      assert.equal(await fx.deliverables.read.tokenURI([1n]), uri);
      assert.equal(await fx.deliverables.read.tokenOf([taskId, contentHash]), 1n);
      const d = await fx.deliverables.read.deliverables([1n]);
      assert.equal(d.contentHash, contentHash);
      assert.equal(d.sealedHash, sealedHash);
      assert.equal(d.accepted, false);
    });

    it("refuses anyone but the task's agent, a bad signature, an unknown task and a duplicate", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const d = fx.deliverables;
      await viem.assertions.revertWithCustomError(
        d.write.anchor([taskId, contentHash, sealedHash, uri, await agentSignature(fx)], { account: stranger.account }),
        d,
        "NotTaskAgent",
      );
      await viem.assertions.revertWithCustomError(
        d.write.anchor([taskId, contentHash, sealedHash, uri, await agentSignature(fx, { key: KEY.attacker })], { account: agent.account }),
        d,
        "BadPqcSignature",
      );
      await viem.assertions.revertWithCustomError(
        d.write.anchor([taskId, contentHash, sealedHash, uri, await agentSignature(fx, { content: sha256(toHex("other")) })], { account: agent.account }),
        d,
        "BadPqcSignature",
      );
      await viem.assertions.revertWithCustomError(
        d.write.anchor([keccak256(toHex("no task")), contentHash, sealedHash, uri, "0x"], { account: agent.account }),
        d,
        "UnknownTask",
      );
      await d.write.anchor([taskId, contentHash, sealedHash, uri, await agentSignature(fx)], { account: agent.account });
      await viem.assertions.revertWithCustomErrorWithArgs(
        d.write.anchor([taskId, contentHash, sealedHash, uri, await agentSignature(fx)], { account: agent.account }),
        d,
        "DeliverableAlreadyAnchored",
        [1n],
      );
    });

    it("lets only the task owner accept, once", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      await fx.deliverables.write.anchor([taskId, contentHash, sealedHash, uri, await agentSignature(fx)], { account: agent.account });
      await viem.assertions.revertWithCustomError(fx.deliverables.write.accept([1n], { account: agent.account }), fx.deliverables, "NotTaskOwner");
      await viem.assertions.emitWithArgs(fx.deliverables.write.accept([1n], { account: owner.account }), fx.deliverables, "DeliverableAccepted", [
        taskId,
        1n,
        owner.account.address,
      ]);
      assert.equal((await fx.deliverables.read.deliverables([1n])).accepted, true);
      await viem.assertions.revertWithCustomError(fx.deliverables.write.accept([1n], { account: owner.account }), fx.deliverables, "AlreadyAccepted");
      await viem.assertions.revertWithCustomError(fx.deliverables.write.accept([2n], { account: owner.account }), fx.deliverables, "UnknownDeliverable");
    });
  });
});
