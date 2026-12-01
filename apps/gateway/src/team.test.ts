/**
 * The agent team at the gateway: on-chain task grants (PolicyManager, modelled in memory
 * with the contract's rules and hashes), child agents admitted by key commitment, and the
 * atomic budget reservation. contracts/test/AgentTeam.ts runs the same gateway against the
 * real contract.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evmToQor, generatePqcKeypair } from "@qorechain/sdk";
import { DATA_ANALYZE_MANIFEST, DataAnalyzeError, type DataAnalyzeCapability } from "@qorax/sandbox";
import {
  capabilityVersionKeys,
  newChildSigner,
  randomGrantNonce,
  signEnvelope,
  taskGrantTerms,
  type ChildSigner,
  type MessageSigner,
} from "@qorax/core";
import { getAddress, parseEther, type Address, type Hex } from "viem";
import { createGateway } from "./app.ts";
import { CAPABILITIES } from "./capabilities.ts";
import { MemoryPolicyManager, PolicyRefusal } from "./memory-policy.ts";

const CHAIN = "qorechain-diana";
const PM: Address = "0x00000000000000000000000000000000000000fe";
const TASK: Hex = `0x${"22".repeat(32)}`;
const OTHER_TASK: Hex = `0x${"33".repeat(32)}`;
const ref = (id: string) => ({ id, version: CAPABILITIES.find((c) => c.id === id)!.version });

interface Account extends MessageSigner {
  evm: Address;
}
function account(n: number): Account {
  const evm = getAddress(`0x${n.toString(16).padStart(40, "0")}`);
  return { evm, cosmos: evmToQor(evm), pqc: generatePqcKeypair() };
}
const owner = account(0xa1);
const lead = account(0xa2);
const gatewaySigner = account(0xa3);
const stranger = account(0xa4);
const keys = new Map([owner, lead, gatewaySigner, stranger].map((a) => [a.cosmos, a.pqc.publicKey]));
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");

function fakeAnalyze(delayMs = 0): DataAnalyzeCapability & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    manifest: DATA_ANALYZE_MANIFEST,
    calls,
    async invoke(input) {
      calls.push(input);
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if ((input as { file?: { name?: string } }).file?.name === "broken.csv") throw new DataAnalyzeError("the file is not valid UTF-8 CSV");
      return { capability: "data.analyze", rowCount: 3, tables: [], charts: [] } as never;
    },
  };
}

/** A task with a root grant of `budget` QOR on chain, its gateway, and helpers. */
async function setup(o: { budget?: string; maxCalls?: number; analyzeDelayMs?: number; readDelayMs?: number } = {}) {
  let clock = 1_900_000_000;
  const now = () => clock;
  const policy = new MemoryPolicyManager({ chainId: 9800, address: PM, now });
  policy.readDelayMs = o.readDelayMs ?? 0;
  policy.openTask(TASK, { owner: owner.evm, agent: lead.evm, budget: parseEther("3"), perCallCap: parseEther("1"), expiresAt: clock + 3600 });
  policy.openTask(OTHER_TASK, { owner: owner.evm, agent: lead.evm, budget: parseEther("3"), perCallCap: parseEther("1"), expiresAt: clock + 3600 });
  const caps = ["research.competitors", "docs.outline", "data.analyze", "model.claude"];
  const rootTerms = taskGrantTerms({
    taskId: TASK,
    agent: lead.evm,
    capabilities: caps.map(ref),
    budgetWei: parseEther(o.budget ?? "2"),
    perCallWei: parseEther("1"),
    maxCalls: o.maxCalls ?? 20,
    expiresAt: clock + 3600,
  });
  const root = policy.recordGrant(owner.evm, rootTerms);
  const analyze = fakeAnalyze(o.analyzeDelayMs);
  const { app, audit } = createGateway({
    chainId: CHAIN,
    evmChainId: 9800,
    signer: gatewaySigner,
    publicKeyOf: async (a) => keys.get(a),
    upstreamApiKey: "demo_0123456789abcdef0123456789abcdef",
    ownerAddress: owner.cosmos,
    escrowAddress: "0x00000000000000000000000000000000000000e5",
    providerAddress: "0x00000000000000000000000000000000000000aa",
    policy,
    dataAnalyze: analyze,
    now,
  });
  const post = (path: string, body: unknown) => app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const grantEnvelope = (policyGrant: Hex | undefined, taskId: Hex = TASK) =>
    signEnvelope(owner, {
      chainId: CHAIN,
      to: "gateway",
      type: "grant",
      taskId,
      now: clock,
      body: { agent: lead.cosmos, capabilities: caps, maxCalls: o.maxCalls ?? 20, expiresAt: clock + 3600, ...(policyGrant ? { policyGrant } : {}) },
    });
  const invoke = (from: MessageSigner, capability: string, input: Record<string, unknown> = {}) =>
    post("/v1/invoke", signEnvelope(from, { chainId: CHAIN, to: "gateway", type: "invoke", taskId: TASK, now: clock, body: { capability, input } }));
  /** The lead delegates on chain; the child then presents its key and grant to the gateway. */
  function delegate(role: string, capabilityIds: string[], budget: string, perCall: string, maxCalls: number, expiresIn = 1800) {
    const child = newChildSigner();
    const grantHash = policy.delegate(lead.evm, root, {
      taskId: TASK,
      agent: child.evm,
      capabilities: capabilityVersionKeys(capabilityIds.map(ref)),
      budget: parseEther(budget),
      perCallCap: parseEther(perCall),
      maxCalls,
      expiresAt: BigInt(clock + expiresIn),
      nonce: randomGrantNonce(),
    });
    return { child, grantHash, role };
  }
  const register = (c: { child: ChildSigner; grantHash: Hex; role: string }, signer: MessageSigner = c.child, publicKey = c.child.pqc.publicKey) =>
    post("/v1/delegations", signEnvelope(signer, { chainId: CHAIN, to: "gateway", type: "delegation", taskId: TASK, now: clock, body: { grantHash: c.grantHash, publicKey: b64(publicKey), role: c.role } }));
  return {
    app,
    audit,
    policy,
    root,
    analyze,
    post,
    grantEnvelope,
    invoke,
    delegate,
    register,
    advance: (s: number) => (clock += s),
    get clock() {
      return clock;
    },
  };
}

