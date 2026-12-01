import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryStore } from "@qorax/store";
import { decodeReference, encodeReference, signAuthorization, AUTH_TTL } from "./authorization.ts";
import { searchCatalog, gatewayCatalog, catalogFromEnv, onChainCatalog, type CapabilityManifest } from "./catalog.ts";
import { chainReceipt, chainTaskStatus, MAX_CHUNK } from "./chain.ts";
import { deliverableVerifier } from "./deliverables.ts";
import { openProposal, permissionCard, permissionCardText, proposalHash, proposalSealKey, sealProposal } from "./proposal.ts";
import { CAPS, FakeChain, fakeRunner, mallory, net, owner, proposeInput, receiptIdFor, testConnect } from "./testkit.ts";

const KEY = proposalSealKey("test owner secret");

describe("proposals", () => {
  it("seal and open round-trip; the hash is stable", async () => {
    const { connect } = testConnect();
    const p = await connect.propose(proposeInput);
    const o = openProposal(KEY, p.token);
    assert.ok(o.ok);
    if (!o.ok) return;
    assert.deepEqual(o.proposal, p.proposal);
    assert.equal(o.hash, p.hash);
    assert.equal(proposalHash(o.proposal), p.hash);
  });

  it("refuses an altered or foreign proposal", async () => {
    const { connect } = testConnect();
    const p = await connect.propose(proposeInput);
    const forged = sealProposal(proposalSealKey("someone else"), { ...p.proposal, budget: { ...p.proposal.budget, totalQor: "25" } });
    assert.deepEqual(openProposal(KEY, forged), { ok: false, reason: "the proposal was not issued by this backend, or was altered" });
    const flipped = p.token.slice(0, 20) + (p.token[20] === "A" ? "B" : "A") + p.token.slice(21);
    assert.equal(openProposal(KEY, flipped).ok, false);
    assert.equal(openProposal(KEY, "hello").ok, false);
  });

  it("renders the blueprint 5.4 permission card", async () => {
    const { connect } = testConnect();
    const p = await connect.propose(proposeInput);
    const card = permissionCard(p.proposal);
    assert.equal(card.budget.totalQor, "3");
    assert.deepEqual(
      card.capabilities.map((c) => `${c.id}@${c.version}`),
      ["research.competitors@1.0.0", "docs.outline@1.0.0"],
    );
    const text = permissionCardText(card);
    for (const s of ["Allowed:", "Not allowed:", "total cap of 3 QOR", "Approve by:", "Expires:", "External irreversible actions", "Send email"]) assert.ok(text.includes(s), s);
    assert.ok(p.approvalUrl.startsWith("https://console.test/#approve=qxp1."));
  });

  it("validates budgets and capabilities before proposing", async () => {
    const { connect } = testConnect();
    await assert.rejects(connect.propose({ ...proposeInput, budget: { totalQor: "100" } }), /Budget/);
    await assert.rejects(connect.propose({ ...proposeInput, inputs: { capabilities: ["model.claude"] } }), /not available/);
    await assert.rejects(connect.propose({ ...proposeInput, budget: { totalQor: "3", perCallQor: "0.2" } }), /below the price of research.competitors/);
    await assert.rejects(connect.propose({ ...proposeInput, goal: "short" }), /10 to 2000/);
  });
});

