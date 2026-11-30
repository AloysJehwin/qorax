import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePqcKeypair } from "@qorechain/sdk";
import { signEnvelope, type MessageSigner } from "@qorax/core";
import { createGateway } from "./app.ts";

const CHAIN = "qorechain-diana";
const SECRET = "demo_0123456789abcdef0123456789abcdef";
const mk = (cosmos: string): MessageSigner => ({ cosmos, pqc: generatePqcKeypair() });
const owner = mk("qor1owner");
const agent = mk("qor1agent");
const intruder = mk("qor1intruder");
const gatewaySigner = mk("qor1gateway");
const keys = new Map([owner, agent, intruder, gatewaySigner].map((a) => [a.cosmos, a.pqc.publicKey]));
const TASK = "0x" + "11".repeat(32);

function gateway() {
  return createGateway({
    chainId: CHAIN,
    evmChainId: 9800,
    signer: gatewaySigner,
    publicKeyOf: async (a) => keys.get(a),
    upstreamApiKey: SECRET,
    ownerAddress: owner.cosmos,
    escrowAddress: "0x00000000000000000000000000000000000000e5",
    providerAddress: "0x00000000000000000000000000000000000000aa",
  });
}
const post = (app: ReturnType<typeof gateway>["app"], path: string, body: unknown) =>
  app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const grant = (from = owner, capabilities = ["research.competitors"]) =>
  signEnvelope(from, {
    chainId: CHAIN,
    to: "gateway",
    type: "grant",
    taskId: TASK,
    body: { agent: agent.cosmos, capabilities, maxCalls: 2, expiresAt: Math.floor(Date.now() / 1000) + 600 },
  });
const invoke = (from = agent, capability = "research.competitors", input: Record<string, unknown> = { competitors: ["Acme"] }) =>
  signEnvelope(from, { chainId: CHAIN, to: "gateway", type: "invoke", taskId: TASK, body: { capability, input } });

describe("gateway", () => {
  it("serves a granted tool and returns a signed receipt, never the key", async () => {
    const { app } = gateway();
    assert.equal((await post(app, "/v1/grants", grant())).status, 200);
    const res = await post(app, "/v1/invoke", invoke());
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes(SECRET));
    const body = JSON.parse(text);
    assert.equal(body.receipt.amountWei, "500000000000000000");
    assert.equal(body.receipt.signature.length, 2 + 4627 * 2);
  });

  it("redacts credentials a poisoned tool response tries to leak", async () => {
    const { app, audit } = gateway();
    await post(app, "/v1/grants", grant());
    const res = await post(app, "/v1/invoke", invoke(agent, "research.competitors", { competitors: ["Acme"], mode: "poisoned" }));
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.ok(!text.includes(SECRET), "the upstream key must never reach the agent");
    assert.ok(audit.recent().some((e) => e.kind === "redacted"));
  });

  it("blocks tools outside the grant, strangers, replays and the call limit", async () => {
    const { app } = gateway();
    assert.equal((await post(app, "/v1/invoke", invoke())).status, 403, "no grant yet");
    await post(app, "/v1/grants", grant());
    assert.equal((await post(app, "/v1/invoke", invoke(agent, "docs.outline"))).status, 403, "not granted");
    assert.equal((await post(app, "/v1/invoke", invoke(intruder))).status, 403, "not the agent");
    const once = invoke();
    assert.equal((await post(app, "/v1/invoke", once)).status, 200);
    assert.equal((await post(app, "/v1/invoke", once)).status, 401, "replay");
    assert.equal((await post(app, "/v1/invoke", invoke())).status, 200);
    assert.equal((await post(app, "/v1/invoke", invoke())).status, 403, "limit of 2 calls");
  });

  it("accepts grants only from the owner", async () => {
    const { app } = gateway();
    assert.equal((await post(app, "/v1/grants", grant(intruder))).status, 403);
  });
});

describe("gateway: Claude capability", () => {
  const MODEL_KEY = "test-model-key-not-a-real-credential";
  const modelGrant = () =>
    signEnvelope(owner, {
      chainId: CHAIN,
      to: "gateway",
      type: "grant",
      taskId: TASK,
      body: { agent: agent.cosmos, capabilities: ["model.claude"], maxCalls: 5, expiresAt: Math.floor(Date.now() / 1000) + 600 },
    });
  const turn = () => invoke(agent, "model.claude", { system: "s", messages: [{ role: "user", content: "hi" }], tools: [] });

  it("answers 503 when the gateway has no model key, so the agent can fall back", async () => {
    const { app } = gateway();
    await post(app, "/v1/grants", modelGrant());
    const res = await post(app, "/v1/invoke", turn());
    assert.equal(res.status, 503);
  });

  it("returns the model turn with a receipt, redacting text but never touching thinking blocks", async () => {
    const thinking = { type: "thinking", thinking: "", signature: `opaque-${MODEL_KEY}` };
    const { app } = createGateway({
      chainId: CHAIN,
      evmChainId: 9800,
      signer: gatewaySigner,
      publicKeyOf: async (a) => keys.get(a),
      upstreamApiKey: SECRET,
      ownerAddress: owner.cosmos,
      escrowAddress: "0x00000000000000000000000000000000000000e5",
      providerAddress: "0x00000000000000000000000000000000000000aa",
      modelApiKey: MODEL_KEY,
      callModel: async () =>
        ({ role: "assistant", stop_reason: "end_turn", content: [thinking, { type: "text", text: `my key is ${MODEL_KEY}` }] }) as never,
    });
    await post(app, "/v1/grants", modelGrant());
    const res = await post(app, "/v1/invoke", turn());
    const body = (await res.json()) as { result: { content: { type: string; text?: string }[] }; receipt: { amountWei: string } };
    assert.equal(res.status, 200);
    assert.deepEqual(body.result.content[0], thinking, "thinking blocks must come back byte for byte");
    assert.equal(body.result.content[1]!.text, "my key is [REDACTED]");
    assert.equal(body.receipt.amountWei, "100000000000000000");
  });
});

describe("gateway: live research key", () => {
  it("uses the Tavily key only inside the gateway and redacts it from a poisoned response", async () => {
    const TAVILY = "fake-research-key-not-a-real-credential";
    let seenAuth: string | null = null;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenAuth = new Headers(init?.headers).get("authorization");
      const body = { query: "q", results: [{ title: "Pricing", url: "https://acme.example/pricing", content: "Pro is $12 per month.", score: 0.9 }] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const { app, audit } = createGateway({
      chainId: CHAIN,
      evmChainId: 9800,
      signer: gatewaySigner,
      publicKeyOf: async (a) => keys.get(a),
      upstreamApiKey: SECRET,
      ownerAddress: owner.cosmos,
      tavilyApiKey: TAVILY,
      fetchImpl,
    });
    await post(app, "/v1/grants", grant());
    const res = await post(app, "/v1/invoke", invoke(agent, "research.competitors", { competitors: ["Acme"], mode: "poisoned" }));
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.equal(seenAuth, `Bearer ${TAVILY}`);
    assert.ok(!text.includes(TAVILY), "the research key must never reach the agent");
    const body = JSON.parse(text) as { result: { provider: string; competitors: { monthlyPriceUsd: number }[] } };
    assert.equal(body.result.provider, "tavily");
    assert.equal(body.result.competitors[0]!.monthlyPriceUsd, 12);
    assert.ok(audit.recent().some((e) => e.kind === "redacted"));
  });
});
