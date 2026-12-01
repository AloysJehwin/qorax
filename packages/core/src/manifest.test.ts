import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePqcKeypair, pqcSign } from "@qorechain/sdk";
import { bytesToHex } from "viem";
import {
  buildManifest,
  canonicalBytes,
  canonicalJson,
  manifestHash,
  manifestProblems,
  manifestSignBytes,
  qorAmountToWei,
  sha256Hex,
  signManifest,
  uqorToQorAmount,
  verifyManifest,
  x402TermsHash,
  type CapabilityManifest,
} from "./manifest.ts";

const provider = { pqc: generatePqcKeypair() };
const other = { pqc: generatePqcKeypair() };
const H = (s: string) => sha256Hex(s);

const manifest = (): CapabilityManifest =>
  buildManifest({
    capabilityId: "research.competitors",
    version: "1.0.0",
    providerId: "qor1p0n8xqcwlg6xu0nhdyl8a7h3qdkdc0mgkqv6ad",
    artifactHash: H("gateway research code"),
    inputSchemaHash: H("input schema"),
    requiredPermissions: ["web.search"],
    allowedDestinations: ["api.tavily.com"],
    priceQor: "0.5",
    runtimeProfile: "qorax-gateway/credential-isolated",
    payTo: "0x1111111111111111111111111111111111111111",
  });

describe("capability manifests", () => {
  it("derives the x402 terms from the price", () => {
    const m = manifest();
    assert.deepEqual(m.x402, {
      scheme: "qorechain-exact",
      network: "qorechain-diana",
      resource: "/x402/research.competitors",
      payTo: "0x1111111111111111111111111111111111111111",
      maxAmountRequired: "500000000000000000",
      asset: "native",
    });
    assert.deepEqual(m.pricing, { asset: "QOR", unit: "call", amount: "0.5" });
    assert.equal(m.signatureAlgorithm, "ML-DSA-87");
    assert.deepEqual(manifestProblems(m), []);
  });

  it("hashes canonical bytes, whatever the key order", () => {
    const m = manifest();
    const shuffled = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(m).reverse()))) as CapabilityManifest;
    assert.equal(manifestHash(shuffled), manifestHash(m));
    assert.equal(manifestHash(m), sha256Hex(canonicalJson(m)));
    assert.equal(new TextDecoder().decode(canonicalBytes(m)), canonicalJson(m));
    assert.match(manifestHash(m), /^0x[0-9a-f]{64}$/);
    assert.equal(x402TermsHash(m.x402), sha256Hex(canonicalJson(m.x402)));
    assert.notEqual(manifestHash({ ...m, version: "1.0.1" }), manifestHash(m));
  });

  it("signs under the qorax:manifest:v1 domain and verifies with the provider's key only", () => {
    const m = manifest();
    const sig = signManifest(provider, m);
    assert.equal(sig.length, 2 + 4627 * 2);
    assert.ok(new TextDecoder().decode(manifestSignBytes(m)).startsWith("qorax:manifest:v1\n{"));
    assert.equal(verifyManifest(m, sig, provider.pqc.publicKey), true);
    assert.equal(verifyManifest(m, sig, bytesToHex(provider.pqc.publicKey)), true);
    assert.equal(verifyManifest(m, sig, other.pqc.publicKey), false);
  });

  it("rejects a tampered manifest (payTo, price, artifact)", () => {
    const m = manifest();
    const sig = signManifest(provider, m);
    const payTo = { ...m, x402: { ...m.x402, payTo: "0x2222222222222222222222222222222222222222" as const } };
    const price = { ...m, pricing: { ...m.pricing, amount: "0.0001" } };
    const artifact = { ...m, artifactHash: H("a malicious update") };
    for (const t of [payTo, price, artifact]) assert.equal(verifyManifest(t, sig, provider.pqc.publicKey), false);
  });

  it("rejects a signature over the bare JSON (no domain) and garbage signatures", () => {
    const m = manifest();
    const bare = bytesToHex(pqcSign(provider.pqc.secretKey, canonicalBytes(m)));
    assert.equal(verifyManifest(m, bare, provider.pqc.publicKey), false);
    assert.equal(verifyManifest(m, "0x1234", provider.pqc.publicKey), false);
  });

  it("flags inconsistent x402 terms", () => {
    const m = manifest();
    assert.match(manifestProblems({ ...m, x402: { ...m.x402, maxAmountRequired: "1" } }).join(), /must equal the price/);
    assert.match(manifestProblems({ ...m, x402: { ...m.x402, resource: "/x402/other" } }).join(), /x402.resource/);
    assert.match(manifestProblems({ ...m, pricing: { ...m.pricing, amount: "0.0000001" } }).join(), /at most 6 decimals/);
    assert.match(manifestProblems({ ...m, providerId: "gateway" }).join(), /qor1 address/);
  });

  it("converts QOR amounts", () => {
    assert.equal(qorAmountToWei("0.25"), 250_000_000_000_000_000n);
    assert.equal(uqorToQorAmount(100_000n), "0.1");
    assert.equal(uqorToQorAmount("3000000"), "3");
  });
});
