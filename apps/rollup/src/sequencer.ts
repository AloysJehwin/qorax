/**
 * The Qorax sequencer: accepts signed task charges and posts them to the rollup's inbox.
 *
 * A charge is a gateway receipt (ML-DSA-87, "Qorax:l2charge:v1") plus the agent's
 * qledger-v1 transfer that pays it (ML-DSA-44). The sequencer checks both and the
 * accounting rule BEFORE anything reaches L1, then records the explicit mapping
 *
 *   (taskId, receiptId)  ->  l2TxId = SHA-256(posted tx)  ->  inbox sequence  ->  batch
 *
 * On a based rollup the sequencer has no ordering power: anyone can post, and order comes
 * from inclusion on QoreChain. Its job is admission control (so a receipt is never paid
 * twice and a task never overspends) and the receipt-to-payment mapping.
 */
import {
  QLEDGER_DEPOSIT_POSTER_PREFIX,
  QLEDGER_KIND_WITHDRAW,
  QledgerLedger,
  bytesToHex,
  decodeQledgerTx,
  encodeQledgerDeposit,
  executeQledger,
  hexToBytes,
  qledgerAccountId,
  verifyQledgerTx,
} from "@qorechain/rdk";
import { Accounting, AccountingError, type ChargeLink } from "./accounting.ts";
import { l2TxId, readTransfer, verifyL2ChargeReceipt, type SignedL2ChargeReceipt } from "./charges.ts";
import { L1Refusal, type RollupWriter, type TxRef } from "./l1.ts";

export class ChargeRejected extends Error {}

export interface SequencerOptions {
  chainId: string;
  rollupId: string;
  writer: RollupWriter;
  book: Accounting;
  /** The ML-DSA-87 key a gateway registered on chain (chainKeyLookup in @qorax/core). */
  gatewayKey: (address: string) => Promise<Uint8Array | undefined>;
  /** Gateways allowed to sign charges. */
  gateways: string[];
  /** TaskEscrow.receiptSettled on L1, when an escrow is deployed. */
  escrowSettled?: (receiptId: string) => Promise<boolean>;
}

interface Queued {
  payload: Uint8Array;
  receiptId?: string;
  withdrawalOf?: string;
}

export interface PostResult {
  l2TxId: string;
  receiptId?: string;
  tx?: TxRef;
  error?: string;
}

export class Sequencer {
  /** The L2 state after every accepted entry: nonces and balances charges are checked against. */
  private readonly soft = new QledgerLedger();
  private readonly queue: Queued[] = [];

  constructor(private readonly o: SequencerOptions) {}

  /** A confirmed deposit into the rollup credits the soft state. */
  noteDeposit(account: Uint8Array, amountUqor: bigint): void {
    executeQledger(this.env, this.soft, [{ height: 0, poster: `${QLEDGER_DEPOSIT_POSTER_PREFIX}l1`, payload: encodeQledgerDeposit(account, amountUqor) }]);
  }

  /** The nonce the next transaction of `account` must carry. */
  nextNonce(account: Uint8Array): bigint {
    return this.soft.get(account).nonce;
  }

  balanceOf(account: Uint8Array): bigint {
    return this.soft.get(account).balance;
  }

