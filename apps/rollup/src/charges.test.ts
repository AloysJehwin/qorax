import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { deriveUnifiedAccount, generateMnemonic, pqcSign, pqcVerify } from "@qorechain/sdk";
import { bytesToHex, decodeQledgerTx, verifyQledgerTx } from "@qorechain/rdk";
import { receiptMessage } from "@qorax/core";
import { l2AccountFromMnemonic, l2ChargeMessage, l2TxId, payReceipt, readTransfer, signL2ChargeReceipt, verifyL2ChargeReceipt, type L2ChargeReceipt } from "./charges.ts";

const gateway = await deriveUnifiedAccount(generateMnemonic(256), 0);
const r: L2ChargeReceipt = {
  chainId: "qorechain-diana",
  rollupId: "qorax-pay-1",
  taskId: bytesToHex(randomBytes(32)),
  receiptId: bytesToHex(randomBytes(32)),
  providerAccount: bytesToHex(randomBytes(32)),
  amountUqor: 25_000n,
  resultHash: bytesToHex(randomBytes(32)),
};

test("an L2 charge receipt verifies with the gateway key and fails when tampered", () => {
  const s = signL2ChargeReceipt(gateway, r);
  assert.equal(s.gateway, gateway.cosmos);
  assert.ok(verifyL2ChargeReceipt(s, gateway.pqc.publicKey));
  assert.ok(!verifyL2ChargeReceipt({ ...s, amountUqor: 25_001n }, gateway.pqc.publicKey));
  assert.ok(!verifyL2ChargeReceipt({ ...s, rollupId: "other" }, gateway.pqc.publicKey));
  assert.ok(!verifyL2ChargeReceipt({ ...s, chainId: "qorechain-vladi" }, gateway.pqc.publicKey));
  const other = signL2ChargeReceipt(gateway, { ...r, receiptId: bytesToHex(randomBytes(32)) });
  assert.ok(!verifyL2ChargeReceipt({ ...s, signature: other.signature }, gateway.pqc.publicKey));
});

test("receipt domains are separate: an L2 receipt is not a TaskEscrow receipt and vice versa", () => {
  const escrow = "0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0" as const;
  const usage = { taskId: `0x${r.taskId}`, receiptId: `0x${r.receiptId}`, provider: "0x00000000000000000000000000000000000000aa", amountWei: r.amountUqor * 1_000_000_000_000n, resultHash: `0x${r.resultHash}` } as const;
  const escrowMsg = receiptMessage(9800, escrow, usage);
  const l2Msg = l2ChargeMessage(r);
  assert.notDeepEqual(Buffer.from(escrowMsg), Buffer.from(l2Msg));
  const escrowSig = pqcSign(gateway.pqc.secretKey, escrowMsg);
  assert.ok(!verifyL2ChargeReceipt({ ...r, gateway: gateway.cosmos, signature: bytesToHex(escrowSig) }, gateway.pqc.publicKey));
  const l2Sig = Buffer.from(signL2ChargeReceipt(gateway, r).signature, "hex");
  assert.ok(!pqcVerify(gateway.pqc.publicKey, escrowMsg, l2Sig));
});

test("the agent's L2 account is deterministic per address and mnemonic", () => {
  const m = generateMnemonic(256);
  const a = l2AccountFromMnemonic("qor1abc", m);
  const b = l2AccountFromMnemonic("qor1abc", m);
  const c = l2AccountFromMnemonic("qor1abd", m);
  assert.deepEqual(a.accountId, b.accountId);
  assert.notDeepEqual(a.accountId, c.accountId);
  assert.equal(a.publicKey.length, 1312); // ML-DSA-44
});

test("payReceipt signs an ML-DSA-44 qledger-v1 transfer of exactly the receipt", () => {
  const payer = l2AccountFromMnemonic("qor1payer", generateMnemonic(256));
  const payload = payReceipt(r.chainId, payer, 3n, r);
  assert.equal(payload.length, 3783);
  const tx = decodeQledgerTx(payload)!;
  assert.ok(verifyQledgerTx(tx, r.chainId, r.rollupId));
  assert.ok(!verifyQledgerTx(tx, r.chainId, "another-rollup"));
  const t = readTransfer(payload);
  assert.ok(!("error" in t));
  if (!("error" in t)) {
    assert.equal(t.to, r.providerAccount);
    assert.equal(t.amount, r.amountUqor);
    assert.equal(t.nonce, 3n);
    assert.equal(t.from, bytesToHex(payer.accountId));
  }
  assert.match(l2TxId(payload), /^[0-9a-f]{64}$/);
  assert.deepEqual(readTransfer(new Uint8Array([1, 2, 3])), { error: "not a well-formed qledger-v1 transaction" });
});
