import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePqcKeypair } from "@qorechain/sdk";
import { signEnvelope, verifyManifest, type MessageSigner } from "@qorax/core";
import { GeneratedExecutor, TEMPLATES, bundleBytes, bundleFromTemplate, factoryManifest, toBase64, type ProviderDeps } from "@qorax/factory";
import { FakeRegistry, fakeSandbox, pricingJs } from "@qorax/factory/testkit";
import { createGateway } from "./app.ts";
import { generatedCapabilities } from "./generated.ts";

const CHAIN = "qorechain-diana";
const mk = (cosmos: string): MessageSigner => ({ cosmos, pqc: generatePqcKeypair() });
const owner = mk("qor1owner");
const agent = mk("qor1agent");
const gatewaySigner = mk("qor1srjnl4tw8fqe2ly740ghs9agh24k3a50jr9c87");
const keys = new Map([owner, agent, gatewaySigner].map((a) => [a.cosmos, a.pqc.publicKey]));
const TASK = "0x" + "22".repeat(32);
const CREATOR = "0x1111111111111111111111111111111111111111" as const;

const v1 = bundleFromTemplate(TEMPLATES[0]!, "1.0.0");
const v2 = bundleFromTemplate(TEMPLATES[0]!, "1.0.1");
const m1 = factoryManifest(v1, { providerId: gatewaySigner.cosmos, payTo: CREATOR, priceQor: "0.05" });
const m2 = factoryManifest(v2, { providerId: gatewaySigner.cosmos, payTo: CREATOR, priceQor: "0.05" });

function gateway(bytes = new Map([[m1.artifactHash, bundleBytes(v1)], [m2.artifactHash, bundleBytes(v2)]])) {
  const reg = new FakeRegistry();
  reg.publish(m1);
  reg.publish(m2);
  const sandbox = fakeSandbox(pricingJs);
  const executor = new GeneratedExecutor({ providerId: gatewaySigner.cosmos, ...reg, fetchBundle: async (h) => bytes.get(h), sandbox: async () => sandbox });
  const provider: ProviderDeps = {
    signer: gatewaySigner,
    providerAgentId: async () => 2n,
    preparePublish: () => ({ signature: "0xfeed", manifestHash: "0x00", versionKey: "0x01" }),
    stepUsable: async () => true,
    sandbox: async () => sandbox,
  };
  const g = createGateway({
    chainId: CHAIN,
    evmChainId: 9800,
    signer: gatewaySigner,
    publicKeyOf: async (a) => keys.get(a),
    upstreamApiKey: "demo_0123456789abcdef0123456789abcdef",
    ownerAddress: owner.cosmos,
    escrowAddress: "0x00000000000000000000000000000000000000e5",
    providerAddress: "0x00000000000000000000000000000000000000aa",
    generated: generatedCapabilities({ executor, provider }),
  });
  return { ...g, reg, sandbox };
}

const post = (app: ReturnType<typeof gateway>["app"], path: string, body: unknown) =>
  app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const grant = (capabilities: string[]) =>
  signEnvelope(owner, { chainId: CHAIN, to: "gateway", type: "grant", taskId: TASK, body: { agent: agent.cosmos, capabilities, maxCalls: 5, expiresAt: Math.floor(Date.now() / 1000) + 600 } });
const invoke = (capability: string, input: Record<string, unknown>) =>
  signEnvelope(agent, { chainId: CHAIN, to: "gateway", type: "invoke", taskId: TASK, body: { capability, input } });
const input = { items: [{ name: "A", price: 10 }, { name: "B", price: 8 }], seats: 3 };

describe("generated capabilities on the gateway", () => {
  it("serves a granted gen.* capability through /v1/invoke, sandboxed, with a signed receipt at its price", async () => {
    const { app, audit, sandbox } = gateway();
    assert.equal((await post(app, "/v1/grants", grant(["gen.pricing-compare", "gen.pricing-compare@1.0.0"]))).status, 200);
    const res = await post(app, "/v1/invoke", invoke("gen.pricing-compare", input));
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result: { cheapest: string }; receipt: { amountWei: string } };
    assert.equal(body.result.cheapest, "B");
    assert.equal(body.receipt.amountWei, "50000000000000000");
    assert.equal(sandbox.runs, 1);
    assert.ok(audit.recent().some((e) => e.kind === "factory" && /ran in the docker sandbox/.test(e.message)));
    // A pinned reference must be granted as such.
    assert.equal((await post(app, "/v1/invoke", invoke("gen.pricing-compare@1.0.1", input))).status, 403);
    assert.equal((await post(app, "/v1/invoke", invoke("gen.pricing-compare@1.0.0", input))).status, 200);
  });

  it("refuses a revoked version and a tampered bundle at invoke time", async () => {
    const { app, reg, sandbox } = gateway(new Map([[m1.artifactHash, bundleBytes({ ...v1, code: `${v1.code}\n# swapped\n` })], [m2.artifactHash, bundleBytes(v2)]]));
    await post(app, "/v1/grants", grant(["gen.pricing-compare@1.0.0", "gen.pricing-compare@1.0.1"]));
    reg.revoke("gen.pricing-compare", "1.0.1");
    const revoked = await post(app, "/v1/invoke", invoke("gen.pricing-compare@1.0.1", input));
    assert.equal(revoked.status, 403);
    assert.match(((await revoked.json()) as { reason: string }).reason, /revoked/);
    const tampered = await post(app, "/v1/invoke", invoke("gen.pricing-compare@1.0.0", input));
    assert.equal(tampered.status, 403);
    assert.match(((await tampered.json()) as { reason: string }).reason, /artifact hash mismatch/);
    assert.equal(sandbox.runs, 0);
  });

  it("an unknown generated capability is a 404, and a grant can't name a non-gen unknown id", async () => {
    const { app } = gateway();
    await post(app, "/v1/grants", grant(["gen.nothing-here"]));
    assert.equal((await post(app, "/v1/invoke", invoke("gen.nothing-here", {}))).status, 404);
    assert.equal((await post(app, "/v1/grants", grant(["made.up"]))).status, 400);
  });

  it("signs a factory manifest only for the owner, after its own review", async () => {
    const { app } = gateway();
    const ask = (from: MessageSigner, manifest = m1, bundle = bundleBytes(v1)) =>
      post(app, "/v1/factory/sign", signEnvelope(from, { chainId: CHAIN, to: "gateway", type: "factory-sign", taskId: "factory:test", body: { manifest, bundle: toBase64(bundle) } }));
    const ok = await ask(owner);
    assert.equal(ok.status, 200);
    const sig = (await ok.json()) as { manifestSignature: `0x${string}`; publishSignature: string };
    assert.ok(verifyManifest(m1, sig.manifestSignature, gatewaySigner.pqc.publicKey));
    assert.equal(sig.publishSignature, "0xfeed");
    assert.equal((await ask(agent)).status, 403);
    const tampered = await ask(owner, m1, bundleBytes(v2));
    assert.equal(tampered.status, 422);
    assert.match(((await tampered.json()) as { reason: string }).reason, /refused to sign/);
  });
});
