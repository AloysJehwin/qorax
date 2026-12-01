import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { evmToQor, generatePqcKeypair } from "@qorechain/sdk";
import { ContractFunctionRevertedError, bytesToHex, encodeErrorResult, keccak256, toHex, type Hex, type PublicClient } from "viem";
import { buildManifest, canonicalBytes, manifestHash, sha256Hex, signManifest, x402TermsHash, type CapabilityManifest } from "./manifest.ts";
import { qoreNetwork } from "./network.ts";
import { RegistryClient, receiptCommitment, registryAddresses, revertReason, type RegistryAddresses } from "./registry.ts";
import * as abis from "./registry-abi.ts";
import {
  GRANT_DOMAIN,
  ROOT_PARENT,
  grantHash,
  publishMessage,
  isQorAccountAddress,
  qorAddressOf,
  sortCapabilityKeys,
  versionKey,
  type GrantTerms,
} from "./registry-messages.ts";

const net = qoreNetwork({ QORE_NETWORK: "testnet" });
const ADDR: RegistryAddresses = {
  agentRegistry: "0x00000000000000000000000000000000000000a1",
  capabilityRegistry: "0x00000000000000000000000000000000000000a2",
  policyManager: "0x00000000000000000000000000000000000000a3",
  receiptRegistry: "0x00000000000000000000000000000000000000a4",
  deliverableRegistry: "0x00000000000000000000000000000000000000a5",
};

describe("registry addresses", () => {
  it("reads every address from env and names the missing ones", () => {
    const env = {
      AGENT_REGISTRY_ADDRESS: ADDR.agentRegistry,
      CAPABILITY_REGISTRY_ADDRESS: ADDR.capabilityRegistry,
      POLICY_MANAGER_ADDRESS: ADDR.policyManager,
      RECEIPT_REGISTRY_ADDRESS: ADDR.receiptRegistry,
      DELIVERABLE_REGISTRY_ADDRESS: ADDR.deliverableRegistry,
    };
    assert.equal(registryAddresses(net, env).policyManager, "0x00000000000000000000000000000000000000A3");
    const mainnet = qoreNetwork({ QORE_NETWORK: "mainnet" });
    assert.throws(() => registryAddresses(mainnet, { AGENT_REGISTRY_ADDRESS: ADDR.agentRegistry }), /POLICY_MANAGER_ADDRESS/);
  });
});

