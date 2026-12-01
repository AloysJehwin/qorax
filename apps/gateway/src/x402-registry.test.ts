/**
 * The x402 agent registry end to end, offline: the gateway sells under the terms stored in
 * CapabilityRegistry (a fake with the real record shapes), and an agent discovers the
 * capability, checks the 402 against the chain, pays and calls it.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { deriveUnifiedAccount, generateMnemonic, type UnifiedAccount } from "@qorechain/sdk";
import { getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import {
  X402Error,
  X402ReceiptBook,
  buildManifest,
  discoverAndCall,
  manifestHash,
  qoreNetwork,
  receiptCommitment,
  requirementProblems,
  verifyReceiptBatch,
  versionKey,
  x402TermsHash,
  type AgentIdentity,
  type CapabilityManifest,
  type CapabilityVersionRecord,
  type DiscoveryReader,
  type ManifestVerification,
  type PaymentRequired,
} from "@qorax/core";
import { createGateway } from "./app.ts";
import type { GeneratedCapabilities } from "./generated.ts";
import type { X402ChainReader, X402Registry } from "./x402.ts";

const CHAIN = "qorechain-diana";
const net = qoreNetwork({ QORE_NETWORK: "testnet" } as NodeJS.ProcessEnv);
const NOW = Math.floor(Date.now() / 1000);
const CAP_REG: Address = "0x00000000000000000000000000000000000000c2";
const RECEIPT_REG: Address = "0x00000000000000000000000000000000000000c4";
// The registry's payee differs from the gateway's PROVIDER_ADDRESS: the 402 must use the registry's.
const REG_PAY_TO: Address = getAddress("0x00000000000000000000000000000000000000ee");
const LOCAL_PAY_TO: Address = getAddress("0x00000000000000000000000000000000000000aa");
const PRICE = 250_000_000_000_000_000n; // docs.outline, 0.25 QOR

class FakeChain implements X402ChainReader {
  head = 100n;
  readonly txs = new Map<string, { from: Address; to: Address; value: bigint }>();
  add(from: Address, to: Address = REG_PAY_TO, value = PRICE): Hex {
    const hash = `0x${randomBytes(32).toString("hex")}` as Hex;
    this.txs.set(hash, { from, to, value });
    return hash;
  }
  async getTransaction(h: Hex) {
    const t = this.txs.get(h);
    return t ? { ...t, input: "0x" as Hex } : null;
  }
  async getTransactionReceipt(h: Hex) {
    return this.txs.has(h) ? { status: "success" as const, blockNumber: this.head - 1n } : null;
  }
  async getBlockNumber() {
    return this.head;
  }
  async getBlockTimestamp() {
    return BigInt(NOW - 5);
  }
}

/** CapabilityRegistry and AgentRegistry, as RegistryClient returns them. */
class FakeRegistry implements X402Registry, DiscoveryReader {
  readonly addresses = { capabilityRegistry: CAP_REG };
  readonly records = new Map<string, CapabilityVersionRecord>();
  pinned = true;
  fail?: string;
  reads = 0;
  constructor(readonly provider: AgentIdentity) {}
  publish(m: CapabilityManifest, o: Partial<CapabilityVersionRecord> = {}) {
    this.records.set(`${m.capabilityId}@${m.version}`, {
      capabilityId: m.capabilityId,
      version: m.version,
      versionKey: versionKey(m.capabilityId, m.version),
      manifestHash: manifestHash(m),
      x402TermsHash: x402TermsHash(m.x402),
      priceWei: BigInt(m.x402.maxAmountRequired),
      providerAgentId: this.provider.agentId,
      providerId: m.providerId,
      publishedAt: NOW - 100,
      status: "active",
      manifestJson: JSON.stringify(m),
      manifest: m,
      ...o,
    });
  }
  async getCapabilityVersion(id: string, version: string) {
    this.reads++;
    if (this.fail) throw new Error(this.fail);
    return this.records.get(`${id}@${version}`) ?? null;
  }
  async latestVersion(id: string) {
    return [...this.records.values()].find((r) => r.capabilityId === id && r.status !== "revoked") ?? null;
  }
  async isPinned() {
    return this.pinned;
  }
  async getIdentity() {
    return this.provider;
  }
  async verifyManifestOnChain(m: CapabilityManifest): Promise<ManifestVerification> {
    const r = this.records.get(`${m.capabilityId}@${m.version}`);
    const ok = Boolean(r && r.manifestHash === manifestHash(m));
    return { ok, versionKey: versionKey(m.capabilityId, m.version), checks: [{ name: "manifest hash", ok }], provider: this.provider };
  }
}