  /** Admit one task charge. Throws ChargeRejected / AccountingError with the reason. */
  async acceptCharge(receipt: SignedL2ChargeReceipt, payload: Uint8Array): Promise<ChargeLink> {
    const { chainId, rollupId } = this.o;
    if (receipt.chainId !== chainId || receipt.rollupId !== rollupId) throw new ChargeRejected("receipt is for another chain or rollup");
    if (!this.o.gateways.includes(receipt.gateway)) throw new ChargeRejected(`gateway ${receipt.gateway} is not trusted`);
    const key = await this.o.gatewayKey(receipt.gateway);
    if (!key) throw new ChargeRejected("gateway has no ML-DSA-87 key registered on chain");
    if (!verifyL2ChargeReceipt(receipt, key)) throw new ChargeRejected("bad ML-DSA-87 receipt signature");
    if (this.o.escrowSettled && (await this.o.escrowSettled(receipt.receiptId))) {
      throw new ChargeRejected("receipt already settled in TaskEscrow on L1");
    }
    const transfer = readTransfer(payload);
    if ("error" in transfer) throw new ChargeRejected(transfer.error);
    const tx = decodeQledgerTx(payload)!;
    if (!verifyQledgerTx(tx, chainId, rollupId)) throw new ChargeRejected("bad ML-DSA-44 signature on the transfer");
    const task = this.o.book.task(receipt.taskId);
    if (!task) throw new ChargeRejected("unknown task");
    if (transfer.from !== task.terms.payerAccount) throw new ChargeRejected("transfer is not from the task's payer account");
    if (transfer.to !== receipt.providerAccount.replace(/^0x/, "").toLowerCase()) throw new ChargeRejected("transfer does not pay the receipt's provider");
    if (transfer.amount !== receipt.amountUqor) throw new ChargeRejected("transfer amount differs from the receipt");
    this.checkApplies(payload, transfer.from, transfer.nonce, transfer.amount);
    const link = this.o.book.reserve({
      taskId: receipt.taskId,
      receiptId: receipt.receiptId,
      venue: "rollup",
      provider: receipt.providerAccount,
      amountUqor: receipt.amountUqor,
    });
    this.apply(payload);
    link.l2TxId = l2TxId(payload);
    this.queue.push({ payload, receiptId: receipt.receiptId });
    return link;
  }

  /** Admit a withdrawal of a task's L2 funds back to L1 (e.g. a provider cashing out, or the unused budget). */
  acceptWithdrawal(taskId: string, payload: Uint8Array): string {
    const tx = decodeQledgerTx(payload);
    if (!tx || tx.kind !== QLEDGER_KIND_WITHDRAW || !tx.recipient) throw new ChargeRejected("not a withdrawal");
    if (!verifyQledgerTx(tx, this.o.chainId, this.o.rollupId)) throw new ChargeRejected("bad ML-DSA-44 signature on the withdrawal");
    const from = bytesToHex(qledgerAccountId(tx.publicKey));
    this.checkApplies(payload, from, tx.nonce, tx.amount);
    const id = l2TxId(payload);
    this.o.book.requestWithdrawal({ taskId, l2TxId: id, from, recipient: tx.recipient, amountUqor: tx.amount });
    this.apply(payload);
    this.queue.push({ payload, withdrawalOf: id });
    return id;
  }

  pending(): number {
    return this.queue.length;
  }

  /** Post every queued entry to the inbox, one L1 transaction each (the RDK's supported form). */
  async flush(): Promise<PostResult[]> {
    const out: PostResult[] = [];
    while (this.queue.length > 0) {
      const q = this.queue.shift()!;
      const id = l2TxId(q.payload);
      try {
        const ref = await this.o.writer.post(this.o.rollupId, q.payload);
        if (q.receiptId) this.o.book.markPosted(q.receiptId, { l2TxId: id, inboxSequence: ref.inboxSequence, l1Tx: ref.hash });
        out.push({ l2TxId: id, receiptId: q.receiptId, tx: ref });
      } catch (e) {
        // Not on L1: free the reservation so the receipt can be paid again later.
        if (q.receiptId) this.o.book.release(q.receiptId);
        out.push({ l2TxId: id, receiptId: q.receiptId, error: e instanceof L1Refusal ? e.reason : (e as Error).message });
      }
    }
    return out;
  }

  private get env() {
    return { chainId: this.o.chainId, rollupId: this.o.rollupId };
  }

  /** Run the transaction on a copy of the soft state: it must move the sender's nonce, or the chain would treat it as a no-op. */
  private checkApplies(payload: Uint8Array, fromHex: string, nonce: bigint, amount: bigint): void {
    const from = hexToBytes(fromHex);
    const before = this.soft.get(from);
    if (nonce !== before.nonce) throw new ChargeRejected(`nonce ${nonce}, expected ${before.nonce}`);
    if (amount > before.balance) throw new ChargeRejected(`amount ${amount} over the L2 balance ${before.balance}`);
    const trial = this.soft.clone();
    executeQledger(this.env, trial, [{ height: 0, poster: "sequencer-check", payload }]);
    if (trial.get(from).nonce !== before.nonce + 1n) throw new ChargeRejected("the rollup would ignore this transaction");
  }

  private apply(payload: Uint8Array): void {
    executeQledger(this.env, this.soft, [{ height: 0, poster: "sequencer", payload }]);
  }
}

export { AccountingError };
