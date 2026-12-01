/**
 * The batch builder: turns the inbox into qledger-v1 batches, commits the state root,
 * signs the anchor with the rollup creator's ML-DSA-87 key, and submits to L1.
 *
 * It follows the chain's admission rules (1 to 64 entries, the inbox range commitment as
 * data_hash, the latest root as parent) and keeps the ledger after each batch, so it can
 * build the next one, produce withdrawal proofs, and roll back when a batch is rejected.
 *
 * `corrupt: true` makes a DISHONEST batch (one bit of the state root flipped), submitted
 * unanchored like the workshop's cheat: the "test sequencer key" scenario the watchtower
 * must catch.
 */
import { createHash } from "node:crypto";
import {
  QledgerLedger,
  anchorSignBytesForBatch,
  bytesToHex,
  executeQledger,
  hexToBytes,
  qledgerEmptyRoot,
  qledgerWithdrawalProof,
  qledgerWithdrawalsRoot,
  type QledgerEntry,
  type QledgerWithdrawal,
} from "@qorechain/rdk";
import { pqcSign } from "@qorechain/sdk";
import type { Accounting } from "./accounting.ts";
import { rangeCommitment } from "./entries.ts";
import { isFinal, type ExecuteWithdrawalInput, type RollupReader, type RollupWriter, type SubmitBatchInput, type TxRef } from "./l1.ts";

export interface BatchPlan {
  input: SubmitBatchInput;
  entries: QledgerEntry[];
  withdrawals: QledgerWithdrawal[];
  /** L2 tx id -> the global withdrawal index it produced. */
  withdrawalTx: Map<string, bigint>;
  /** The ledger after this batch. */
  ledger: QledgerLedger;
}

export interface BatcherOptions {
  chainId: string;
  rollupId: string;
  reader: RollupReader;
  writer: RollupWriter;
  /** The rollup creator's ML-DSA-87 secret key; without it batches go unanchored. */
  anchorSecretKey?: Uint8Array;
  book?: Accounting;
}

interface Settled {
  stateRoot: string;
  ledger: QledgerLedger;
  withdrawals: QledgerWithdrawal[];
  l2TxIds: string[];
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const norm = (h: string) => h.replace(/^0x/, "").toLowerCase();

/** Execute entries one by one, so each withdrawal is matched to the post that produced it. */
export function runEntries(
  env: { chainId: string; rollupId: string },
  ledger: QledgerLedger,
  entries: QledgerEntry[],
): { withdrawals: QledgerWithdrawal[]; withdrawalTx: Map<string, bigint> } {
  const withdrawals: QledgerWithdrawal[] = [];
  const withdrawalTx = new Map<string, bigint>();
  for (const e of entries) {
    for (const w of executeQledger(env, ledger, [e]).withdrawals) {
      withdrawals.push(w);
      withdrawalTx.set(sha(e.payload), w.index);
    }
  }
  return { withdrawals, withdrawalTx };
}

export class Batcher {
  /** Honest batches (built here or replayed from L1), by index: the ledger after each. */
  private readonly settled = new Map<number, Settled>();
  /** Every batch this builder submitted (honest or not): index -> the state root it published. */
  private readonly submitted = new Map<number, string>();

  constructor(private readonly o: BatcherOptions) {}

  private get env() {
    return { chainId: this.o.chainId, rollupId: this.o.rollupId };
  }

  /** Replay the live batches from L1 data (after a restart, or to extend batches built elsewhere). */
  async rebuild(): Promise<number> {
    const live = await this.o.reader.listBatches(this.o.rollupId);
    let ledger = new QledgerLedger();
    let n = 0;
    for (const b of live) {
      const s = this.settled.get(b.batchIndex);
      if (s && s.stateRoot === norm(b.stateRoot)) {
        ledger = s.ledger;
        n++;
        continue;
      }
      const entries = await this.o.reader.readEntries(this.o.rollupId, b.inboxStart, b.inboxEnd);
      const next = ledger.clone();
      const { withdrawals } = runEntries(this.env, next, entries);
      if (bytesToHex(next.root()) !== norm(b.stateRoot)) break; // never extend a wrong batch
      this.settled.set(b.batchIndex, { stateRoot: norm(b.stateRoot), ledger: next, withdrawals, l2TxIds: entries.map((e) => sha(e.payload)) });
      ledger = next;
      n++;
    }
    return n;
  }

  /** The ledger after the latest live batch (empty before the first). */
  private async parent(): Promise<{ index: number; ledger: QledgerLedger; root: Uint8Array }> {
    const live = await this.o.reader.listBatches(this.o.rollupId);
    const latest = live[live.length - 1];
    if (!latest) return { index: -1, ledger: new QledgerLedger(), root: qledgerEmptyRoot() };
    let s = this.settled.get(latest.batchIndex);
    if (!s || s.stateRoot !== norm(latest.stateRoot)) {
      await this.rebuild();
      s = this.settled.get(latest.batchIndex);
    }
    if (!s || s.stateRoot !== norm(latest.stateRoot)) {
      throw new Error(`batch ${latest.batchIndex} does not replay to its published root: refusing to build on it`);
    }
    return { index: latest.batchIndex, ledger: s.ledger, root: hexToBytes(latest.stateRoot) };
  }

