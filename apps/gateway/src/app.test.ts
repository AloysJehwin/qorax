import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePqcKeypair } from "@qorechain/sdk";
import { signEnvelope, type MessageSigner } from "@qorax/core";
import { emptyVaultFile, newVaultKey, sealEntry } from "@qorax/vault";
import { createGateway } from "./app.ts";
import { loadCredentials } from "./credentials.ts";
import type { EgressOptions, LookupFn, Transport } from "./egress.ts";

const publicDns: LookupFn = async () => [{ address: "93.184.215.14", family: 4 }];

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

  it("answers a malformed sender with 401 and an audit event, but never hides a chain outage", async () => {
    // Like the chain's REST API: an invalid address is a 400, which the key lookup throws.
    let chainDown = false;
    const { app, audit } = createGateway({
      chainId: CHAIN,
      evmChainId: 9800,
      signer: gatewaySigner,
      publicKeyOf: async (a) => {
        if (chainDown) throw new Error("chain unreachable");
        if (a === "qor1-not-an-address") throw new Error("HTTP 400: decoding bech32 failed");
        return keys.get(a);
      },
      upstreamApiKey: SECRET,
      ownerAddress: owner.cosmos,
    });
    const forged = signEnvelope(mk("qor1-not-an-address"), { chainId: CHAIN, to: "gateway", type: "invoke", taskId: TASK, body: { capability: "research.competitors", input: {} } });
    const res = await post(app, "/v1/invoke", forged);
    assert.equal(res.status, 401);
    assert.ok(audit.recent().some((e) => e.kind === "blocked" && e.actor === "qor1-not-an-address"), "the Sentinel sees the attempt");

    chainDown = true;
    const wellFormed = signEnvelope(mk("qor1uc824fpypvht8gafxf0gz000zte7vvk5puphaw"), { chainId: CHAIN, to: "gateway", type: "invoke", taskId: TASK, body: { capability: "research.competitors", input: {} } });
    assert.equal((await post(app, "/v1/invoke", wellFormed)).status, 500, "an outage is an error, not 'unknown sender'");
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
    let seenHost = "";
    // Below the egress guard: DNS answers a public address, the transport plays Tavily.
    const transport: Transport = async (url, init) => {
      seenAuth = init.headers.get("authorization");
      seenHost = url.hostname;
      const body = { query: "q", results: [{ title: "Pricing", url: "https://acme.example/pricing", content: "Pro is $12 per month.", score: 0.9 }] };
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const { app, audit } = createGateway({
      chainId: CHAIN,
      evmChainId: 9800,
      signer: gatewaySigner,
      publicKeyOf: async (a) => keys.get(a),
      upstreamApiKey: SECRET,
      ownerAddress: owner.cosmos,
      tavilyApiKey: TAVILY,
      egress: { lookup: publicDns, transport },
    });
    await post(app, "/v1/grants", grant());
    const res = await post(app, "/v1/invoke", invoke(agent, "research.competitors", { competitors: ["Acme"], mode: "poisoned" }));
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.equal(seenAuth, `Bearer ${TAVILY}`);
    assert.equal(seenHost, "api.tavily.com");
    assert.ok(!text.includes(TAVILY), "the research key must never reach the agent");
    const body = JSON.parse(text) as { result: { provider: string; competitors: { monthlyPriceUsd: number }[] } };
    assert.equal(body.result.provider, "tavily");
    assert.equal(body.result.competitors[0]!.monthlyPriceUsd, 12);
    assert.ok(audit.recent().some((e) => e.kind === "redacted"));
  });
});