describe("registry messages", () => {
  const terms = (o: Partial<GrantTerms> = {}): GrantTerms => ({
    taskId: keccak256(toHex("task")),
    agent: "0x00000000000000000000000000000000000000b1",
    capabilities: sortCapabilityKeys([versionKey("docs.outline", "1.0.0"), versionKey("research.competitors", "1.0.0")]),
    budget: 2n * 10n ** 18n,
    perCallCap: 5n * 10n ** 17n,
    maxCalls: 6,
    expiresAt: 1_900_000_000n,
    nonce: 1n,
    ...o,
  });
  const owner = "0x00000000000000000000000000000000000000c1" as const;

  it("binds a grant hash to chain, contract, owner, parent and every term", () => {
    const base = grantHash(9800, ADDR.policyManager, owner, ROOT_PARENT, terms());
    const variants = [
      grantHash(9801, ADDR.policyManager, owner, ROOT_PARENT, terms()),
      grantHash(9800, ADDR.agentRegistry, owner, ROOT_PARENT, terms()),
      grantHash(9800, ADDR.policyManager, "0x00000000000000000000000000000000000000c2", ROOT_PARENT, terms()),
      grantHash(9800, ADDR.policyManager, owner, keccak256(toHex("parent")), terms()),
      grantHash(9800, ADDR.policyManager, owner, ROOT_PARENT, terms({ nonce: 2n })),
      grantHash(9800, ADDR.policyManager, owner, ROOT_PARENT, terms({ maxCalls: 7 })),
      grantHash(9800, ADDR.policyManager, owner, ROOT_PARENT, terms({ capabilities: [versionKey("docs.outline", "1.0.0")] })),
    ];
    for (const v of variants) assert.notEqual(v, base);
    assert.equal(GRANT_DOMAIN, keccak256(toHex("qorax:grant:v1")));
  });

  it("sorts capability keys ascending and drops duplicates", () => {
    const keys = [versionKey("a", "1"), versionKey("b", "1"), versionKey("c", "1")];
    const sorted = sortCapabilityKeys([...keys, keys[0]!]);
    assert.equal(sorted.length, 3);
    for (let i = 1; i < sorted.length; i++) assert.ok(BigInt(sorted[i]!) > BigInt(sorted[i - 1]!));
  });

  it("domain-separates the publish message and binds it to the chain", () => {
    const fields = { providerAgentId: 2n, capabilityId: "x", version: "1", manifestHash: sha256Hex("m"), priceWei: 1n, x402TermsHash: sha256Hex("t") };
    const m = publishMessage(9800, ADDR.capabilityRegistry, fields);
    assert.ok(m.startsWith(toHex("qorax:capability:publish:v1")));
    assert.notEqual(publishMessage(9801, ADDR.capabilityRegistry, fields), m);
  });

  it("spells an EVM address as qor1 exactly like the QoreChain SDK", () => {
    assert.equal(qorAddressOf("0xE60EAAa4240b2eb3a3a9325e813Def12f3e632d4"), "qor1uc824fpypvht8gafxf0gz000zte7vvk5puphaw");
    // isQorAccountAddress: only the exact canonical spelling of a 20-byte account passes.
    assert.ok(isQorAccountAddress("qor1uc824fpypvht8gafxf0gz000zte7vvk5puphaw"));
    for (const bad of ["qor1uc824fpypvht8gafxf0gz000zte7vvk5puphax", "QOR1UC824FPYPVHT8GAFXF0GZ000ZTE7VVK5PUPHAW", "qor1agent", "cosmos1uc824fpypvht8gafxf0gz000zte7vvk5puphaw", "", 42]) {
      assert.equal(isQorAccountAddress(bad), false, String(bad));
    }
    for (let i = 0; i < 25; i++) {
      const evm = `0x${randomBytes(20).toString("hex")}` as const;
      assert.equal(qorAddressOf(evm), evmToQor(evm));
    }
    assert.equal(qorAddressOf("0x0000000000000000000000000000000000000000"), evmToQor("0x0000000000000000000000000000000000000000"));
  });

  it("commits to a receipt with a salt", () => {
    const r = { taskId: "t", amountWei: "1" };
    const s1 = keccak256(toHex("salt-1"));
    assert.equal(receiptCommitment(r, s1), receiptCommitment({ amountWei: "1", taskId: "t" }, s1));
    assert.notEqual(receiptCommitment(r, keccak256(toHex("salt-2"))), receiptCommitment(r, s1));
    assert.notEqual(receiptCommitment({ ...r, amountWei: "2" }, s1), receiptCommitment(r, s1));
  });
});

describe("revert reasons", () => {
  it("names the custom error, also one raised by another registry contract", () => {
    const own = encodeErrorResult({ abi: abis.capabilityRegistryAbi, errorName: "VersionAlreadyPublished" });
    const e1 = new ContractFunctionRevertedError({ abi: abis.capabilityRegistryAbi, data: own, functionName: "publish" });
    assert.equal(revertReason(e1), "VersionAlreadyPublished()");
    const foreign = encodeErrorResult({ abi: abis.agentRegistryAbi, errorName: "UnknownAgent" });
    const e2 = new ContractFunctionRevertedError({ abi: abis.capabilityRegistryAbi, data: foreign, functionName: "publish" });
    assert.equal(revertReason(e2), "UnknownAgent()");
    assert.equal(revertReason(new Error("x")), undefined);
  });
});

