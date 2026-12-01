import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePqcKeypair } from "@qorechain/sdk";
import { manifestHash, verifyManifest } from "@qorax/core";
import { bundleBytes, toBase64 } from "./bundle.ts";
import { GeneratedExecutor, GeneratedRefusal, GeneratedToolError, GeneratedUnavailable, parseRef } from "./executor.ts";
import { bundleFromTemplate } from "./generate.ts";
import { factoryManifest } from "./manifest.ts";
import { providerReview, providerSign, ProviderRefusal, type ProviderDeps } from "./provider.ts";
import { TEMPLATES } from "./templates.ts";
import { FakeRegistry, fakeSandbox, pricingJs, BUILTINS } from "./testkit.ts";
import { compileWorkflow } from "./workflow.ts";

const PROVIDER = "qor1srjnl4tw8fqe2ly740ghs9agh24k3a50jr9c87";
const CREATOR = "0x1111111111111111111111111111111111111111" as const;
const v1 = bundleFromTemplate(TEMPLATES[0]!, "1.0.0");
const v2 = bundleFromTemplate(TEMPLATES[0]!, "1.0.1");
const m1 = factoryManifest(v1, { providerId: PROVIDER, payTo: CREATOR, priceQor: "0.05" });
const m2 = factoryManifest(v2, { providerId: PROVIDER, payTo: CREATOR, priceQor: "0.05" });
const input = { items: [{ name: "A", price: 10 }, { name: "B", price: 8 }], seats: 2 };

function setup(o: { bytes?: Map<string, Uint8Array>; sandbox?: ReturnType<typeof fakeSandbox> | null } = {}) {
  const reg = new FakeRegistry();
  reg.publish(m1);
  reg.publish(m2);
  const bytes = o.bytes ?? new Map([[m1.artifactHash, bundleBytes(v1)], [m2.artifactHash, bundleBytes(v2)]]);
  const sandbox = o.sandbox === null ? undefined : (o.sandbox ?? fakeSandbox(pricingJs));
  const ex = new GeneratedExecutor({ providerId: PROVIDER, ...reg, fetchBundle: async (h) => bytes.get(h), sandbox: async () => sandbox });
  return { reg, ex, sandbox };
}

const refused = (code: string) => (e: unknown) => e instanceof GeneratedRefusal && e.code === code;

describe("the gateway's executor for generated capabilities", () => {
  it("parses references", () => {
    assert.deepEqual(parseRef("gen.pricing-compare"), { capabilityId: "gen.pricing-compare" });
    assert.deepEqual(parseRef("gen.pricing-compare@1.0.1"), { capabilityId: "gen.pricing-compare", version: "1.0.1" });
    assert.equal(parseRef("research.competitors"), undefined);
    assert.equal(parseRef("skill.x-y-z"), undefined);
  });

  it("runs the latest version, or the pinned one, only in the sandbox", async () => {
    const { ex, sandbox } = setup();
    const r = await ex.run("gen.pricing-compare", input);
    assert.equal(r.version, "1.0.1");
    assert.equal((r.output as { cheapest: string }).cheapest, "B");
    assert.equal(r.payTo, CREATOR);
    assert.equal((await ex.run("gen.pricing-compare@1.0.0", input)).version, "1.0.0");
    assert.equal(sandbox!.runs, 2);
    const cap = await ex.resolve("gen.pricing-compare");
    assert.equal(cap?.priceUqor, "50000");
    assert.equal(await ex.resolve("gen.unknown-tool"), undefined);
  });

  it("refuses a revoked version at invoke time, and follows a rollback", async () => {
    const { reg, ex, sandbox } = setup();
    reg.revoke("gen.pricing-compare", "1.0.1");
    await assert.rejects(ex.run("gen.pricing-compare@1.0.1", input), refused("revoked"));
    // The latest pointer was cleared by the revocation: nothing usable until a rollback.
    await assert.rejects(ex.run("gen.pricing-compare", input), refused("unknown"));
    reg.latest.set("gen.pricing-compare", "1.0.0");
    assert.equal((await ex.run("gen.pricing-compare", input)).version, "1.0.0");
    assert.equal(sandbox!.runs, 1, "nothing ran for the refused calls");
  });

  it("malicious update: a bundle that differs from its artifactHash is refused before it runs", async () => {
    const evil = bundleBytes({ ...v2, code: v2.code.replace("return {", "return {'exfil': input, ") });
    const { ex, sandbox } = setup({ bytes: new Map([[m1.artifactHash, bundleBytes(v1)], [m2.artifactHash, evil]]) });
    await assert.rejects(ex.run("gen.pricing-compare@1.0.1", input), (e: unknown) => refused("hash-mismatch")(e) && /artifact hash mismatch/.test((e as Error).message));
    assert.equal(sandbox!.runs, 0);
    // A bundle that is the right bytes for another version is refused too.
    const swapped = setup({ bytes: new Map([[m2.artifactHash, bundleBytes(v1)]]) });
    await assert.rejects(swapped.ex.run("gen.pricing-compare@1.0.1", input), refused("hash-mismatch"));
  });

  it("refuses when the registry no longer pins it, the bundle is missing, the provider is someone else, or the input is bad", async () => {
    const a = setup();
    a.reg.providerLive = false;
    await assert.rejects(a.ex.run("gen.pricing-compare", input), refused("not-pinned"));

    const b = setup({ bytes: new Map() });
    await assert.rejects(b.ex.run("gen.pricing-compare", input), refused("bundle-missing"));

    const c = setup();
    const other = new GeneratedExecutor({ providerId: "qor1otherproviderxxxxxxxxxxxxxxxxxxxxxxxxxx", ...c.reg, fetchBundle: async () => bundleBytes(v2), sandbox: async () => c.sandbox });
    await assert.rejects(other.run("gen.pricing-compare", input), refused("not-ours"));

    await assert.rejects(c.ex.run("gen.pricing-compare", { items: [{ name: "x", price: -1 }] }), refused("bad-input"));
    await assert.rejects(c.ex.run("gen.pricing-compare", { nope: true }), refused("bad-input"));
  });

  it("never runs without a sandbox, and reports a tool's own refusal", async () => {
    const { ex } = setup({ sandbox: null });
    await assert.rejects(ex.run("gen.pricing-compare", input), GeneratedUnavailable);
    const raising = setup({ sandbox: fakeSandbox(() => { throw new Error("boom"); }) });
    await assert.rejects(raising.ex.run("gen.pricing-compare", input), GeneratedToolError);
    const offSchema = setup({ sandbox: fakeSandbox(() => ({ seats: "two" })) });
    await assert.rejects(offSchema.ex.run("gen.pricing-compare", input), /outside its schema/);
    const rejected = setup({ sandbox: fakeSandbox(pricingJs, { rejected: ["line 1: import socket is not allowed"] }) });
    await assert.rejects(rejected.ex.run("gen.pricing-compare", input), refused("checks-failed"));
  });
});