let payer: UnifiedAccount;
let gatewayAcc: UnifiedAccount;
const keys = new Map<string, Uint8Array>();

before(async () => {
  [payer, gatewayAcc] = await Promise.all([0, 1].map(() => deriveUnifiedAccount(generateMnemonic(256), 0))) as [UnifiedAccount, UnifiedAccount];
  for (const a of [payer, gatewayAcc]) keys.set(a.cosmos, a.pqc.publicKey);
});

const manifestFor = (providerId: string, o: Partial<Parameters<typeof buildManifest>[0]> = {}) =>
  buildManifest({
    capabilityId: "docs.outline",
    version: "1.0.0",
    providerId,
    artifactHash: `0x${"11".repeat(32)}`,
    inputSchemaHash: `0x${"22".repeat(32)}`,
    requiredPermissions: ["docs.format"],
    allowedDestinations: ["docs-provider"],
    priceQor: "0.25",
    runtimeProfile: "qorax-gateway/credential-isolated",
    payTo: REG_PAY_TO,
    ...o,
  });

function setup(o: { anchored?: Set<string>; generated?: GeneratedCapabilities; noRegistry?: boolean } = {}) {
  const identity: AgentIdentity = {
    agentId: 2n,
    owner: "0x0000000000000000000000000000000000000001",
    qorAddress: gatewayAcc.cosmos,
    evmAddress: getAddress(gatewayAcc.evm),
    mldsaKeyRef: keccak256(toHex("key")),
    mlkemPublicKey: "0x",
    endpoint: "http://gateway.test",
    metadataHash: `0x${"0".repeat(64)}`,
    registeredAt: NOW - 1000,
    updatedAt: NOW - 1000,
    revoked: false,
  };
  const reg = new FakeRegistry(identity);
  reg.publish(manifestFor(gatewayAcc.cosmos));
  const chain = new FakeChain();
  const receipts = new X402ReceiptBook({
    signer: gatewayAcc,
    evmChainId: 9800,
    receiptRegistry: RECEIPT_REG,
    isAnchored: async (id) => Boolean(o.anchored?.has(id.toLowerCase())),
  });
  const gw = createGateway({
    chainId: CHAIN,
    evmChainId: 9800,
    signer: gatewayAcc,
    publicKeyOf: async (a) => keys.get(a),
    upstreamApiKey: "demo_0123456789abcdef0123456789abcdef",
    x402: {
      payTo: LOCAL_PAY_TO,
      chain,
      ...(o.noRegistry ? {} : { registry: reg, providerId: gatewayAcc.cosmos, receipts }),
      isReceiptAnchored: async (id) => Boolean(o.anchored?.has(id.toLowerCase())),
      termsCacheSeconds: 0,
    },
    ...(o.generated ? { generated: o.generated } : {}),
  });
  const fetchImpl = ((u: string | URL | Request, i?: RequestInit) => gw.app.request(String(u), i)) as typeof fetch;
  return { reg, chain, receipts, app: gw.app, fetchImpl };
}

const BODY = JSON.stringify({ findings: ["Acme Pro is $12/month"] });
const unpaid = (app: ReturnType<typeof setup>["app"]) =>
  app.request("/x402/docs.outline", { method: "POST", headers: { "content-type": "application/json" }, body: BODY });

