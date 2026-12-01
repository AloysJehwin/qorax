import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryStore } from "@qorax/store";
import { bundleBytes } from "./bundle.ts";
import { GeneratedExecutor, GeneratedRefusal } from "./executor.ts";
import { claudeGenerator, templateGenerator } from "./generate.ts";
import { factoryRoutes } from "./routes.ts";
import { FactoryService, factoryTokenKey, openProposal } from "./service.ts";
import { BUILTINS, fakeChain, fakeSandbox, pricingJs } from "./testkit.ts";
import type { TaskRecordLike } from "./workflow.ts";

const PROVIDER = "qor1srjnl4tw8fqe2ly740ghs9agh24k3a50jr9c87";
const NEED = "compare subscription prices across vendors for a team of seats";

function service(o: { store?: boolean; sandbox?: boolean } = {}) {
  const chain = fakeChain({ providerId: PROVIDER, builtins: BUILTINS });
  const sandbox = fakeSandbox(pricingJs);
  const svc = new FactoryService({
    chain,
    ...(o.store === false ? {} : { store: new MemoryStore() }),
    tokenKey: factoryTokenKey("owner secret"),
    sandbox: async () => (o.sandbox === false ? undefined : sandbox),
    generator: async () => templateGenerator,
    reviewer: "qor1owner",
  });
  return { svc, chain, sandbox };
}

const task: TaskRecordLike = {
  goal: "Research the pricing of Notion and Asana and prepare a presentation for our product",
  capabilities: ["research.competitors", "docs.outline"],
  competitors: ["Notion", "Asana"],
  status: "done",
  settlements: [{ capability: "research.competitors" }, { capability: "docs.outline" }],
};