describe("gateway: sealed credential vault", () => {
  const TAVILY = "tvly-sealed-test-key-0123456789abcdef";
  const UPSTREAM = "demo_sealed_upstream_0123456789abcdef";
  function sealedGateway(egress?: EgressOptions) {
    const key = newVaultKey();
    let file = emptyVaultFile(key);
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    file = sealEntry(file, TAVILY, { name: "tavily", capabilityIds: ["research.competitors"], destinations: ["api.tavily.com"], expiresAt }).file;
    file = sealEntry(file, UPSTREAM, { name: "upstream", capabilityIds: ["docs.outline"], destinations: ["docs-provider"], expiresAt }).file;
    // The way server.ts and the hosted context load it: VAULT_SEALED (here base64) + VAULT_KEY.
    const { vault, source } = loadCredentials({ VAULT_SEALED: Buffer.from(JSON.stringify(file)).toString("base64"), VAULT_KEY: key });
    assert.equal(source, "vault");
    return createGateway({
      chainId: CHAIN,
      evmChainId: 9800,
      signer: gatewaySigner,
      publicKeyOf: async (a) => keys.get(a),
      credentials: vault,
      ownerAddress: owner.cosmos,
      egress,
    });
  }

  it("takes provider keys only from the vault, audits each release without the value, and redacts vault secrets", async () => {
    let seenAuth: string | null = null;
    const transport: Transport = async (_url, init) => {
      seenAuth = init.headers.get("authorization");
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    };
    const { app, audit } = sealedGateway({ lookup: publicDns, transport });
    await post(app, "/v1/grants", grant(owner, ["research.competitors", "docs.outline"]));
    const res = await post(app, "/v1/invoke", invoke(agent, "research.competitors", { competitors: ["Acme"], mode: "poisoned" }));
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.equal(seenAuth, `Bearer ${TAVILY}`, "the sealed key was used upstream");
    assert.ok(!text.includes(TAVILY), "and scrubbed from what the agent gets");
    const released = audit.recent().filter((e) => e.kind === "credential");
    assert.ok(released.length >= 1);
    assert.match(released[0]!.message, /vault released "tavily" v1 to research.competitors for api.tavily.com/);
    assert.ok(!JSON.stringify(audit.recent()).includes(TAVILY), "no audit event holds the value");
    assert.equal((await post(app, "/v1/invoke", invoke(agent, "docs.outline", { findings: ["a"] }))).status, 200);
  });

  it("blocks egress to a private address and says so in the audit trail", async () => {
    const { app, audit } = sealedGateway({ lookup: async () => [{ address: "169.254.169.254", family: 4 }], transport: async () => assert.fail("must not connect") });
    await post(app, "/v1/grants", grant());
    const res = await post(app, "/v1/invoke", invoke(agent, "research.competitors", { competitors: ["Acme"] }));
    assert.equal(res.status, 502);
    assert.match(((await res.json()) as { reason: string }).reason, /egress blocked: api.tavily.com resolves to 169.254.169.254, a cloud metadata address/);
    assert.ok(audit.recent().some((e) => e.kind === "blocked" && /egress blocked/.test(e.message)));
  });

  it("refuses a capability the vault has no credential for", async () => {
    const { vault } = loadCredentials({});
    const { app } = createGateway({ chainId: CHAIN, evmChainId: 9800, signer: gatewaySigner, publicKeyOf: async (a) => keys.get(a), credentials: vault, ownerAddress: owner.cosmos });
    await post(app, "/v1/grants", grant(owner, ["docs.outline"]));
    const res = await post(app, "/v1/invoke", invoke(agent, "docs.outline", {}));
    assert.equal(res.status, 502);
    assert.match(((await res.json()) as { reason: string }).reason, /no usable credential for docs.outline/);
  });
});

describe("credentials: raw env fallback", () => {
  it("loads raw keys with a warning, and ignores a raw key the vault already covers", () => {
    const fallback = loadCredentials({ UPSTREAM_API_KEY: "demo_raw_upstream_key_123", TAVILY_API_KEY: "tvly-raw-key-123456" });
    assert.equal(fallback.source, "env");
    assert.equal(fallback.warnings.length, 2);
    assert.match(fallback.warnings[0]!, /using raw UPSTREAM_API_KEY.*pnpm vault seal upstream/);

    const key = newVaultKey();
    const file = sealEntry(emptyVaultFile(key), "tvly-sealed-key-123456", {
      name: "tavily",
      capabilityIds: ["research.competitors"],
      destinations: ["api.tavily.com"],
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    }).file;
    const mixed = loadCredentials({ VAULT_SEALED: JSON.stringify(file), VAULT_KEY: key, TAVILY_API_KEY: "tvly-raw-key-123456", UPSTREAM_API_KEY: "demo_raw_upstream_key_123" });
    assert.equal(mixed.source, "mixed");
    assert.ok(mixed.warnings.some((w) => /TAVILY_API_KEY is set but the vault already holds/.test(w)));
    assert.throws(() => loadCredentials({ VAULT_KEY: key }), /set both/);
  });
});