describe("approval and run_task authorization", () => {
  async function approved(o: Parameters<typeof testConnect>[0] = {}) {
    const t = testConnect(o);
    const p = await t.connect.propose(proposeInput);
    const a = await t.connect.approve(p.token);
    return { ...t, p, ref: a.reference };
  }

  it("runs with the owner's approval, streaming steps", async () => {
    const { connect, p, ref } = await approved();
    const steps: string[] = [];
    const r = await connect.run(p.proposal.taskId, ref, (s) => steps.push(s.kind));
    assert.equal(r.status, "done");
    assert.equal(r.spent_qor, "0.75");
    assert.deepEqual(steps, ["authorized", "funded", "settled", "done"]);
  });

  it("refuses a missing reference", async () => {
    const { connect, p, runner } = await approved();
    await assert.rejects(connect.run(p.proposal.taskId, undefined), /authorization_reference is required/);
    await assert.rejects(connect.run(p.proposal.taskId, ""), /authorization_reference is required/);
    assert.equal((runner as ReturnType<typeof fakeRunner>).runs.length, 0);
  });

  it("refuses a reference for another proposal", async () => {
    const t = testConnect();
    const a = await t.connect.propose(proposeInput);
    const b = await t.connect.propose({ ...proposeInput, goal: "Research the pricing of ClickUp and prepare a deck" });
    const refA = (await t.connect.approve(a.token)).reference;
    // Used for B's task id.
    await assert.rejects(t.connect.run(b.proposal.taskId, refA), /for another task/);
    // A's approval spliced onto B's proposal.
    const decoded = decodeReference(refA);
    assert.ok(decoded.ok);
    if (!decoded.ok) return;
    const spliced = encodeReference(b.token, decoded.auth);
    await assert.rejects(t.connect.run(b.proposal.taskId, spliced), /for another proposal/);
    assert.equal((t.runner as ReturnType<typeof fakeRunner>).runs.length, 0);
  });

  it("refuses an expired reference", async () => {
    const t = testConnect();
    const p = await t.connect.propose(proposeInput);
    const past = Math.floor(Date.now() / 1000) - AUTH_TTL - 120;
    const auth = signAuthorization(owner, { chainId: net.chainId, taskId: p.proposal.taskId, proposalHash: p.hash, now: past });
    await assert.rejects(t.connect.run(p.proposal.taskId, encodeReference(p.token, auth)), /expired/);
  });

  it("refuses a reference signed by a non-owner key", async () => {
    const t = testConnect();
    const p = await t.connect.propose(proposeInput);
    // Mallory signs as herself.
    const own = signAuthorization(mallory, { chainId: net.chainId, taskId: p.proposal.taskId, proposalHash: p.hash });
    await assert.rejects(t.connect.run(p.proposal.taskId, encodeReference(p.token, own)), /not from the task owner/);
    // Mallory claims to be the owner but signs with her own ML-DSA-87 key.
    const forged = signAuthorization({ cosmos: owner.cosmos, pqc: mallory.pqc }, { chainId: net.chainId, taskId: p.proposal.taskId, proposalHash: p.hash });
    await assert.rejects(t.connect.run(p.proposal.taskId, encodeReference(p.token, forged)), /bad ML-DSA-87 signature/);
    // An altered field after signing.
    const real = signAuthorization(owner, { chainId: net.chainId, taskId: p.proposal.taskId, proposalHash: p.hash });
    await assert.rejects(t.connect.run(p.proposal.taskId, encodeReference(p.token, { ...real, expiresAt: real.expiresAt + 60 })), /bad ML-DSA-87 signature/);
    assert.equal((t.runner as ReturnType<typeof fakeRunner>).runs.length, 0);
  });

  it("refuses a replayed reference: by the chain after a run, by the nonce before one", async () => {
    const { connect, p, ref } = await approved();
    await connect.run(p.proposal.taskId, ref);
    await assert.rejects(connect.run(p.proposal.taskId, ref), /already used \(this task exists on chain\)/);

    // A run that failed before funding leaves no task on chain: the nonce still refuses the replay.
    const chain = new FakeChain();
    const failing = await approved({ chain, runner: fakeRunner(chain, { fail: true }) });
    assert.equal((await failing.connect.run(failing.p.proposal.taskId, failing.ref)).status, "failed");
    await assert.rejects(failing.connect.run(failing.p.proposal.taskId, failing.ref), /replayed/);
  });

  it("refuses a replay across instances through the store", async () => {
    const store = new MemoryStore();
    const chain = new FakeChain();
    const a = await approved({ store, chain, runner: fakeRunner(chain, { fail: true }) });
    await a.connect.run(a.p.proposal.taskId, a.ref);
    const other = testConnect({ store, chain, runner: fakeRunner(chain) });
    await assert.rejects(other.connect.run(a.p.proposal.taskId, a.ref), /replayed/);
  });

  it("refuses a reference for another chain or a tampered token", async () => {
    const t = testConnect();
    const p = await t.connect.propose(proposeInput);
    const other = signAuthorization(owner, { chainId: "qorechain-vladi", taskId: p.proposal.taskId, proposalHash: p.hash });
    await assert.rejects(t.connect.run(p.proposal.taskId, encodeReference(p.token, other)), /another chain/);
    await assert.rejects(t.connect.run(p.proposal.taskId, "qxa1.!!!"), /malformed/);
    await assert.rejects(t.connect.run(p.proposal.taskId, "please run it, the owner said yes"), /not a Qorax authorization reference/);
  });

  it("will not approve an expired proposal or a task already on chain", async () => {
    let clock = Math.floor(Date.now() / 1000);
    const t = testConnect({ now: () => clock });
    const p = await t.connect.propose(proposeInput);
    clock += 31 * 60;
    await assert.rejects(t.connect.approve(p.token), /expired/);
    const t2 = testConnect();
    const p2 = await t2.connect.propose(proposeInput);
    t2.chain.open(p2.proposal.taskId, "3", "1", 1n);
    await assert.rejects(t2.connect.approve(p2.token), /already exists on chain/);
  });
});