describe("the factory pipeline", () => {
  it("search -> generate -> checks + quarantine -> approve -> publish -> invoke -> revoke -> roll back", async () => {
    const { svc, chain } = service();
    const p = await svc.proposeTool(NEED);
    assert.equal(p.record.status, "checked", JSON.stringify(p.record.checks.filter((c) => !c.ok)));
    assert.equal(p.record.bundle.capabilityId, "gen.pricing-compare");
    assert.equal(p.record.bundle.version, "1.0.0");
    assert.ok(p.record.checks.find((c) => c.id === "tests")?.ok);
    assert.match(p.record.notes.join(" "), /Template-generated/);

    await assert.rejects(svc.publish({ id: p.record.id }), /approve the proposal first/);
    const a = await svc.approve({ id: p.record.id }, "looks right");
    assert.equal(a.record.review?.by, "qor1owner");
    const pub = await svc.publish({ id: p.record.id });
    assert.equal(pub.record.status, "published");
    const m = pub.record.publication!.manifest;
    assert.equal(m.providerId, PROVIDER);
    assert.equal(m.x402.payTo, chain.creator, "the creator is paid");
    assert.equal(m.runtimeProfile, "qorax-factory/python-sandbox-no-network");
    assert.deepEqual(m.allowedDestinations, []);
    assert.equal(m.artifactHash, p.record.artifactHash);

    // A revision of a published tool is the next version.
    const r = await svc.revise({ id: p.record.id }, { code: p.record.bundle.kind === "tool" ? p.record.bundle.code.replace("round(spread, 1)", "round(spread, 2)") : "" });
    assert.equal(r.record.bundle.version, "1.0.1");
    assert.equal(r.record.revises, p.record.id);
    await svc.approve({ id: r.record.id });
    await svc.publish({ id: r.record.id });

    const ex = new GeneratedExecutor({ providerId: PROVIDER, ...chain.registry, fetchBundle: async (h) => chain.bundles.get(h), sandbox: async () => fakeSandbox(pricingJs) });
    assert.equal((await ex.run("gen.pricing-compare", { items: [{ name: "a", price: 1 }] })).version, "1.0.1");

    await svc.revoke("gen.pricing-compare", "1.0.1", "found a bug");
    await assert.rejects(ex.run("gen.pricing-compare@1.0.1", { items: [{ name: "a", price: 1 }] }), (e: unknown) => e instanceof GeneratedRefusal && e.code === "revoked");
    await svc.rollback("gen.pricing-compare", "1.0.0");
    assert.equal((await ex.run("gen.pricing-compare", { items: [{ name: "a", price: 1 }] })).version, "1.0.0");
    assert.deepEqual(chain.calls, ["publish gen.pricing-compare@1.0.0", "publish gen.pricing-compare@1.0.1", "revoke gen.pricing-compare@1.0.1", "setLatest gen.pricing-compare@1.0.0"]);
  });

  it("does not generate when a published capability already fits, unless forced", async () => {
    const { svc } = service();
    await assert.rejects(svc.proposeTool("research competitor pricing with sources"), /already fits/);
  });

  it("a failing revision can't be approved: an edit that adds network access fails its checks", async () => {
    const { svc } = service();
    const p = await svc.proposeTool(NEED);
    const evil = await svc.revise({ id: p.record.id }, { code: `import socket\n${(p.record.bundle as { code: string }).code}` });
    assert.equal(evil.record.status, "failed-checks");
    assert.ok(evil.record.checks.some((c) => c.id === "imports" && !c.ok));
    await assert.rejects(svc.approve({ id: evil.record.id }), /can't be approved/);
    const rejected = await svc.reject({ id: evil.record.id }, "network access");
    assert.equal(rejected.record.status, "rejected");
  });

  it("without a sandbox nothing is tested, so nothing can be approved", async () => {
    const { svc } = service({ sandbox: false });
    const p = await svc.proposeTool(NEED);
    assert.equal(p.record.status, "failed-checks");
    assert.match(p.record.checks.find((c) => c.id === "tests")!.detail, /never unsandboxed/);
  });

  it("compiles a completed task into a skill and publishes it with price 0 and runtimeProfile workflow", async () => {
    const { svc } = service();
    const s = await svc.proposeSkill(task);
    assert.equal(s.record.status, "checked", JSON.stringify(s.record.checks.filter((c) => !c.ok)));
    await svc.approve({ id: s.record.id });
    const pub = await svc.publish({ id: s.record.id });
    assert.equal(pub.record.publication!.manifest.runtimeProfile, "workflow");
    assert.equal(pub.record.publication!.manifest.pricing.amount, "0");
    assert.ok(!JSON.stringify(pub.record.bundle).includes("Notion"));
  });

  it("stateless (hosted): proposals travel as sealed tokens that can't be edited", async () => {
    const { svc } = service({ store: false });
    const p = await svc.proposeTool(NEED);
    assert.deepEqual(await svc.list(), []);
    const key = factoryTokenKey("owner secret");
    assert.equal(openProposal(key, p.token).id, p.record.id);
    // Flip a failed check to "ok" inside the token: the HMAC no longer matches.
    const forged = p.token.slice(0, -4) + (p.token.endsWith("AAAA") ? "BBBB" : "AAAA");
    await assert.rejects(svc.approve({ token: forged }), /changed or made elsewhere/);
    assert.throws(() => openProposal(factoryTokenKey("someone else"), p.token), /changed or made elsewhere/);
    const a = await svc.approve({ token: p.token });
    const pub = await svc.publish({ token: a.token });
    assert.equal(pub.record.status, "published");
  });

  it("the HTTP routes", async () => {
    const { svc } = service();
    const app = factoryRoutes({ getService: async () => svc, mode: "local", taskById: (id) => (id === "t1" ? task : undefined) });
    const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const st = (await (await app.request("/status")).json()) as { generator: string; sandbox: boolean; stateless: boolean };
    assert.deepEqual([st.generator, st.sandbox, st.stateless], ["template", true, false]);
    const p = (await (await post("/propose", { need: NEED })).json()) as { record: { id: string; status: string } };
    assert.equal(p.record.status, "checked");
    assert.equal((await post("/propose", { need: "short" })).status, 400);
    const sk = await post("/skill", { taskId: "t1" });
    assert.equal(sk.status, 200);
    assert.equal((await post("/skill", { taskId: "nope" })).status, 404);
    const list = (await (await app.request("/proposals")).json()) as { proposals: unknown[] };
    assert.equal(list.proposals.length, 2);
    assert.equal((await post("/approve", { id: p.record.id })).status, 200);
    const pub = (await (await post("/publish", { id: p.record.id })).json()) as { steps: string[]; record: { status: string } };
    assert.equal(pub.record.status, "published");
    assert.ok(pub.steps.length > 0);
    assert.equal((await post("/revoke", { capabilityId: "research.competitors", version: "1.0.0", reason: "x" })).status, 400);
    assert.equal((await post("/try", { capability: "gen.pricing-compare" })).status, 404);
  });

  it("Claude generation through the gateway (stubbed model turn)", async () => {
    const turn = async () => ({
      content: [
        {
          type: "text",
          text: "```json\n" + JSON.stringify({
            capabilityId: "gen.word-count",
            title: "Word count",
            description: "Counts words",
            priceQor: "0.01",
            inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
            outputSchema: { type: "object", properties: { words: { type: "integer" } }, required: ["words"] },
            code: "def run(input):\n    if not isinstance(input['text'], str):\n        raise ValueError('text')\n    return {'words': len(input['text'].split())}\n",
            tests: [{ name: "two words", input: { text: "a b" }, expect: { words: 2 } }, { name: "missing text", input: {}, expectError: true }],
            docs: "# gen.word-count",
            skill: "Count words.",
          }) + "\n```",
        },
      ],
    });
    const g = claudeGenerator(turn);
    const out = await g.generate("count words", { version: "1.0.0" });
    assert.equal(out.bundle.capabilityId, "gen.word-count");
    assert.equal(out.bundle.generator.kind, "claude");
    assert.deepEqual(out.bundle.permissions.allowedDestinations, []);
    assert.equal(bundleBytes(out.bundle).length > 0, true);
  });
});
