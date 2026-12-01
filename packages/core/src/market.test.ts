import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { keccak256, toHex, type Hex } from "viem";
import { deliveryAddresses } from "./deliver-config.ts";
import { buildManifest, manifestHash, x402TermsHash, type CapabilityManifest } from "./manifest.ts";
import { marketSnapshot, type MarketReader } from "./market.ts";
import { qoreNetwork } from "./network.ts";
import type { AgentIdentity, CapabilityVersionRecord } from "./registry.ts";
import { versionKey } from "./registry-messages.ts";

const net = qoreNetwork({ QORE_NETWORK: "testnet" });
const GATEWAY = "qor1srjnl4tw8fqe2ly740ghs9agh24k3a50jr9c87";
const addresses = {
  agentRegistry: "0x00000000000000000000000000000000000000a1",
  capabilityRegistry: "0x00000000000000000000000000000000000000a2",
  policyManager: "0x00000000000000000000000000000000000000a3",
  receiptRegistry: "0x00000000000000000000000000000000000000a4",
  deliverableRegistry: "0x00000000000000000000000000000000000000a5",
} as const;

const manifest = (id: string, version: string, price: string): CapabilityManifest =>
  buildManifest({
    capabilityId: id,
    version,
    providerId: GATEWAY,
    artifactHash: `0x${"11".repeat(32)}`,
    inputSchemaHash: `0x${"22".repeat(32)}`,
    requiredPermissions: [id === "model.claude" ? "model.invoke" : "web.search"],
    allowedDestinations: ["api.tavily.com"],
    priceQor: price,
    runtimeProfile: "qorax-gateway/credential-isolated",
    payTo: "0x00000000000000000000000000000000000000ee",
  });

const record = (m: CapabilityManifest, status: CapabilityVersionRecord["status"]): CapabilityVersionRecord => ({
  capabilityId: m.capabilityId,
  version: m.version,
  versionKey: versionKey(m.capabilityId, m.version),
  manifestHash: manifestHash(m),
  x402TermsHash: x402TermsHash(m.x402),
  priceWei: BigInt(m.x402.maxAmountRequired),
  providerAgentId: 2n,
  providerId: m.providerId,
  publishedAt: 1_764_600_000,
  status,
  manifestJson: JSON.stringify(m),
  manifest: m,
});

const identity: AgentIdentity = {
  agentId: 2n,
  owner: "0x00000000000000000000000000000000000000b1",
  qorAddress: GATEWAY,
  evmAddress: "0x80E53fd56E3A41957C9eaBd1785Fa8BAAB68F68f",
  mldsaKeyRef: keccak256(toHex("key")),
  mlkemPublicKey: "0x",
  endpoint: "https://qorax-navy.vercel.app",
  metadataHash: `0x${"0".repeat(64)}`,
  registeredAt: 1_764_600_000,
  updatedAt: 1_764_600_000,
  revoked: false,
};

function reader(): MarketReader & { identityReads: number } {
  const research1 = record(manifest("research.competitors", "1.0.0", "0.5"), "revoked");
  const research2 = record(manifest("research.competitors", "1.1.0", "0.4"), "active");
  const claude = record(manifest("model.claude", "1.0.0", "0.1"), "active");
  const r = {
    identityReads: 0,
    addresses,
    listCapabilities: async () => [
      { capabilityId: "research.competitors", providerAgentId: 2n, latestVersionKey: research2.versionKey, versions: [research1, research2] },
      { capabilityId: "model.claude", providerAgentId: 2n, latestVersionKey: claude.versionKey, versions: [claude] },
    ],
    getIdentity: async () => {
      r.identityReads++;
      return identity;
    },
    reputationOf: async () => ({ count: 1n, averageScore: 95n }),
    isPinned: async (_id: string, v: string) => v !== "1.0.0",
    verifyManifestOnChain: async (m: CapabilityManifest) => ({
      ok: m.version !== "1.0.0" || m.capabilityId === "model.claude",
      versionKey: versionKey(m.capabilityId, m.version),
      checks: [
        { name: "not revoked", ok: m.version !== "1.0.0" || m.capabilityId === "model.claude" },
        { name: "provider key", ok: true },
      ],
    }),
    validationsOf: async (h: Hex) =>
      h === research2.manifestHash
        ? [{ requestHash: keccak256(toHex("v")), validator: "0x00000000000000000000000000000000000000c1" as const, requester: identity.owner, responded: true, response: 88, requestUri: "ipfs://req", requestedAt: 1, respondedAt: 2 }]
        : [],
  };
  return r;
}