describe("verifyManifestOnChain", () => {
  const provider = { pqc: generatePqcKeypair() };
  const providerEvm = "0x00000000000000000000000000000000000000d1" as const;
  const m: CapabilityManifest = buildManifest({
    capabilityId: "research.competitors",
    version: "1.0.0",
    providerId: "qor1p0n8xqcwlg6xu0nhdyl8a7h3qdkdc0mgkqv6ad",
    artifactHash: sha256Hex("code"),
    inputSchemaHash: sha256Hex("schema"),
    requiredPermissions: ["web.search"],
    allowedDestinations: ["api.tavily.com"],
    priceQor: "0.5",
    runtimeProfile: "qorax-gateway/credential-isolated",
    payTo: "0x1111111111111111111111111111111111111111",
  });

  /** A stand-in RPC holding one published version, its provider identity and key. */
  function chain(o: { status?: number; keyRef?: Hex; pubkey?: Uint8Array } = {}) {
    const stored = bytesToHex(canonicalBytes(m));
    const pubkey = bytesToHex(o.pubkey ?? provider.pqc.publicKey);
    const pub = {
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === "getVersionByKey")
          return {
            capabilityId: m.capabilityId,
            version: m.version,
            manifestHash: manifestHash(m),
            x402TermsHash: x402TermsHash(m.x402),
            priceWei: 500_000_000_000_000_000n,
            providerAgentId: 2n,
            providerId: m.providerId,
            publishedAt: 1n,
            status: o.status ?? 1,
            manifest: stored,
          };
        if (functionName === "getIdentity")
          return {
            agentId: 2n,
            owner: providerEvm,
            qorAddress: m.providerId,
            evmAddress: providerEvm,
            mldsaKeyRef: o.keyRef ?? keccak256(bytesToHex(provider.pqc.publicKey)),
            mlkemPublicKey: "0x",
            endpoint: "",
            metadataHash: ROOT_PARENT,
            registeredAt: 1n,
            updatedAt: 1n,
            revoked: false,
          };
        if (functionName === "pqcKeyStatus") return [true, 1, pubkey, true];
        const vk = versionKey(m.capabilityId, m.version);
        if (functionName === "capabilityCount") return 1n;
        if (functionName === "capabilityAt") return { capabilityId: m.capabilityId, providerAgentId: 2n, latest: o.status === 3 ? ROOT_PARENT : vk, versionCount: 1n };
        if (functionName === "versionKeysOf") return [vk];
        throw new Error(`unexpected ${functionName}`);
      },
    };
    return new RegistryClient(net, ADDR, pub as unknown as PublicClient);
  }

  it("accepts the published manifest and its genuine signature", async () => {
    const r = await chain().verifyManifestOnChain(m, { signature: signManifest(provider, m) });
    assert.equal(r.ok, true, JSON.stringify(r.checks));
    assert.equal(r.versionKey, versionKey("research.competitors", "1.0.0"));
    assert.equal(r.onChain?.manifest?.x402.payTo, m.x402.payTo);
  });

  it("refuses a tampered manifest", async () => {
    const tampered = { ...m, x402: { ...m.x402, payTo: "0x2222222222222222222222222222222222222222" as const } };
    const r = await chain().verifyManifestOnChain(tampered, { signature: signManifest(provider, m) });
    assert.equal(r.ok, false);
    const failed = r.checks.filter((c) => !c.ok).map((c) => c.name);
    assert.deepEqual(failed, ["manifest hash", "x402 terms", "manifest signature"]);
  });

  it("lists the on-chain catalog: latest usable manifests, verified on request", async () => {
    assert.deepEqual(await chain().listManifests(), [m]);
    assert.deepEqual(await chain().listManifests({ verify: true }), [m]);
    assert.deepEqual(await chain({ status: 3 }).listManifests({ all: true }), []);
    assert.deepEqual(await chain({ keyRef: keccak256(toHex("old key")) }).listManifests({ verify: true }), []);
  });

  it("refuses a revoked version, a rotated provider key and a foreign signature", async () => {
    const revoked = await chain({ status: 3 }).verifyManifestOnChain(m);
    assert.deepEqual(revoked.checks.filter((c) => !c.ok).map((c) => c.name), ["not revoked"]);
    const rotated = await chain({ keyRef: keccak256(toHex("old key")) }).verifyManifestOnChain(m);
    assert.deepEqual(rotated.checks.filter((c) => !c.ok).map((c) => c.name), ["provider key"]);
    const foreign = await chain().verifyManifestOnChain(m, { signature: signManifest({ pqc: generatePqcKeypair() }, m) });
    assert.deepEqual(foreign.checks.filter((c) => !c.ok).map((c) => c.name), ["manifest signature"]);
  });
});

describe("generated ABIs", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const pairs = [
    ["AgentRegistry", abis.agentRegistryAbi],
    ["CapabilityRegistry", abis.capabilityRegistryAbi],
    ["PolicyManager", abis.policyManagerAbi],
    ["ReceiptRegistry", abis.receiptRegistryAbi],
    ["DeliverableRegistry", abis.deliverableRegistryAbi],
  ] as const;
  for (const [name, abi] of pairs) {
    const path = `${root}contracts/artifacts/contracts/${name}.sol/${name}.json`;
    it(`${name} matches the compiled contract`, { skip: !existsSync(path) && "contracts not built" }, () => {
      const artifact = JSON.parse(readFileSync(path, "utf8")) as { abi: unknown };
      assert.deepEqual(abi, artifact.abi, "run pnpm contracts:build && pnpm registry:abi");
    });
  }
});
