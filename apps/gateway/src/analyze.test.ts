import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePqcKeypair } from "@qorechain/sdk";
import { signEnvelope, type MessageSigner } from "@qorax/core";
import { DATA_ANALYZE_MANIFEST, DataAnalyzeError, SandboxInputError, SandboxUnavailableError, type DataAnalyzeCapability } from "@qorax/sandbox";
import { createGateway } from "./app.ts";
import { capabilityById } from "./capabilities.ts";

const CHAIN = "qorechain-diana";
const mk = (cosmos: string): MessageSigner => ({ cosmos, pqc: generatePqcKeypair() });
const owner = mk("qor1owner");
const agent = mk("qor1agent");
const gw = mk("qor1gateway");
const keys = new Map([owner, agent, gw].map((a) => [a.cosmos, a.pqc.publicKey]));
const TASK = "0x" + "44".repeat(32);

function gateway(dataAnalyze?: DataAnalyzeCapability) {
  return createGateway({
    chainId: CHAIN,
    evmChainId: 9800,
    signer: gw,
    publicKeyOf: async (a) => keys.get(a),
    upstreamApiKey: "demo_0123456789abcdef0123456789abcdef",
    ownerAddress: owner.cosmos,
    escrowAddress: "0x00000000000000000000000000000000000000e5",
    providerAddress: "0x00000000000000000000000000000000000000aa",
    dataAnalyze,
  });
}
const post = (app: ReturnType<typeof gateway>["app"], path: string, body: unknown) =>
  app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const grant = () =>
  signEnvelope(owner, {
    chainId: CHAIN,
    to: "gateway",
    type: "grant",
    taskId: TASK,
    body: { agent: agent.cosmos, capabilities: ["data.analyze"], maxCalls: 5, expiresAt: Math.floor(Date.now() / 1000) + 600 },
  });
const invoke = (input: Record<string, unknown>) =>
  signEnvelope(agent, { chainId: CHAIN, to: "gateway", type: "invoke", taskId: TASK, body: { capability: "data.analyze", input } });

const fake = (behaviour: (input: unknown) => unknown): DataAnalyzeCapability => ({
  manifest: DATA_ANALYZE_MANIFEST,
  invoke: async (input) => behaviour(input) as never,
});

describe("gateway: data.analyze", () => {
  it("lists the same manifest fields as @qorax/sandbox, with no egress", () => {
    const c = capabilityById("data.analyze")!;
    for (const k of ["id", "version", "title", "description", "priceUqor"] as const) assert.equal(c[k], DATA_ANALYZE_MANIFEST[k]);
    assert.deepEqual(c.allowedDestinations, []);
    assert.equal(c.x402, false);
  });

  it("runs a granted call in the sandbox capability and signs a receipt over the result", async () => {
    const seen: unknown[] = [];
    const { app, audit } = gateway(
      fake((input) => {
        seen.push(input);
        return { capability: "data.analyze", rowCount: 2, charts: [{ name: "c", mediaType: "image/png", bytes: 8, base64: "iVBORw0KGgo=" }] };
      }),
    );
    assert.equal((await post(app, "/v1/grants", grant())).status, 200);
    const res = await post(app, "/v1/invoke", invoke({ file: { name: "s.csv", text: "a\n1\n" }, spec: { metrics: [{ column: "a", op: "sum" }] } }));
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result: { rowCount: number; charts: { base64: string }[] }; receipt: { amountWei: string } };
    assert.equal(body.result.rowCount, 2);
    assert.equal(body.result.charts[0]!.base64, "iVBORw0KGgo=", "the PNG survives sanitizing");
    assert.equal(body.receipt.amountWei, "250000000000000000");
    assert.equal(seen.length, 1);
    assert.ok(audit.recent().some((e) => e.kind === "receipt" && /data\.analyze/.test(e.message)));
  });

  it("answers 503 without a sandbox, and maps refusals to 400/422/503 without consuming a call", async () => {
    const none = gateway();
    await post(none.app, "/v1/grants", grant());
    const r = await post(none.app, "/v1/invoke", invoke({ file: { name: "s.csv", text: "a\n" } }));
    assert.equal(r.status, 503);
    assert.match(((await r.json()) as { reason: string }).reason, /no isolated sandbox/);

    const errors = [new SandboxInputError("code too large"), new DataAnalyzeError("column \"x\" not found"), new SandboxUnavailableError("docker is not running")];
    let i = 0;
    const { app } = gateway(
      fake(() => {
        throw errors[i++];
      }),
    );
    await post(app, "/v1/grants", grant());
    const statuses = [];
    for (let k = 0; k < 3; k++) statuses.push((await post(app, "/v1/invoke", invoke({ file: { name: "s.csv", text: "a\n" } }))).status);
    assert.deepEqual(statuses, [400, 422, 503]);
  });
});
