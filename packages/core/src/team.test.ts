import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePqcKeypair } from "@qorechain/sdk";
import { concat, keccak256, parseEther, toHex } from "viem";
import { CHILD_KEY_DOMAIN, childAgentAddress, evmOfQor, newChildSigner, taskGrantTerms } from "./team.ts";
import { versionKey } from "./registry-messages.ts";

describe("agent team identities", () => {
  it("commits a child's ML-DSA-87 key to a domain-separated address", () => {
    const { publicKey } = generatePqcKeypair();
    const a = childAgentAddress(publicKey);
    assert.equal(a.toLowerCase(), `0x${keccak256(concat([toHex(CHILD_KEY_DOMAIN), toHex(publicKey)])).slice(-40)}`);
    assert.notEqual(a.toLowerCase(), `0x${keccak256(toHex(publicKey)).slice(-40)}`, "not the plain hash of the key");
    assert.equal(childAgentAddress(publicKey), a, "deterministic");
    assert.notEqual(childAgentAddress(generatePqcKeypair().publicKey), a);
    assert.throws(() => childAgentAddress(new Uint8Array(32)), /2592 bytes/);
  });

  it("gives every child a fresh key whose qor1 and 0x addresses are the committed address", () => {
    const c = newChildSigner();
    assert.equal(c.evm, childAgentAddress(c.pqc.publicKey));
    assert.equal(evmOfQor(c.cosmos), c.evm);
    assert.notEqual(newChildSigner().evm, c.evm);
    assert.equal(evmOfQor("not-an-address"), undefined);
  });

  it("builds a root grant with the capabilities as sorted version keys", () => {
    const t = taskGrantTerms({
      taskId: `0x${"1".repeat(64)}`,
      agent: "0x0000000000000000000000000000000000000abc",
      capabilities: [
        { id: "research.competitors", version: "1.0.0" },
        { id: "docs.outline", version: "1.0.0" },
        { id: "data.analyze", version: "1.0.0" },
      ],
      budgetWei: parseEther("3"),
      perCallWei: parseEther("1"),
      maxCalls: 10,
      expiresAt: 1_900_000_000,
    });
    const keys = ["research.competitors", "docs.outline", "data.analyze"].map((id) => versionKey(id, "1.0.0"));
    assert.deepEqual([...t.capabilities].sort(), [...keys].map((k) => k.toLowerCase()).sort());
    for (let i = 1; i < t.capabilities.length; i++) assert.ok(BigInt(t.capabilities[i]!) > BigInt(t.capabilities[i - 1]!));
    assert.equal(t.expiresAt, 1_900_000_000n);
    assert.ok(t.nonce > 0n);
  });
});