describe("gateway x402 terms from CapabilityRegistry", () => {
  it("builds the 402 from the on-chain manifest, with the registry entry in extra", async () => {
    const { app, reg } = setup();
    const res = await unpaid(app);
    assert.equal(res.status, 402);
    const r = ((await res.json()) as PaymentRequired).accepts[0]!;
    const rec = reg.records.get("docs.outline@1.0.0")!;
    assert.equal(r.payTo, REG_PAY_TO, "payee from the manifest, not PROVIDER_ADDRESS");
    assert.equal(r.maxAmountRequired, PRICE.toString());
    assert.equal(r.extra.manifestHash, rec.manifestHash);
    assert.equal(r.extra.versionKey, versionKey("docs.outline", "1.0.0"));
    assert.equal(r.extra.capabilityRegistry, CAP_REG);
    assert.deepEqual([r.extra.capabilityId, r.extra.version], ["docs.outline", "1.0.0"]);
    assert.deepEqual(requirementProblems(r, rec, CAP_REG), [], "the offer hashes to the published x402TermsHash");
  });

  it("refuses a revoked, unpinned, unpublished or foreign version, and fails closed when the chain is unreachable", async () => {
    const t = setup();
    t.reg.records.set("docs.outline@1.0.0", { ...t.reg.records.get("docs.outline@1.0.0")!, status: "revoked" });
    assert.equal((await unpaid(t.app)).status, 410);

    const u = setup();
    u.reg.pinned = false;
    const res = await unpaid(u.app);
    assert.equal(res.status, 410);
    assert.match(((await res.json()) as { reason: string }).reason, /not pinned/);

    const v = setup();
    v.reg.records.clear();
    assert.equal((await unpaid(v.app)).status, 503);

    const w = setup();
    w.reg.publish(manifestFor("qor1someoneelse0000000000000000000000000000"));
    const foreign = await unpaid(w.app);
    assert.equal(foreign.status, 503);
    assert.match(((await foreign.json()) as { reason: string }).reason, /another provider/);

    const x = setup();
    x.reg.fail = "connection refused";
    const down = await unpaid(x.app);
    assert.equal(down.status, 503);
    assert.match(((await down.json()) as { reason: string }).reason, /could not read CapabilityRegistry/);
  });

  it("caches a good registry read for termsCacheSeconds", async () => {
    const { reg } = setup();
    const { createGateway: make } = await import("./app.ts");
    const gw = make({
      chainId: CHAIN,
      evmChainId: 9800,
      signer: gatewayAcc,
      publicKeyOf: async () => undefined,
      upstreamApiKey: "demo_0123456789abcdef0123456789abcdef",
      x402: { chain: new FakeChain(), registry: reg, termsCacheSeconds: 60 },
    });
    await unpaid(gw.app);
    await unpaid(gw.app);
    assert.equal(reg.reads, 1);
  });
});