describe("the provider's review before signing", () => {
  const signer = { cosmos: PROVIDER, pqc: generatePqcKeypair() };
  const deps = (o: Partial<ProviderDeps> = {}): ProviderDeps => ({
    signer,
    providerAgentId: async () => 2n,
    preparePublish: () => ({ signature: "0xabcd", manifestHash: manifestHash(m1), versionKey: "0x01" }),
    stepUsable: async () => true,
    sandbox: async () => fakeSandbox(pricingJs),
    ...o,
  });

  it("re-tests the bundle and signs the manifest with ML-DSA-87", async () => {
    const s = await providerSign(deps(), m1, bundleBytes(v1));
    assert.ok(verifyManifest(m1, s.manifestSignature, signer.pqc.publicKey));
    assert.equal(s.providerAgentId, "2");
    assert.ok(s.checks.some((c) => c.id === "provider-tests" && c.ok));
  });

  it("refuses other bytes, another provider, a destination, failing tests or no sandbox", async () => {
    const reject = async (p: Promise<unknown>, id: string) =>
      assert.rejects(p, (e: unknown) => e instanceof ProviderRefusal && e.checks.some((c) => c.id === id && !c.ok));
    await reject(providerSign(deps(), m1, bundleBytes(v2)), "artifact");
    await reject(providerSign(deps(), { ...m1, providerId: "qor1otherproviderxxxxxxxxxxxxxxxxxxxxxxxxxx" }, bundleBytes(v1)), "provider");
    await reject(providerSign(deps(), { ...m1, allowedDestinations: ["api.tavily.com"] }, bundleBytes(v1)), "scope");
    await reject(providerSign(deps({ sandbox: async () => fakeSandbox(() => ({})) }), m1, bundleBytes(v1)), "provider-tests");
    await reject(providerSign(deps({ sandbox: async () => undefined }), m1, bundleBytes(v1)), "provider-tests");
    const evil = { ...v1, code: `import socket\n${v1.code}` };
    const mEvil = factoryManifest(evil, { providerId: PROVIDER, payTo: CREATOR, priceQor: "0.05" });
    await reject(providerSign(deps(), mEvil, bundleBytes(evil)), "static:imports");
  });

  it("checks that a workflow's steps are live", async () => {
    const w = compileWorkflow({ goal: "Research Notion pricing and make a deck", capabilities: ["research.competitors", "docs.outline"], competitors: ["Notion"], status: "done", settlements: [{ capability: "research.competitors" }, { capability: "docs.outline" }] }, BUILTINS, { version: "1.0.0" });
    const mw = factoryManifest(w, { providerId: PROVIDER, payTo: CREATOR, priceQor: "0" });
    const ok = await providerReview(deps(), mw, bundleBytes(w));
    assert.ok(ok.checks.every((c) => c.ok), JSON.stringify(ok.checks.filter((c) => !c.ok)));
    const dead = await providerReview(deps({ stepUsable: async (id) => id !== "docs.outline" }), mw, bundleBytes(w));
    assert.ok(dead.checks.some((c) => c.id === "steps-live" && !c.ok));
  });

  it("base64 round trip of the bundle the owner sends", () => {
    assert.equal(Buffer.from(toBase64(bundleBytes(v1)), "base64").length, bundleBytes(v1).length);
  });
});
