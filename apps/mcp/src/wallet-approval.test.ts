/**
 * Browser approvals: the owner's own wallet (QoreX signArbitrary, QoreSign message-signing-v1)
 * signs the authorization; the backend's key signs nothing. The wallet is simulated with
 * @qorechain/qoresign's signMessage, the same scheme QoreX implements.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addressFromPublicKey, deriveCanonicalPqKey, deriveClassicalKey, signMessage } from "@qorechain/qoresign";
import { authorizationSignText, decodeReference, encodeReference, walletSignedAuthorization, type UnsignedAuthorization } from "./authorization.ts";
import { fakeRunner, net, proposeInput, registered, testConnect } from "./testkit.ts";

function wallet(index: number) {
  const mnemonic = "test test test test test test test test test test test junk";
  const classicalKey = deriveClassicalKey({ mnemonic, type: "eth_secp256k1", index });
  const addr = addressFromPublicKey(classicalKey.publicKey, "eth_secp256k1");
  const pqc = deriveCanonicalPqKey({ mnemonic, address: addr.bech32 });
  return {
    cosmos: addr.bech32,
    evm: addr.hex,
    pqc,
    sign: (text: string) => signMessage({ chainId: net.chainId, signer: addr.bech32, data: text, classicalKey, pqKey: pqc }),
  };
}

const ownerWallet = wallet(0);
const mallory = wallet(1);
registered.set(ownerWallet.cosmos, ownerWallet.pqc.publicKey);
registered.set(mallory.cosmos, mallory.pqc.publicKey);

describe("approval signed in the owner's wallet (QoreSign)", () => {
  it("issues a reference only for a valid wallet signature, and run_task accepts it", async () => {
    const t = testConnect({ owner: ownerWallet });
    const p = await t.connect.propose(proposeInput);
    const req = await t.connect.approvalRequest(p.token);
    assert.equal(req.signer, ownerWallet.cosmos);
    assert.equal(req.authorization.scheme, "qoresign-msg-v1");
    assert.ok(req.text.startsWith("qorax:mcp-auth:v1\n{"));
    assert.ok(req.text.includes(p.hash));

    const approved = await t.connect.approveSigned(p.token, req.authorization, ownerWallet.sign(req.text));
    const ref = decodeReference(approved.reference);
    assert.ok(ref.ok && ref.auth.scheme === "qoresign-msg-v1");
    const r = await t.connect.run(p.proposal.taskId, approved.reference);
    assert.equal(r.status, "done");
  });

  it("refuses another wallet, a changed field, a classical-only signature and a reference for another proposal", async () => {
    const t = testConnect({ owner: ownerWallet });
    const p = await t.connect.propose(proposeInput);
    const req = await t.connect.approvalRequest(p.token);

    // Mallory signs the owner's text with her own keys, submitted as the owner: her classical key does not control the owner's address.
    await assert.rejects(t.connect.approveSigned(p.token, req.authorization, mallory.sign(req.text)), /does not verify/);
    // Mallory signs as herself.
    const asMallory: UnsignedAuthorization = { ...req.authorization, from: mallory.cosmos };
    await assert.rejects(t.connect.approveSigned(p.token, asMallory, mallory.sign(authorizationSignText(asMallory))), /only the task owner/);
    // A field changed after signing (another nonce).
    const sig = ownerWallet.sign(req.text);
    await assert.rejects(t.connect.approveSigned(p.token, { ...req.authorization, nonce: "00".repeat(16) }, sig), /does not verify/);
    // Classical half only.
    const { pq: _pq, ...classicalOnly } = sig;
    await assert.rejects(t.connect.approveSigned(p.token, req.authorization, { ...classicalOnly, signatureType: "secp256k1" }), /ML-DSA-87/);
    // Spliced onto another proposal at run time.
    const other = await t.connect.propose({ ...proposeInput, goal: "Research the pricing of ClickUp and prepare a deck" });
    const forged = encodeReference(other.token, walletSignedAuthorization(req.authorization, sig));
    await assert.rejects(t.connect.run(other.proposal.taskId, forged), /for another proposal/);
    assert.equal((t.runner as ReturnType<typeof fakeRunner>).runs.length, 0);
  });

  it("run_task re-verifies the wallet signature: an edited signature is refused before any money moves", async () => {
    const t = testConnect({ owner: ownerWallet });
    const p = await t.connect.propose(proposeInput);
    const req = await t.connect.approvalRequest(p.token);
    const sig = ownerWallet.sign(req.text);
    const tampered = { ...sig, pq: { ...sig.pq!, signature: Buffer.from(Buffer.from(sig.pq!.signature, "base64").map((b, i) => (i === 7 ? b ^ 1 : b))).toString("base64") } };
    const ref = encodeReference(p.token, walletSignedAuthorization(req.authorization, tampered));
    await assert.rejects(t.connect.run(p.proposal.taskId, ref), /wallet signature does not verify/);
    assert.equal((t.runner as ReturnType<typeof fakeRunner>).runs.length, 0);
  });
});
