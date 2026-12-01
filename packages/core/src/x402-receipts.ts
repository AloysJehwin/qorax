/**
 * Usage receipts for calls paid over x402, anchored in ReceiptRegistry.
 *
 * An x402 call is paid directly, outside TaskEscrow, so nothing on chain records that the
 * gateway served it. The gateway therefore keeps each signed usage receipt, salts it and
 * commits to it (receiptCommitment: sha-256 over a domain tag and the canonical JSON of the
 * receipt plus a random 32-byte salt, so amounts and ids can't be guessed from it). The payer
 * gets the receipt, the salt and the commitment in the response.
 *
 * Commitments are anchored in batches: the gateway signs one batch with its ML-DSA-87 key
 * (ReceiptRegistry.batchMessage, checked on chain with pqcVerify), and any funded account
 * relays it, usually the owner. The gateway's own account never pays gas for this.
 *
 * Anchoring also makes payment replay protection survive a gateway restart: a payment whose
 * receipt id (its tx hash) is anchored is refused as already used.
 */
import { randomBytes } from "node:crypto";
import { pqcSign, pqcVerify } from "@qorechain/sdk";
import { bytesToHex, getAddress, hexToBytes, type Address, type Hex } from "viem";
import type { MessageSigner, UnifiedAccount } from "./accounts.ts";
import { receiptRegistryAbi } from "./registry-abi.ts";
import { receiptBatchMessage, receiptBatchRoot } from "./registry-messages.ts";
import { receiptCommitment, type RegistryClient, type TxResult } from "./registry.ts";

/** ReceiptRegistry.MAX_BATCH. */
export const MAX_RECEIPT_BATCH = 256;

export interface X402ReceiptRecord {
  receiptId: Hex;
  commitment: Hex;
  salt: Hex;
  capabilityId: string;
  amountWei: string;
  servedAt: number;
}

/** What the payer gets with an x402 answer, to check the anchor later. */
export interface X402AnchorInfo {
  registry: Address;
  receiptId: Hex;
  commitment: Hex;
  salt: Hex;
  status: "pending";
  /** How to check it once anchored. */
  verify: string;
}

/** A batch the gateway signed: anyone can relay it with ReceiptRegistry.anchorBatch. */
export interface SignedReceiptBatch {
  receiptRegistry: Address;
  evmChainId: number;
  signer: Address;
  receiptIds: Hex[];
  commitments: Hex[];
  root: Hex;
  signature: Hex;
}

export interface X402ReceiptBookOptions {
  /** The gateway's account: its ML-DSA-87 key signs each batch, its 0x address is the signer on chain. */
  signer: Pick<MessageSigner, "pqc"> & { evm: string };
  evmChainId: number;
  receiptRegistry: Address;
  /** Reads ReceiptRegistry.isAnchored, so anchored receipts leave the queue. */
  isAnchored?: (receiptId: Hex) => Promise<boolean>;
  /** Oldest pending receipts are dropped past this (default 4,096). */
  maxPending?: number;
  now?: () => number;
}

/** The gateway's queue of x402 receipts waiting to be anchored. In memory. */
export class X402ReceiptBook {
  private readonly queue = new Map<string, X402ReceiptRecord>();
  private dropped = 0;

  constructor(private readonly o: X402ReceiptBookOptions) {}

  get registry(): Address {
    return this.o.receiptRegistry;
  }

  /** Salt, commit to and queue one signed receipt. */
  record(receipt: Record<string, unknown> & { receiptId: Hex }, meta: { capabilityId: string; amountWei: string }): X402AnchorInfo {
    const salt = bytesToHex(randomBytes(32));
    const commitment = receiptCommitment(receipt, salt);
    const rec: X402ReceiptRecord = { receiptId: receipt.receiptId, commitment, salt, ...meta, servedAt: this.o.now?.() ?? Math.floor(Date.now() / 1000) };
    this.queue.set(receipt.receiptId.toLowerCase(), rec);
    const max = this.o.maxPending ?? 4096;
    while (this.queue.size > max) {
      this.queue.delete(this.queue.keys().next().value!);
      this.dropped++;
    }
    return {
      registry: this.o.receiptRegistry,
      receiptId: rec.receiptId,
      commitment,
      salt,
      status: "pending",
      verify: "ReceiptRegistry.verifyCommitment(receiptId, receiptCommitment(receipt, salt)) once anchored",
    };
  }