describe("x402 receipts for ReceiptRegistry", () => {
  it("returns a salted commitment with the receipt and signs pending receipts as one batch", async () => {
    const { reg, fetchImpl, app, chain } = setup();
    const r = await discoverAndCall(reg, {
      capabilityId: "docs.outline",
      input: JSON.parse(BODY),
      payer: { net, account: payer, fetchImpl, pay: async () => chain.add(getAddress(payer.evm)), retryDelayMs: 1 },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const body = r.body as { receipt: Record<string, unknown> & { receiptId: Hex }; anchor: { commitment: Hex; salt: Hex; receiptId: Hex; registry: Address; status: string } };
    assert.equal(body.anchor.status, "pending");
    assert.equal(body.anchor.registry, RECEIPT_REG);
    assert.equal(body.anchor.commitment, receiptCommitment(body.receipt, body.anchor.salt), "the payer can recompute the commitment");

    const pending = (await (await app.request("/v1/x402/receipts")).json()) as { pending: { receiptId: Hex }[] };
    assert.deepEqual(pending.pending.map((p) => p.receiptId), [body.receipt.receiptId]);
    const { batch } = (await (await app.request("/v1/x402/receipts/batch")).json()) as { batch: Parameters<typeof verifyReceiptBatch>[0] };
    assert.deepEqual(batch.receiptIds, [body.receipt.receiptId]);
    assert.deepEqual(batch.commitments, [body.anchor.commitment]);
    assert.equal(batch.signer, getAddress(gatewayAcc.evm));
    assert.ok(verifyReceiptBatch(batch, gatewayAcc.pqc.publicKey), "the batch verifies under the gateway's ML-DSA-87 key");
    assert.ok(!verifyReceiptBatch({ ...batch, commitments: [`0x${"00".repeat(32)}`] }, gatewayAcc.pqc.publicKey), "a changed commitment does not");
  });

  it("refuses a payment whose receipt is already anchored, even after the ledger is gone", async () => {
    const anchored = new Set<string>();
    const t = setup({ anchored });
    const tx = t.chain.add(getAddress(payer.evm));
    anchored.add(tx.toLowerCase());
    const r = await discoverAndCall(t.reg, {
      capabilityId: "docs.outline",
      input: JSON.parse(BODY),
      payer: { net, account: payer, fetchImpl: t.fetchImpl, pay: async () => tx, retries: 0 },
    });
    assert.equal(r.status, 402);
    assert.match((r.body as { error: string }).error, /anchored in ReceiptRegistry/);
  });
});

describe("x402 for Agent Factory tools (gen.*)", () => {
  const GEN = "gen.pricing-compare";
  const CREATOR: Address = getAddress("0x00000000000000000000000000000000000000cc");
  const GEN_PRICE = 50_000_000_000_000_000n; // 0.05 QOR

  /** A stand-in for the factory executor: resolves one published tool and records what ran. */
  function fakeGenerated(published: string[] = ["1.0.0"]) {
    const ran: string[] = [];
    const generated: GeneratedCapabilities = {
      handles: (id) => id.startsWith("gen."),
      async resolve(id) {
        const [base, pinned] = id.split("@");
        const version = pinned ?? published.at(-1);
        if (base !== GEN || !version || !published.includes(version)) return undefined;
        return { id, version, title: GEN, description: `Generated capability ${GEN}@${version}`, priceUqor: "50000", allowedDestinations: [], x402: false };
      },
      async serve(id) {
        ran.push(id);
        return { ok: true, result: { cheapest: "Acme" } };
      },
      mount() {},
    };
    return { generated, ran };
  }

  function genSetup(o: { noRegistry?: boolean; published?: string[] } = {}) {
    const g = fakeGenerated(o.published);
    const t = setup({ generated: g.generated, ...(o.noRegistry ? { noRegistry: true } : {}) });
    for (const version of o.published ?? ["1.0.0"]) {
      t.reg.publish(
        manifestFor(gatewayAcc.cosmos, {
          capabilityId: GEN,
          version,
          requiredPermissions: [],
          allowedDestinations: [],
          priceQor: "0.05",
          runtimeProfile: "isolated-no-network",
          payTo: CREATOR,
        }),
      );
    }
    return { ...t, ran: g.ran };
  }

  const unpaidGen = (app: ReturnType<typeof setup>["app"], ref = GEN) =>
    app.request(`/x402/${ref}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

  it("sells a published gen.* tool under its registry terms, paying its creator", async () => {
    const { app } = genSetup();
    const res = await unpaidGen(app);
    assert.equal(res.status, 402);
    const r = ((await res.json()) as PaymentRequired).accepts[0]!;
    assert.equal(r.payTo, CREATOR, "the creator is paid, not the gateway's PROVIDER_ADDRESS");
    assert.equal(r.maxAmountRequired, GEN_PRICE.toString());
    assert.deepEqual([r.extra.capabilityId, r.extra.version], [GEN, "1.0.0"]);
  });

  it("discovers, pays the creator and runs exactly the version the terms came from", async () => {
    const { reg, fetchImpl, chain, ran } = genSetup();
    let paidTo: string | undefined;
    const r = await discoverAndCall(reg, {
      capabilityId: GEN,
      input: {},
      payer: {
        net,
        account: payer,
        fetchImpl,
        pay: async (req) => {
          paidTo = req.payTo;
          return chain.add(getAddress(payer.evm), CREATOR, GEN_PRICE);
        },
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(paidTo, CREATOR);
    assert.deepEqual(ran, [`${GEN}@1.0.0`], "the executor gets the version-pinned reference");
  });

  it("an agent asking for an older version than the gateway serves refuses to pay", async () => {
    // The manifest's resource (/x402/gen.pricing-compare) carries no version, so the gateway
    // offers its latest (1.1.0); the agent wanted 1.0.0 and must not pay for something else.
    const { reg, fetchImpl, ran } = genSetup({ published: ["1.0.0", "1.1.0"] });
    await assert.rejects(
      discoverAndCall(reg, { capabilityId: GEN, version: "1.0.0", input: {}, payer: { net, account: payer, fetchImpl, pay: async () => assert.fail("must not pay") } }),
      /names another manifest/,
    );
    assert.equal(ran.length, 0);
  });

  it("does not sell gen.* tools without CapabilityRegistry terms, or tools that are not published", async () => {
    const local = genSetup({ noRegistry: true });
    assert.equal((await unpaidGen(local.app)).status, 404, "no registry: nobody to pay but the gateway, so not sold");
    const t = genSetup();
    assert.equal((await unpaidGen(t.app, "gen.not-published")).status, 404);
    assert.equal(t.ran.length, 0);
  });
});

describe("agent: discover and call", () => {
  it("discovers on chain, checks the 402 against the published terms, pays once and calls", async () => {
    const { reg, fetchImpl, chain } = setup();
    const events: string[] = [];
    let paid = 0;
    const r = await discoverAndCall(reg, {
      capabilityId: "docs.outline",
      input: JSON.parse(BODY),
      payer: {
        net,
        account: payer,
        fetchImpl,
        pay: async (req) => {
          paid++;
          assert.equal(req.payTo, REG_PAY_TO);
          return chain.add(getAddress(payer.evm));
        },
      },
      onEvent: (e) => events.push(e.type),
    });
    assert.equal(r.status, 200);
    assert.equal(paid, 1);
    assert.equal(r.url, "http://gateway.test/x402/docs.outline", "endpoint from the provider identity plus the manifest's resource");
    assert.deepEqual(events.slice(0, 5), ["found", "verified", "provider", "required", "terms-match"]);
    assert.equal(r.paymentResponse?.payer, getAddress(payer.evm));
  });

  it("refuses to pay when the gateway asks for terms the provider did not publish", async () => {
    const { reg, fetchImpl, chain } = setup();
    // The registry entry says 0.25 QOR to REG_PAY_TO; make the chain's stored terms hash disagree
    // with what the gateway will offer (as if the gateway swapped the payee).
    const rec = reg.records.get("docs.outline@1.0.0")!;
    const tampered = { ...rec, x402TermsHash: x402TermsHash({ ...rec.manifest!.x402, payTo: LOCAL_PAY_TO }) };
    const reader: DiscoveryReader = { ...reg, addresses: reg.addresses, latestVersion: async () => tampered, getCapabilityVersion: async () => tampered, verifyManifestOnChain: reg.verifyManifestOnChain.bind(reg), getIdentity: reg.getIdentity.bind(reg), isPinned: async () => true };
    await assert.rejects(
      discoverAndCall(reader, {
        capabilityId: "docs.outline",
        input: JSON.parse(BODY),
        payer: { net, account: payer, fetchImpl, pay: async () => assert.fail(`must not pay (${chain.head})`) },
      }),
      (e: unknown) => e instanceof X402Error && /x402TermsHash/.test(e.message),
    );
  });

  it("refuses a revoked or unpinned capability before calling anything", async () => {
    const { reg, fetchImpl } = setup();
    reg.pinned = false;
    await assert.rejects(
      discoverAndCall(reg, { capabilityId: "docs.outline", input: {}, payer: { net, account: payer, fetchImpl, pay: async () => assert.fail("must not pay") } }),
      /not pinned/,
    );
    const rec = reg.records.get("docs.outline@1.0.0")!;
    reg.records.set("docs.outline@1.0.0", { ...rec, status: "revoked" });
    await assert.rejects(
      discoverAndCall(reg, { capabilityId: "docs.outline", version: "1.0.0", input: {}, payer: { net, account: payer, fetchImpl, pay: async () => assert.fail("must not pay") } }),
      /revoked/,
    );
  });

  it("caps the payment at the payer's own limit and the registry price", async () => {
    const { reg, fetchImpl } = setup();
    await assert.rejects(
      discoverAndCall(reg, { capabilityId: "docs.outline", input: {}, payer: { net, account: payer, fetchImpl, maxAmountWei: PRICE - 1n, pay: async () => assert.fail("must not pay") } }),
      /above this payer's limit/,
    );
  });
});
