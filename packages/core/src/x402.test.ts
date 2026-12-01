import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePqcKeypair } from "@qorechain/sdk";
import { NonceStore, verifyEnvelope } from "./envelope.ts";
import { qoreNetwork } from "./network.ts";
import {
  X402Error,
  bodyHash,
  decodeX402Header,
  encodeX402Header,
  pickRequirement,
  signX402Payment,
  x402Fetch,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
} from "./x402.ts";

const net = qoreNetwork({ QORE_NETWORK: "testnet" } as NodeJS.ProcessEnv);
const signer = { cosmos: "qor1payer", pqc: generatePqcKeypair() };
const TX = `0x${"12".repeat(32)}` as const;
const req: PaymentRequirements = {
  scheme: "qorechain-exact",
  network: "qorechain-diana",
  maxAmountRequired: "500000000000000000",
  resource: "/x402/research.competitors",
  description: "d",
  mimeType: "application/json",
  payTo: "0x00000000000000000000000000000000000000aa",
  maxTimeoutSeconds: 300,
  asset: "native",
  extra: {
    evmChainId: 9800,
    minConfirmations: 1,
    maxPaymentAgeSeconds: 900,
    envelopeType: "x402-payment",
    envelopeTo: "gateway",
    capability: { id: "research.competitors", version: "1.0.0" },
    priceUqor: "500000",
  },
};

describe("x402 wire format", () => {
  it("round-trips headers and hashes the exact body", () => {
    assert.deepEqual(decodeX402Header(encodeX402Header({ a: 1, b: "é" })), { a: 1, b: "é" });
    assert.equal(bodyHash("abc"), "0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert.throws(() => decodeX402Header("%%%"), /base64 JSON/);
  });

  it("signs an ML-DSA-87 envelope that binds resource, tx, amount, recipient and body", async () => {
    const { header } = signX402Payment(signer, "qorechain-diana", req, { txHash: TX, amountWei: 5n * 10n ** 17n }, '{"x":1}');
    const p = decodeX402Header<PaymentPayload>(header);
    assert.equal(p.x402Version, 1);
    assert.equal(p.scheme, "qorechain-exact");
    assert.equal(p.payload.txHash, TX);
    const env = p.payload.envelope;
    assert.deepEqual(env.body, { resource: req.resource, txHash: TX, amount: "500000000000000000", payTo: req.payTo, bodyHash: bodyHash('{"x":1}') });
    const v = await verifyEnvelope(env, { chainId: "qorechain-diana", expectedTo: "gateway", expectedType: "x402-payment", publicKeyOf: async () => signer.pqc.publicKey, nonces: new NonceStore() });
    assert.deepEqual(v, { ok: true });
  });

  it("picks only a qorechain-exact requirement on its own network", () => {
    const required: PaymentRequired = { x402Version: 1, accepts: [{ ...req, scheme: "exact" as never }, { ...req, network: "base-sepolia" }, req] };
    assert.equal(pickRequirement(required, net), req);
    assert.equal(pickRequirement({ x402Version: 1, accepts: [{ ...req, network: "qorechain-vladi" }] }, net), undefined);
  });
});

describe("x402Fetch", () => {
  const account = { ...signer, evm: "0x0000000000000000000000000000000000000001", privateKey: `0x${"01".repeat(32)}` } as never;

  it("passes non-402 answers through untouched", async () => {
    const res = await x402Fetch("http://x/", {}, { net, account, maxAmountWei: 1n, fetchImpl: (async () => new Response("free", { status: 200 })) as typeof fetch, pay: async () => assert.fail() });
    assert.equal(await res.text(), "free");
  });

  it("refuses a price above the payer's limit and a non-string body, before paying", async () => {
    const fetchImpl = (async () => Response.json({ x402Version: 1, accepts: [req] }, { status: 402 })) as typeof fetch;
    await assert.rejects(x402Fetch("http://x/", { body: "{}" }, { net, account, maxAmountWei: 10n ** 17n, fetchImpl, pay: async () => assert.fail() }), X402Error);
    await assert.rejects(x402Fetch("http://x/", { body: new Uint8Array(1) }, { net, account, maxAmountWei: 10n ** 18n, fetchImpl, pay: async () => assert.fail() }), /string body/);
  });
});