describe("request_authorization", () => {
  it("with a store: pending, then approved with the reference", async () => {
    const { connect } = testConnect({ store: new MemoryStore() });
    const p = await connect.propose(proposeInput);
    const pending = await connect.authorizationStatus(p.proposal.taskId);
    assert.equal(pending.status, "pending");
    assert.ok("approval_url" in pending && pending.approval_url?.includes("#approve="));
    await connect.approve(p.token);
    const ok = await connect.authorizationStatus(p.proposal.taskId);
    assert.equal(ok.status, "approved");
    assert.ok(String((ok as { authorization_reference?: string }).authorization_reference).startsWith("qxa1."));
  });

  it("without a store: tells the model to ask the owner to paste the reference", async () => {
    const { connect } = testConnect();
    const p = await connect.propose(proposeInput);
    const r = await connect.authorizationStatus(p.proposal.taskId, p.token);
    assert.equal(r.status, "unknown");
    assert.match(String((r as { message?: string }).message), /paste/);
  });
});

describe("status, result, cancel and verification from the chain", () => {
  it("reads TaskEscrow state and events in chunks of at most 10,000 blocks", async () => {
    const t = testConnect();
    const p = await t.connect.propose(proposeInput);
    await t.connect.run(p.proposal.taskId, (await t.connect.approve(p.token)).reference);
    t.chain.ranges.length = 0;
    const view = await chainTaskStatus(t.chain, net, p.proposal.taskId);
    assert.equal(view.state, "open");
    assert.equal(view.depositedQor, "3");
    assert.equal(view.spentQor, "0.75");
    assert.equal(view.remainingQor, "2.25");
    assert.equal(view.charges.length, 2);
    assert.ok(view.opened);
    assert.equal(view.scan.complete, true);
    // TaskOpened sits 30,000 blocks back: four chunks, none wider than 10,000.
    assert.equal(t.chain.ranges.length, 4);
    for (const [from, to] of t.chain.ranges) assert.ok(to - from + 1n <= MAX_CHUNK);
  });

  it("stops scanning at the lookback limit and says so", async () => {
    const chain = new FakeChain();
    const taskId = `0x${"ab".repeat(32)}` as const;
    chain.open(taskId, "3", "1", 1_000n);
    const view = await chainTaskStatus(chain, net, taskId, { maxChunks: 3 });
    assert.equal(view.scan.complete, false);
    assert.equal(view.opened, undefined);
    assert.equal(chain.ranges.length, 3);
  });

  it("get_task_status, get_task_result and cancel_task with a refund", async () => {
    const t = testConnect();
    const p = await t.connect.propose(proposeInput);
    await t.connect.run(p.proposal.taskId, (await t.connect.approve(p.token)).reference);
    const st = await t.connect.status(p.proposal.taskId);
    assert.equal(st.status, "done");
    const res = await t.connect.result(p.proposal.taskId);
    assert.ok("deck" in res && res.deck?.title === "Pricing");
    assert.equal(res.deliverable_on_chain.ok, false);
    assert.match(JSON.stringify(res.deliverable_on_chain), /no deliverable verifier configured/);
    const c = await t.connect.cancel(p.proposal.taskId);
    assert.equal(c.refund_qor, "2.25");
    const closed = await t.connect.status(p.proposal.taskId);
    assert.equal(closed.status, "closed");
    assert.equal((closed as { chain?: { closed?: { refundQor: string } } }).chain?.closed?.refundQor, "2.25");
    assert.equal((await t.connect.cancel(p.proposal.taskId)).already, true);
    await assert.rejects(t.connect.cancel(`0x${"00".repeat(32)}`), /no such task/);
  });

  it("reports an unknown task as not found", async () => {
    const t = testConnect();
    assert.equal((await t.connect.status(`0x${"12".repeat(32)}`)).status, "not-found");
    await assert.rejects(t.connect.status("0x12"), /64 hex/);
  });

  it("verify_receipt finds the settlement on chain", async () => {
    const t = testConnect();
    const p = await t.connect.propose(proposeInput);
    await t.connect.run(p.proposal.taskId, (await t.connect.approve(p.token)).reference);
    const r = await chainReceipt(t.chain, net, receiptIdFor(p.proposal.taskId, 1));
    assert.equal(r.settled, true);
    assert.equal(r.taskId?.toLowerCase(), p.proposal.taskId);
    assert.equal(r.amountQor, "0.5");
    assert.match(r.verification, /pqcVerify/);
    assert.equal((await t.connect.verifyReceipt(`0x${"99".repeat(32)}`)).settled, false);
  });

  it("verify_deliverable says why when no verifier is wired, and uses the built-in registry by default", async () => {
    const t = testConnect();
    const r = await t.connect.verifyDeliverable("1");
    assert.equal(r.ok, false);
    assert.match(r.problems.join(" "), /no deliverable verifier/);
    assert.equal(r.registry, "0x79Fa108AF605bA093Dc5aa0Ad59F11a14206feB6", "the testnet DeliverableRegistry built into @qorax/core");
    assert.match(String((r as { token_explorer?: string }).token_explorer), /explore\.qore\.network\/token\/0x79Fa/);
    const off = deliverableVerifier(net, { SEALED_DELIVERY: "off" }, { verify: async () => assert.fail("off") });
    assert.equal(off.wired, false);
    assert.match(off.reason ?? "", /SEALED_DELIVERY=off/);
    const impl = {
      verify: async (_n: unknown, reg: string, id: bigint) => ({ ok: true, record: { taskId: "0x1", owner: "qor1owner", contentHash: "0x2", sealedHash: "0x3", uri: `qorax://${reg}` }, problems: [String(id)] }),
    };
    const wired = deliverableVerifier(net, { DELIVERABLE_REGISTRY_ADDRESS: `0x${"ee".repeat(20)}` }, impl);
    assert.equal(wired.wired, true);
    assert.equal((await wired.verify(7n)).record?.uri, "qorax://0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", "env overrides the built-in address");
    assert.equal(deliverableVerifier(net, {}, impl).registry, "0x79Fa108AF605bA093Dc5aa0Ad59F11a14206feB6");
  });
});

