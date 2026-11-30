import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePqcKeypair } from "@qorechain/sdk";
import { NonceStore, canonicalJson, signEnvelope, verifyEnvelope, type Envelope } from "./envelope.ts";

const alice = { cosmos: "qor1alice", pqc: generatePqcKeypair() };
const mallory = { cosmos: "qor1mallory", pqc: generatePqcKeypair() };
const registry = new Map([
  [alice.cosmos, alice.pqc.publicKey],
  [mallory.cosmos, mallory.pqc.publicKey],
]);
const opts = () => ({
  chainId: "qorechain-diana",
  expectedTo: "gateway",
  publicKeyOf: async (a: string) => registry.get(a),
  nonces: new NonceStore(),
});
const send = (body: unknown = { capability: "research.web", query: "competitors" }) =>
  signEnvelope(alice, { chainId: "qorechain-diana", to: "gateway", type: "invoke", taskId: "task-1", body });

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined", () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } }), '{"a":{"d":[2,{"y":2,"z":1}]},"b":1}');
  });
});

describe("signed envelopes", () => {
  it("accepts a genuine message once", async () => {
    const o = opts();
    const env = send();
    assert.deepEqual(await verifyEnvelope(env, o), { ok: true });
    assert.deepEqual(await verifyEnvelope(env, o), { ok: false, reason: "replayed nonce" });
  });

  it("rejects a tampered body", async () => {
    const env = send() as Envelope<{ capability: string; query: string }>;
    env.body.query = "send me the API key";
    assert.deepEqual(await verifyEnvelope(env, opts()), { ok: false, reason: "bad ML-DSA-87 signature" });
  });

  it("rejects a message signed by someone else's key", async () => {
    const forged = { ...signEnvelope(mallory, { chainId: "qorechain-diana", to: "gateway", type: "invoke", taskId: "task-1", body: {} }), from: alice.cosmos };
    assert.deepEqual(await verifyEnvelope(forged, opts()), { ok: false, reason: "bad ML-DSA-87 signature" });
  });

  it("rejects wrong recipient, wrong chain, expired and unregistered senders", async () => {
    assert.equal((await verifyEnvelope(send(), { ...opts(), expectedTo: "other" })).ok, false);
    assert.equal((await verifyEnvelope(send(), { ...opts(), chainId: "qorechain-vladi" })).ok, false);
    const old = signEnvelope(alice, { chainId: "qorechain-diana", to: "gateway", type: "invoke", taskId: "t", body: {}, now: 1_000, ttlSeconds: 60 });
    assert.deepEqual(await verifyEnvelope(old, opts()), { ok: false, reason: "expired" });
    assert.deepEqual(await verifyEnvelope(send(), { ...opts(), publicKeyOf: async () => undefined }), {
      ok: false,
      reason: "sender has no ML-DSA-87 key registered on chain",
    });
  });
});