const reasonOf = async (r: Response) => ((await r.json()) as { reason?: string }).reason ?? "";

describe("gateway: on-chain task grant and delegated child agents", () => {
  it("accepts the owner's grant only with its own task's root grant on chain", async () => {
    const t = await setup();
    const elsewhere = t.policy.recordGrant(
      owner.evm,
      taskGrantTerms({ taskId: OTHER_TASK, agent: lead.evm, capabilities: [ref("docs.outline")], budgetWei: parseEther("1"), perCallWei: parseEther("1"), maxCalls: 2, expiresAt: t.clock + 600 }),
    );
    const wrong = await t.post("/v1/grants", t.grantEnvelope(elsewhere));
    assert.equal(wrong.status, 400);
    assert.match(await reasonOf(wrong), /another task/);
    const unknown = await t.post("/v1/grants", t.grantEnvelope(`0x${"99".repeat(32)}`));
    assert.match(await reasonOf(unknown), /no such grant/);
    assert.equal((await t.post("/v1/grants", t.grantEnvelope(t.root))).status, 200);
  });

  it("checks the lead's calls on chain: revoking the root grant stops new calls", async () => {
    const t = await setup();
    await t.post("/v1/grants", t.grantEnvelope(t.root));
    assert.equal((await t.invoke(lead, "docs.outline", { findings: ["a"] })).status, 200);
    t.policy.revoke(owner.evm, t.root);
    const r = await t.invoke(lead, "docs.outline", { findings: ["a"] });
    assert.equal(r.status, 403);
    assert.match(await reasonOf(r), /PolicyManager: the grant was revoked/);
  });

  it("admits a child by the key its child grant commits to, and only for the capabilities in that grant", async () => {
    const t = await setup();
    await t.post("/v1/grants", t.grantEnvelope(t.root));
    const research = t.delegate("research", ["research.competitors"], "1", "0.5", 2);
    // Before it registers, the gateway has no key for it: its messages do not authenticate.
    const early = await t.invoke(research.child, "research.competitors", { competitors: ["Acme"] });
    assert.equal(early.status, 401);
    assert.match(await reasonOf(early), /no ML-DSA-87 key/);
    const reg = await t.register(research);
    assert.equal(reg.status, 200, await reg.clone().text());
    const ok = await t.invoke(research.child, "research.competitors", { competitors: ["Acme"] });
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { receipt?: { amountWei: string; taskId: string } };
    assert.equal(body.receipt?.amountWei, "500000000000000000", "a receipt for the lead to settle in TaskEscrow");
    assert.equal(body.receipt?.taskId, TASK);

    const outside = await t.invoke(research.child, "docs.outline", { findings: ["x"] });
    assert.equal(outside.status, 403);
    assert.match(await reasonOf(outside), /not in the research agent's grant/);
    assert.ok(t.audit.recent().some((e) => e.kind === "delegation" && /research agent admitted/.test(e.message)));
  });

  it("refuses a key that the child grant does not commit to", async () => {
    const t = await setup();
    await t.post("/v1/grants", t.grantEnvelope(t.root));
    const research = t.delegate("research", ["research.competitors"], "1", "0.5", 2);
    const thief = newChildSigner();
    // The thief's own key and address, but the victim's grant.
    const own = await t.register({ child: thief, grantHash: research.grantHash, role: "research" });
    assert.equal(own.status, 403);
    assert.match(await reasonOf(own), /does not commit to this key/);
    // The victim's address, signed with the thief's key.
    const spoof = await t.register(research, { cosmos: research.child.cosmos, pqc: thief.pqc }, thief.pqc.publicKey);
    assert.equal(spoof.status, 403);
    assert.match(await reasonOf(spoof), /not the address this key is committed to/);
    // A stranger's on-chain account is not a delegated agent either.
    assert.equal((await t.invoke(stranger, "research.competitors", { competitors: ["Acme"] })).status, 403);
  });

  it("refuses a child budget above what the parent has left: PolicyManager reverts, and the gateway admits nothing", async () => {
    const t = await setup({ budget: "2" });
    await t.post("/v1/grants", t.grantEnvelope(t.root));
    t.delegate("research", ["research.competitors"], "1", "0.5", 2);
    t.delegate("analysis", ["data.analyze"], "0.5", "0.25", 2);
    // 0.5 QOR left: the escalation is refused on chain with the contract's own error.
    const helper = newChildSigner();
    const terms = {
      taskId: TASK,
      agent: helper.evm,
      capabilities: capabilityVersionKeys(["research.competitors", "docs.outline", "data.analyze", "model.claude"].map(ref)),
      budget: parseEther("1.5"),
      perCallCap: parseEther("1"),
      maxCalls: 10,
      expiresAt: BigInt(t.clock + 600),
      nonce: randomGrantNonce(),
    };
    assert.throws(
      () => t.policy.delegate(lead.evm, t.root, terms),
      (e: unknown) => e instanceof PolicyRefusal && e.errorName === "ExceedsParentBudget" && e.args[0] === parseEther("1.5") && e.args[1] === parseEther("0.5"),
    );
    // A child cannot hand out more than it holds either (it cannot even sign the transaction:
    // its address has no secp256k1 key), and the gateway never heard of the refused grant.
    const { grantHash: wouldBe } = { grantHash: `0x${"77".repeat(32)}` as Hex };
    const r = await t.register({ child: helper, grantHash: wouldBe, role: "helper" });
    assert.equal(r.status, 403);
    assert.match(await reasonOf(r), /no such grant in PolicyManager/);
    assert.equal((await t.invoke(helper, "docs.outline", { findings: ["x"] })).status, 401, "never admitted, so it cannot even authenticate");
  });

  it("refuses an expired child", async () => {
    const t = await setup();
    await t.post("/v1/grants", t.grantEnvelope(t.root));
    const presentation = t.delegate("presentation", ["docs.outline"], "0.5", "0.25", 2, 60);
    assert.equal((await t.register(presentation)).status, 200);
    assert.equal((await t.invoke(presentation.child, "docs.outline", { findings: ["x"] })).status, 200);
    t.advance(120);
    const r = await t.invoke(presentation.child, "docs.outline", { findings: ["x"] });
    assert.equal(r.status, 403);
    assert.match(await reasonOf(r), /presentation agent's grant expired/);
    // And an expired child cannot join late.
    const late = t.delegate("presentation", ["docs.outline"], "0.25", "0.25", 1, 30);
    t.advance(60);
    assert.match(await reasonOf(await t.register(late)), /not active/);
  });

  it("refuses a child whose grant the parent revoked, and every child once the root is revoked", async () => {
    const t = await setup();
    await t.post("/v1/grants", t.grantEnvelope(t.root));
    const research = t.delegate("research", ["research.competitors"], "1", "0.5", 2);
    const presentation = t.delegate("presentation", ["docs.outline"], "0.5", "0.25", 2);
    assert.equal((await t.register(research)).status, 200);
    assert.equal((await t.register(presentation)).status, 200);
    assert.equal((await t.invoke(research.child, "research.competitors", { competitors: ["Acme"] })).status, 200);

    t.policy.revoke(lead.evm, research.grantHash); // the parent (issuer) revokes its child
    const r = await t.invoke(research.child, "research.competitors", { competitors: ["Acme"] });
    assert.equal(r.status, 403);
    assert.match(await reasonOf(r), /revoked/);
    assert.equal((await t.invoke(presentation.child, "docs.outline", { findings: ["x"] })).status, 200, "its sibling is unaffected");

    t.policy.revoke(owner.evm, t.root);
    const p = await t.invoke(presentation.child, "docs.outline", { findings: ["x"] });
    assert.equal(p.status, 403);
    assert.match(await reasonOf(p), /no longer active/);
  });

  it("reserves budget atomically: concurrent calls from one child never exceed its grant", async () => {
    const t = await setup({ analyzeDelayMs: 30, readDelayMs: 5 });
    await t.post("/v1/grants", t.grantEnvelope(t.root));
    const analysis = t.delegate("analysis", ["data.analyze"], "0.5", "0.25", 5); // budget for 2 calls at 0.25
    assert.equal((await t.register(analysis)).status, 200);
    const input = { file: { name: "sales.csv", text: "a,b\n1,2\n" } };
    const results = await Promise.all(Array.from({ length: 5 }, () => t.invoke(analysis.child, "data.analyze", input)));
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 200, 403, 403, 403]);
    const reasons = await Promise.all(results.filter((r) => r.status === 403).map(reasonOf));
    for (const reason of reasons) assert.match(reason, /analysis agent's (own allowance|grant budget)/);
    assert.equal(t.analyze.calls.length, 2, "the sandbox ran only the calls the budget covers");
  });

  it("reserves across the team: children and the lead together stay within the root grant", async () => {
    const t = await setup({ budget: "1", analyzeDelayMs: 20, readDelayMs: 3 });
    await t.post("/v1/grants", t.grantEnvelope(t.root));
    const analysis = t.delegate("analysis", ["data.analyze"], "0.5", "0.25", 4);
    assert.equal((await t.register(analysis)).status, 200);
    const input = { file: { name: "sales.csv", text: "a,b\n1,2\n" } };
    // The lead keeps 0.5 of its own; the child holds 0.5. Fire everything at once.
    const all = await Promise.all([
      ...Array.from({ length: 3 }, () => t.invoke(analysis.child, "data.analyze", input)),
      ...Array.from({ length: 3 }, () => t.invoke(lead, "docs.outline", { findings: ["x"] })),
    ]);
    const ok = all.filter((r) => r.status === 200).length;
    assert.equal(ok, 4, "2 child calls + 2 lead calls = 1 QOR, the root budget");
    const leadRefusal = await reasonOf(all.slice(3).find((r) => r.status === 403)!);
    assert.match(leadRefusal, /lead agent's own allowance/);
  });

  it("counts every team member's calls against the owner's call limit", async () => {
    const t = await setup({ maxCalls: 3 });
    await t.post("/v1/grants", t.grantEnvelope(t.root));
    const presentation = t.delegate("presentation", ["docs.outline"], "1", "0.25", 3);
    await t.register(presentation);
    assert.equal((await t.invoke(lead, "docs.outline", { findings: ["x"] })).status, 200);
    assert.equal((await t.invoke(presentation.child, "docs.outline", { findings: ["x"] })).status, 200);
    assert.equal((await t.invoke(presentation.child, "docs.outline", { findings: ["x"] })).status, 200);
    const r = await t.invoke(lead, "docs.outline", { findings: ["x"] });
    assert.equal(r.status, 403);
    assert.match(await reasonOf(r), /owner's call limit/);
  });

  it("gives the budget back when a call fails", async () => {
    const t = await setup();
    await t.post("/v1/grants", t.grantEnvelope(t.root));
    const analysis = t.delegate("analysis", ["data.analyze"], "0.25", "0.25", 3); // one call's worth
    await t.register(analysis);
    const bad = await t.invoke(analysis.child, "data.analyze", { file: { name: "broken.csv", text: "x" } });
    assert.equal(bad.status, 422);
    assert.match(await reasonOf(bad), /not valid UTF-8/);
    const good = await t.invoke(analysis.child, "data.analyze", { file: { name: "sales.csv", text: "a\n1\n" } });
    assert.equal(good.status, 200, "the refused call did not consume the budget");
  });
});