describe("catalog sources", () => {
  const PROVIDER_QOR = "qor1srjnl4tw8fqe2ly740ghs9agh24k3a50jr9c87";
  const manifest: CapabilityManifest = {
    capabilityId: "research.competitors",
    version: "2.0.0",
    providerId: PROVIDER_QOR,
    artifactHash: `0x${"aa".repeat(32)}`,
    inputSchemaHash: `0x${"bb".repeat(32)}`,
    requiredPermissions: ["web.search"],
    allowedDestinations: ["api.tavily.com"],
    pricing: { asset: "QOR", unit: "call", amount: "0.4" },
    runtimeProfile: "qorax-gateway/credential-isolated",
    signatureAlgorithm: "ML-DSA-87",
    x402: {
      scheme: "qorechain-exact",
      network: "qorechain-diana",
      resource: "/x402/research.competitors",
      payTo: "0x00000000000000000000000000000000000000aa",
      maxAmountRequired: "400000000000000000",
      asset: "native",
    },
  };

  it("reads the on-chain registry by default (built-in addresses), verified manifests only", async () => {
    const gw = gatewayCatalog(() => CAPS, { providerId: "gw" });
    let asked: { verify?: boolean } | undefined;
    let registry: string | undefined;
    const { catalog, note } = catalogFromEnv({}, gw, (address) => {
      registry = address;
      return {
        listManifests: async (o) => {
          asked = o;
          return [manifest];
        },
      };
    }, { describe: (id) => (id === "research.competitors" ? { title: "Competitor pricing research", description: "Live web search" } : undefined), providerId: PROVIDER_QOR });
    assert.equal(note, undefined);
    assert.equal(registry, "0xFE8C6E27c8152AD6a7a5896c4cd1C507A97063B1", "the testnet CapabilityRegistry built into @qorax/core");
    const [e] = await catalog.list();
    assert.equal(catalog.kind, "on-chain");
    assert.deepEqual(asked, { verify: true });
    assert.equal(e?.priceUqor, "400000");
    assert.equal(e?.title, "Competitor pricing research");
    assert.equal(e?.registry, registry);
    assert.equal(e?.verified, true);
    assert.match(e?.manifestHash ?? "", /^0x[0-9a-f]{64}$/);
    assert.equal(e?.available, true);
    assert.equal(e?.manifest?.x402.scheme, "qorechain-exact");
  });

  it("falls back to the gateway list when the chain can't be read, and says so", async () => {
    const gw = gatewayCatalog(() => CAPS, { providerId: "gw" });
    const { catalog } = catalogFromEnv({}, gw, () => ({ listManifests: async () => Promise.reject(new Error("connect ECONNREFUSED")) }));
    const list = await catalog.list();
    assert.equal(catalog.kind, "gateway");
    assert.match(catalog.note ?? "", /could not be read \(connect ECONNREFUSED\)/);
    assert.deepEqual(list.map((e) => e.source), CAPS.map(() => "gateway"));
    const slow = catalogFromEnv({}, gw, () => ({ listManifests: () => new Promise<CapabilityManifest[]>(() => {}) }), { timeoutMs: 20 }).catalog;
    await slow.list();
    assert.match(slow.note ?? "", /no answer in 20 ms/);
    assert.equal(catalogFromEnv({ CAPABILITY_CATALOG: "gateway" }, gw).catalog, gw, "an explicit switch to the gateway list");
    assert.match(catalogFromEnv({ QORE_NETWORK: "mainnet" }, gw).note ?? "", /no CapabilityRegistry for mainnet/);
  });

  it("lists another provider's capability but does not offer it to run here", async () => {
    const [e] = await onChainCatalog({ listManifests: async () => [{ ...manifest, providerId: "qor1someoneelse" }] }, { providerId: PROVIDER_QOR }).list();
    assert.equal(e?.available, false);
    assert.match(e?.unavailableReason ?? "", /another provider/);
  });

  it("search and inspect report the on-chain source and the manifest's x402 terms", async () => {
    const { connect } = testConnect({ catalog: onChainCatalog({ listManifests: async () => [manifest] }, { registry: "0xFE8C6E27c8152AD6a7a5896c4cd1C507A97063B1" }) });
    const s = await connect.search("pricing");
    assert.equal(s.source, "on-chain");
    const i = await connect.inspect("research.competitors");
    assert.equal(i.registered_on_chain, true);
    assert.equal((i as { verified_against_chain?: boolean }).verified_against_chain, true);
    assert.equal((i as { x402?: { resource: string } }).x402?.resource, "/x402/research.competitors");
  });

  it("search ranks by keywords and applies constraints", async () => {
    const all = await gatewayCatalog(() => CAPS, { providerId: "gw" }).list();
    assert.equal(searchCatalog(all, "competitor pricing")[0]?.capabilityId, "research.competitors");
    assert.deepEqual(searchCatalog(all, "", { maxPriceQor: "0.3" }).map((e) => e.capabilityId), ["docs.outline", "model.claude"]);
    assert.deepEqual(searchCatalog(all, "", { allowedDestinations: ["api.tavily.com"] }).map((e) => e.capabilityId), ["research.competitors"]);
    const inspected = await onChainCatalog({ listManifests: async () => [manifest] }).list();
    assert.equal(inspected[0]?.source, "on-chain");
  });
});