describe("market snapshot", () => {
  it("lists every version with status, pinning, price, terms, verification, reputation and validations", async () => {
    const r = reader();
    const snap = await marketSnapshot(r, net, {
      gatewayQor: GATEWAY,
      describe: (id) => (id === "research.competitors" ? { title: "Competitor pricing research", description: "Live web search" } : undefined),
      served: (id) => ({ MCP: true, HTTP: true, x402: id !== "model.claude" }),
      now: () => new Date("2026-12-02T00:00:00Z"),
    });
    assert.equal(snap.source, "chain");
    assert.equal(snap.readAt, "2026-12-02T00:00:00.000Z");
    assert.equal(r.identityReads, 1, "one identity read per provider");
    const research = snap.capabilities[0]!;
    assert.equal(research.title, "Competitor pricing research");
    assert.equal(research.latestVersion, "1.1.0");
    assert.deepEqual(
      research.versions.map((v) => [v.version, v.status, v.pinned, v.latest, v.priceQor, v.verified.ok]),
      [
        ["1.0.0", "revoked", false, false, "0.5", false],
        ["1.1.0", "active", true, true, "0.4", true],
      ],
    );
    assert.equal(research.versions[1]!.x402?.resource, "/x402/research.competitors");
    assert.deepEqual(research.versions[1]!.requiredPermissions, ["web.search"]);
    assert.equal(research.versions[1]!.validations[0]?.response, 88);
    assert.deepEqual(research.provider.reputation, { count: "1", averageScore: "95" });
    assert.equal(research.provider.thisGateway, true);
    assert.equal(research.provider.keyCurrent, true);
    assert.deepEqual(research.interfaces.map((i) => [i.name, i.supported]), [["MCP", true], ["x402", true], ["HTTP", true]]);
    assert.match(research.interfaces[1]!.detail, /POST https:\/\/qorax-navy\.vercel\.app\/x402\/research\.competitors, 0\.4 QOR per call/);
    // Declared x402 terms, but this gateway does not sell Claude turns per call.
    const claude = snap.capabilities[1]!;
    assert.deepEqual(claude.interfaces.map((i) => [i.name, i.supported]), [["MCP", true], ["x402", false], ["HTTP", true]]);
    assert.match(claude.interfaces[1]!.detail, /does not sell it per call/);
    assert.doesNotThrow(() => JSON.stringify(snap), "plain JSON: no bigints");
  });

  it("does not claim this backend's interfaces for another provider", async () => {
    const snap = await marketSnapshot(reader(), net, { gatewayQor: "qor1other", served: () => ({ MCP: true, HTTP: true, x402: true }) });
    const i = snap.capabilities[0]!.interfaces;
    assert.equal(snap.capabilities[0]!.provider.thisGateway, false);
    assert.deepEqual(i.map((x) => [x.name, x.supported]), [["MCP", false], ["x402", true], ["HTTP", false]]);
  });
});

describe("sealed delivery addresses", () => {
  it("default to the built-in testnet contracts, take env overrides and have off switches", () => {
    const a = deliveryAddresses(net, {});
    assert.deepEqual(a?.source, { registry: "built-in", data: "built-in", agentRegistry: "built-in" });
    assert.equal(a?.registry, "0x79Fa108AF605bA093Dc5aa0Ad59F11a14206feB6");
    assert.equal(deliveryAddresses(net, { DELIVERABLE_REGISTRY_ADDRESS: `0x${"ab".repeat(20)}` })?.source.registry, "env");
    assert.equal(deliveryAddresses(net, { SEALED_DELIVERY: "off" }), undefined);
    assert.equal(deliveryAddresses(net, { DELIVERABLE_REGISTRY_ADDRESS: "none" }), undefined);
    assert.equal(deliveryAddresses(net, { DELIVERABLE_DATA_ADDRESS: "off" })?.data, undefined);
    assert.equal(deliveryAddresses(qoreNetwork({ QORE_NETWORK: "mainnet" }), {}), undefined);
    assert.throws(() => deliveryAddresses(net, { DELIVERABLE_DATA_ADDRESS: "0x12" }), /DELIVERABLE_DATA_ADDRESS must be a 0x address/);
  });
});
