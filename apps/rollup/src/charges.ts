/**
 * Task charges on the rollup.
 *
 * On L1 a task charge is `TaskEscrow.charge(receipt)`: the gateway signs a usage receipt
 * with ML-DSA-87 over "Qorax:receipt:v1" bound to the EVM chain id and the escrow
 * address. On the rollup a charge is a qledger-v1 transfer from the task's L2 payer
 * account to the provider's L2 account, signed with ML-DSA-44 by the agent, backed by a
 * gateway receipt signed with ML-DSA-87 over a DIFFERENT domain, "Qorax:l2charge:v1",
 * bound to the chain id and the rollup id.
 *
 * Because the two receipt domains differ, a receipt signed for one venue never verifies
 * in the other: an L2 charge receipt cannot be settled in TaskEscrow, and an escrow
 * receipt cannot back an L2 transfer. That is the cryptographic half of the
 * no-double-counting rule (see accounting.ts for the bookkeeping half).
 */
import { createHash } from "node:crypto";
import { pqcSign, pqcVerify } from "@qorechain/sdk";
import { bytesToHex, decodeQledgerTx, qledgerAccountId, qledgerKeypairFromSeed, signQledgerTx, encodeQledgerTx, QLEDGER_KIND_TRANSFER } from "@qorechain/rdk";
import type { MessageSigner } from "@qorax/core";

export const L2_CHARGE_DOMAIN = "Qorax:l2charge:v1";

/** A metered tool call to be paid on the rollup. Amounts are uqor (L2 balances are uqor). */
export interface L2ChargeReceipt {
  chainId: string;
  rollupId: string;
  /** bytes32 hex, the same task id TaskEscrow uses. */
  taskId: string;
  /** bytes32 hex, unique per metered call. */
  receiptId: string;
  /** The provider's 32-byte qledger-v1 account id, hex. */
  providerAccount: string;
  amountUqor: bigint;
  /** bytes32 hex: hash of the tool result. */
  resultHash: string;
}

export interface SignedL2ChargeReceipt extends L2ChargeReceipt {
  /** The gateway's qor1 address (its ML-DSA-87 key is looked up on chain). */
  gateway: string;
  /** ML-DSA-87 signature, hex. */
  signature: string;
}

function lp(b: Uint8Array): Buffer {
  const n = Buffer.alloc(4);
  n.writeUInt32BE(b.length);
  return Buffer.concat([n, b]);
}

function b32(h: string, what: string): Buffer {
  const b = Buffer.from(h.replace(/^0x/, ""), "hex");
  if (b.length !== 32) throw new Error(`${what} must be 32 bytes`);
  return b;
}

/** The bytes the gateway signs for an L2 charge. Never equal to a TaskEscrow receipt message. */
export function l2ChargeMessage(r: L2ChargeReceipt): Uint8Array {
  const amt = Buffer.alloc(8);
  amt.writeBigUInt64BE(r.amountUqor);
  return Buffer.concat([
    lp(Buffer.from(L2_CHARGE_DOMAIN)),
    lp(Buffer.from(r.chainId)),
    lp(Buffer.from(r.rollupId)),
    b32(r.taskId, "taskId"),
    b32(r.receiptId, "receiptId"),
    b32(r.providerAccount, "providerAccount"),
    amt,
    b32(r.resultHash, "resultHash"),
  ]);
}

export function signL2ChargeReceipt(gateway: MessageSigner, r: L2ChargeReceipt): SignedL2ChargeReceipt {
  const sig = pqcSign(gateway.pqc.secretKey, l2ChargeMessage(r));
  return { ...r, gateway: gateway.cosmos, signature: bytesToHex(sig) };
}

export function verifyL2ChargeReceipt(r: SignedL2ChargeReceipt, gatewayKey: Uint8Array): boolean {
  try {
    return pqcVerify(gatewayKey, l2ChargeMessage(r), Uint8Array.from(Buffer.from(r.signature, "hex")));
  } catch {
    return false;
  }
}

/** An L2 (qledger-v1, ML-DSA-44) account. */
export interface L2Account {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  accountId: Uint8Array;
}

/**
 * The L2 account of a QoreChain account, derived from its mnemonic like QoreChain derives
 * the ML-DSA-87 key: seed = SHA-256("qorax:qledger:v1|" + address + "|" + mnemonic).
 * Deterministic, so it needs no separate backup.
 */
export function l2AccountFromMnemonic(address: string, mnemonic: string): L2Account {
  const seed = createHash("sha256").update(`qorax:qledger:v1|${address}|${mnemonic}`).digest();
  return qledgerKeypairFromSeed(seed);
}

export function l2AccountFromSeed(seed: Uint8Array): L2Account {
  return qledgerKeypairFromSeed(seed);
}

/** The id the rollup gives a posted transaction: SHA-256 of the payload (the chain's `data_hash`). */
export function l2TxId(payload: Uint8Array): string {
  return createHash("sha256").update(payload).digest("hex");
}

/** The agent's side: sign the qledger-v1 transfer that pays a receipt. */
export function payReceipt(chainId: string, payer: L2Account, nonce: bigint, r: L2ChargeReceipt): Uint8Array {
  const tx = signQledgerTx({
    chainId,
    rollupId: r.rollupId,
    secretKey: payer.secretKey,
    publicKey: payer.publicKey,
    nonce,
    to: Buffer.from(r.providerAccount, "hex"),
    amount: r.amountUqor,
  });
  return encodeQledgerTx(tx);
}

/** Decode a posted transfer and return who pays whom, or why it is not a transfer. */
export function readTransfer(payload: Uint8Array): { from: string; to: string; amount: bigint; nonce: bigint } | { error: string } {
  const tx = decodeQledgerTx(payload);
  if (!tx) return { error: "not a well-formed qledger-v1 transaction" };
  if (tx.kind !== QLEDGER_KIND_TRANSFER || !tx.to) return { error: "not a transfer" };
  return { from: bytesToHex(qledgerAccountId(tx.publicKey)), to: bytesToHex(tx.to), amount: tx.amount, nonce: tx.nonce };
}