  /** Receipts not yet anchored (as far as this process knows). */
  pending(): X402ReceiptRecord[] {
    return [...this.queue.values()];
  }

  /** How many pending receipts were dropped because the queue was full. */
  get droppedCount(): number {
    return this.dropped;
  }

  /** Drop receipts the chain already has. */
  async refresh(): Promise<void> {
    if (!this.o.isAnchored) return;
    for (const r of this.pending()) {
      if (await this.o.isAnchored(r.receiptId).catch(() => false)) this.queue.delete(r.receiptId.toLowerCase());
    }
  }

  /** Forget receipts once their batch is mined. */
  markAnchored(receiptIds: Hex[]): void {
    for (const id of receiptIds) this.queue.delete(id.toLowerCase());
  }

  /** Sign the oldest pending receipts (at most 256) as one batch, or undefined when none. */
  async signedBatch(max = MAX_RECEIPT_BATCH): Promise<SignedReceiptBatch | undefined> {
    await this.refresh();
    const take = this.pending().slice(0, Math.min(max, MAX_RECEIPT_BATCH));
    if (take.length === 0) return undefined;
    return signReceiptBatch(
      this.o.signer,
      this.o.evmChainId,
      this.o.receiptRegistry,
      take.map((r) => r.receiptId),
      take.map((r) => r.commitment),
    );
  }
}

/** Sign a batch the way ReceiptRegistry.anchorBatch checks it. */
export function signReceiptBatch(
  signer: Pick<MessageSigner, "pqc"> & { evm: string },
  evmChainId: number,
  receiptRegistry: Address,
  receiptIds: Hex[],
  commitments: Hex[],
): SignedReceiptBatch {
  if (receiptIds.length === 0 || receiptIds.length !== commitments.length) throw new Error("a batch needs one commitment per receipt id");
  if (receiptIds.length > MAX_RECEIPT_BATCH) throw new Error(`a batch holds at most ${MAX_RECEIPT_BATCH} receipts`);
  const s = getAddress(signer.evm);
  const root = receiptBatchRoot(receiptIds, commitments);
  const message = receiptBatchMessage(evmChainId, receiptRegistry, s, root);
  const signature = bytesToHex(pqcSign(signer.pqc.secretKey, hexToBytes(message)));
  return { receiptRegistry, evmChainId, signer: s, receiptIds, commitments, root, signature };
}

/** Check a batch's signature off chain, against the signer's ML-DSA-87 public key, before paying to relay it. */
export function verifyReceiptBatch(b: SignedReceiptBatch, pubkey: Uint8Array | Hex): boolean {
  if (receiptBatchRoot(b.receiptIds, b.commitments) !== b.root) return false;
  try {
    const key = typeof pubkey === "string" ? hexToBytes(pubkey) : pubkey;
    return pqcVerify(key, hexToBytes(receiptBatchMessage(b.evmChainId, b.receiptRegistry, getAddress(b.signer), b.root)), hexToBytes(b.signature));
  } catch {
    return false;
  }
}

/**
 * Relay a signed batch: `relayer` (any funded account with a window admitting
 * ReceiptRegistry, usually the owner) sends anchorBatch and pays the gas.
 */
export async function relayReceiptBatch(reg: RegistryClient, relayer: UnifiedAccount, b: SignedReceiptBatch): Promise<TxResult> {
  if (getAddress(b.receiptRegistry) !== getAddress(reg.addresses.receiptRegistry)) throw new Error("the batch is for another ReceiptRegistry");
  if (b.evmChainId !== reg.chainId) throw new Error("the batch is for another chain");
  return reg.send(relayer, {
    address: reg.addresses.receiptRegistry,
    abi: receiptRegistryAbi,
    functionName: "anchorBatch",
    args: [b.signer, b.receiptIds, b.commitments, b.signature],
  });
}