  /** Plan the next batch from the inbox, or null when there is nothing to settle. */
  async plan(maxEntries = 64): Promise<BatchPlan | null> {
    const inbox = await this.o.reader.getInbox(this.o.rollupId);
    const consumed = inbox.consumedSequence;
    const head = inbox.headSequence;
    if (head <= consumed) return null;
    const end = Math.min(head, consumed + maxEntries);
    const entries = await this.o.reader.readEntries(this.o.rollupId, consumed, end);
    const { dataHash } = rangeCommitment(this.o.chainId, this.o.rollupId, consumed, hexToBytes(inbox.consumedAcc), entries);
    const parent = await this.parent();
    const ledger = parent.ledger.clone();
    const { withdrawals, withdrawalTx } = runEntries(this.env, ledger, entries);
    return {
      input: {
        rollupId: this.o.rollupId,
        batchIndex: BigInt(parent.index + 1),
        prevStateRoot: parent.root,
        stateRoot: ledger.root(),
        txCount: BigInt(entries.length),
        dataHash,
        withdrawalsRoot: qledgerWithdrawalsRoot(this.o.chainId, this.o.rollupId, withdrawals),
        inboxEnd: BigInt(end),
      },
      entries,
      withdrawals,
      withdrawalTx,
      ledger,
    };
  }

  /** Submit a planned batch. Honest batches are anchored with ML-DSA-87 when the creator key is held. */
  async submit(plan: BatchPlan, opts: { corrupt?: boolean } = {}): Promise<{ tx: TxRef; stateRoot: string; anchored: boolean }> {
    let input = plan.input;
    if (opts.corrupt) {
      const wrong = input.stateRoot.slice();
      wrong[31] = wrong[31]! ^ 1;
      input = { ...input, stateRoot: wrong };
    }
    let anchored = false;
    if (!opts.corrupt && this.o.anchorSecretKey) {
      const rollup = await this.o.reader.getRollup(this.o.rollupId);
      const msg = anchorSignBytesForBatch({
        chainId: this.o.chainId,
        layerId: rollup.layerId,
        batchIndex: input.batchIndex,
        stateRoot: input.stateRoot,
        txCount: input.txCount,
      });
      input = { ...input, anchorSignature: pqcSign(this.o.anchorSecretKey, msg) };
      anchored = true;
    }
    const tx = await this.o.writer.submitBatch(input);
    const index = Number(input.batchIndex);
    const l2TxIds = plan.entries.map((e) => sha(e.payload));
    this.submitted.set(index, bytesToHex(input.stateRoot));
    if (!opts.corrupt) {
      this.settled.set(index, { stateRoot: bytesToHex(input.stateRoot), ledger: plan.ledger, withdrawals: plan.withdrawals, l2TxIds });
    }
    this.o.book?.markBatched(index, l2TxIds, (id) => plan.withdrawalTx.get(id));
    return { tx, stateRoot: bytesToHex(input.stateRoot), anchored };
  }

  /** Reconcile with L1: mark final batches, and roll back after a rejection. */
  async sync(): Promise<{ final: number[]; rejected: number[] }> {
    const live = await this.o.reader.listBatches(this.o.rollupId);
    const liveRoot = new Map(live.map((b) => [b.batchIndex, norm(b.stateRoot)]));
    const final: number[] = [];
    for (const b of live) {
      if (isFinal(b)) {
        final.push(b.batchIndex);
        this.o.book?.markFinal(b.batchIndex);
      }
    }
    // A batch we submitted that is no longer listed with the root we published was rejected.
    const rejected = [...this.submitted].filter(([i, root]) => liveRoot.get(i) !== root).map(([i]) => i);
    if (rejected.length > 0) {
      const from = Math.min(...rejected);
      for (const i of [...this.settled.keys()]) if (i >= from) this.settled.delete(i);
      for (const i of [...this.submitted.keys()]) if (i >= from) this.submitted.delete(i);
      this.o.book?.markRejected(from);
    }
    return { final, rejected };
  }

  /** The `executeWithdrawal` input for a withdrawal of a batch this builder knows. */
  withdrawalInput(batchIndex: number, withdrawalIndex: bigint): ExecuteWithdrawalInput {
    const s = this.settled.get(batchIndex);
    if (!s) throw new Error(`batch ${batchIndex} is not a settled batch here`);
    const i = s.withdrawals.findIndex((w) => w.index === withdrawalIndex);
    if (i < 0) throw new Error(`batch ${batchIndex} has no withdrawal ${withdrawalIndex}`);
    const w = s.withdrawals[i]!;
    return {
      rollupId: this.o.rollupId,
      batchIndex: BigInt(batchIndex),
      withdrawalIndex: w.index,
      recipient: w.recipient,
      amount: w.amount,
      proof: qledgerWithdrawalProof(this.o.chainId, this.o.rollupId, s.withdrawals, i),
    };
  }

  withdrawalsOf(batchIndex: number): QledgerWithdrawal[] {
    return this.settled.get(batchIndex)?.withdrawals ?? [];
  }
}
