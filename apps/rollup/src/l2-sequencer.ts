/**
 * The QoreAgent L2 sequencer.
 *
 * - Admits payments at once: a payer-signed cumulative voucher is checked (registered
 *   ML-DSA-87 key, total = previous total + amount, balance) against the soft state, and
 *   answered with a receipt the sequencer signs with its bonded ML-DSA-87 key.
 * - Builds batches from the pending events in arrival order. Consecutive payments of a
 *   (payer, payee) pair collapse into ONE voucher operation (the latest total and its one
 *   signature) whenever moving the debit earlier cannot change any balance check: nothing
 *   else touched the payer in between.
 * - Posts each batch with the state root after every operation, signed for
 *   batchMessage(index, parent root, data hash).
 * - Rebuilds everything it needs from L1 alone (deposits plus the calldata of every posted
 *   batch), so a stateless host can start cold, catch up and post before a request ends.
 *
 * It plays the role of the qledger-v1 path's Sequencer + Batcher (sequencer.ts, batcher.ts)
 * for the AgentRollup format, and follows the same split: admission, batching, sync.
 */
import { pqcSign, type PqcKeypair } from "@qorechain/sdk";
import { bytesToHex, getAddress, hexToBytes, keccak256, type Address, type Hex } from "viem";
import {
  L2State,
  batchMessage,
  decodeBatch,
  encodeBatch,
  receiptTxId,
  replayBatch,
  signPaymentReceipt,
  stepOf,
  withdrawMessage,
  withdrawalProof,
  type L2Batch,
  type L2Deposit,
  type L2Op,
  type L2Receipt,
  type L2Step,
  type StepContext,
  type WithdrawalLeaf,
} from "@qorax/core";
import { chainVerifier, type AgentRollupReader, type AgentRollupWriter, type BatchRecord, type Verifier } from "./agent-l1.ts";
import type { TxRef } from "./l1.ts";

export class L2Rejection extends Error {
  constructor(
    readonly status: 400 | 402 | 409 | 503,
    message: string,
    readonly detail?: Record<string, string>,
  ) {
    super(message);
  }
}

export interface L2SequencerOptions {
  reader: AgentRollupReader;
  /** Posts batches; without it the sequencer only admits and serves reads (a replica). */
  writer?: AgentRollupWriter;
  /** The sequencer's ML-DSA-87 key, bonded in AgentRollup. */
  key: PqcKeypair;
  verify?: Verifier;
  /** Most operations per batch (default 64). */
  maxOps?: number;
  /** Most batch-data bytes (default 96 KiB). */
  maxBytes?: number;
  /** Post automatically every this many ms when something is pending (0: only on flush). */
  intervalMs?: number;
  /** Also post as soon as this many payments are pending (0: off). */
  maxPendingPayments?: number;
  log?: (line: string) => void;
}

type PendingEvent =
  | { kind: "deposit"; index: number }
  | { kind: "voucher"; payer: Address; payee: Address; cumulative: bigint; sig: Hex; receipts: Hex[] }
  | { kind: "withdraw"; account: Address; recipient: Address; amount: bigint; nonce: bigint; sig: Hex; id: Hex };

interface LiveBatch {
  record: BatchRecord;
  ops: L2Op[];
  state: L2State;
  withdrawals: WithdrawalLeaf[];
  /** l2 withdrawal id -> its index in the batch. */
  exits: Map<Hex, number>;
  txHash: Hex;
  /**
   * Payments this batch settled, known only for batches this process sequenced. A batch rebuilt
   * from L1 carries one cumulative voucher per (payer, payee), which can stand for any number of
   * payments, so its count is unknown (undefined), never guessed.
   */
  payments?: number;
  /** Vouchers in the batch (one per payer and payee). */
  vouchers: number;
  gasUsed?: bigint;
  feeWei?: bigint;
  mine: boolean;
}

export interface ExitInfo {
  exitId: string;
  batchIndex: number;
  withdrawalIndex: number;
  account: Address;
  recipient: Address;
  amountWei: string;
  nonce: string;
  proof: Hex[];
  claimableAt: number;
  final: boolean;
  claimed?: boolean;
}

export interface PostedBatch {
  index: number;
  tx: TxRef;
  ops: number;
  payments: number;
  dataBytes: number;
  stateRoot: Hex;
}

const lc = (a: string) => a.toLowerCase();
const withdrawalId = (account: Address, nonce: bigint): Hex => keccak256(`0x${lc(account).slice(2)}${nonce.toString(16).padStart(16, "0")}`);

export class L2Sequencer {
  readonly id: Hex;
  readonly publicKey: Hex;
  private readonly verify: Verifier;
  private readonly maxOps: number;
  private readonly maxBytes: number;
  /** All deposits seen on L1, by index. */
  private deposits: (L2Deposit & { at: number })[] = [];
  /** Live batches (not rejected), in order; the last one is the tip. */
  private live: LiveBatch[] = [];
  private rejected = new Set<number>();
  private confirmed = new L2State();
  private soft = new L2State();
  private events: PendingEvent[] = [];
  private queuedDeposits = new Set<number>();
  private readonly receipts = new Map<Hex, L2Receipt>();
  private readonly byAddr = new Map<string, Hex[]>();
  /** A batch on L1 that does not replay: nothing is built on it until it is rejected. */
  private blockedBy?: { index: number; reason: string };
  private synced = false;
  /** Batches 0..scanned-1 on L1 have been examined. */
  private scanned = 0;
  private lock: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private lastPost?: PostedBatch;

  constructor(private readonly o: L2SequencerOptions) {
    this.publicKey = bytesToHex(o.key.publicKey);
    this.id = keccak256(o.key.publicKey);
    this.verify = o.verify ?? chainVerifier(o.reader);
    this.maxOps = o.maxOps ?? 64;
    this.maxBytes = o.maxBytes ?? 96 * 1024;
  }

  get domain() {
    return this.o.reader.domain;
  }

  private window?: number;
  async challengeWindow(): Promise<number> {
    this.window ??= await this.o.reader.challengeWindow();
    return this.window;
  }

  private get ctx(): StepContext {
    return { domain: this.domain, deposit: (i) => this.deposits[Number(i)], verify: this.verify };
  }

  /** Run one state-changing operation at a time. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.catch(() => {}).then(fn);
    this.lock = run;
    return run;
  }

  // ---------------------------------------------------------------- sync with L1

  /** Catch up with L1: new deposits, batches posted by anyone, rejections and finality. */
  sync(): Promise<void> {
    return this.exclusive(() => this.syncNow());
  }

  private async syncNow(): Promise<void> {
    const r = this.o.reader;
    const [count, depCount] = await Promise.all([r.batchCount(), r.depositCount()]);
    for (let i = this.deposits.length; i < depCount; i++) this.deposits.push(await r.deposit(i));

    this.lastSync = Date.now();
    // Our own batch is on its way to L1: do not read it back as someone else's.
    if (this.inFlight) {
      await this.queueDeposits();
      return;
    }
    // A rejection rejects every later batch too, so checking the newest live one suffices.
    const newest = this.live.at(-1);
    if (newest && (await r.time()) < newest.record.finalAt && (await r.batch(newest.record.index)).status === "rejected") {
      this.o.log?.(`batch ${newest.record.index} was rejected on L1: rebuilding from L1 data`);
      await this.rebuildNow();
      return;
    }
    if (this.blockedBy) {
      const b = await r.batch(this.blockedBy.index);
      if (b.status !== "rejected") {
        this.synced = true;
        return;
      }
      this.o.log?.(`blocking batch ${this.blockedBy.index} is rejected: building on batch ${this.live.at(-1)?.record.index ?? "(none)"} again`);
      this.rejected.add(this.blockedBy.index);
      this.scanned = this.blockedBy.index + 1;
      this.blockedBy = undefined;
    }
    for (let i = this.scanned; i < count; i++) {
      const rec = await r.batch(i);
      if (rec.status === "rejected") {
        this.rejected.add(i);
        this.scanned = i + 1;
        continue;
      }
      await this.adoptForeign(rec);
      if (this.blockedBy) break;
      this.scanned = i + 1;
    }
    await this.queueDeposits();
  }

  /** Deposits no live batch has consumed yet become pending events (in index order). */
  private async queueDeposits(): Promise<void> {
    const consumed = this.live.length ? this.live[this.live.length - 1]!.record.depositsTo : 0;
    for (let i = consumed; i < this.deposits.length; i++) {
      if (this.queuedDeposits.has(i)) continue;
      const res = await this.soft.apply({ kind: "deposit", index: BigInt(i) }, this.ctx);
      if (!res.valid) continue;
      this.events.push({ kind: "deposit", index: i });
      this.queuedDeposits.add(i);
    }
    this.synced = true;
  }

  private lastSync = 0;
  /** Sync, unless the last sync is younger than `maxAgeMs` (reads should not hammer L1). */
  syncIfStale(maxAgeMs = 5000): Promise<void> {
    if (this.synced && Date.now() - this.lastSync < maxAgeMs) return Promise.resolve();
    return this.sync();
  }

  /** A batch we did not build: replay it from L1 data, adopt it if valid, else block on it. */
  private async adoptForeign(rec: BatchRecord): Promise<void> {
    const { data, txHash, gasUsed, feeWei } = await this.o.reader.batchData(rec.index);
    const ops = decodeBatch(data);
    const parent = this.confirmed;
    if (lc(rec.prevStateRoot) !== lc(parent.root())) {
      this.blockedBy = { index: rec.index, reason: "its parent root is not the state we replayed" };
      return;
    }
    const replay = await replayBatch(parent, ops, this.ctx);
    if (!replay.ok) {
      this.blockedBy = { index: rec.index, reason: `step ${replay.opIndex}: ${replay.reason}` };
      this.o.log?.(`batch ${rec.index} does not replay (${this.blockedBy.reason}): waiting for its challenge`);
      return;
    }
    const lb = this.record(rec, ops, replay.state, txHash, false, gasUsed, feeWei);
    lb.mine = lc(rec.sequencer) === lc(this.id);
    this.live.push(lb);
    // Read from L1 (a cold start, a rebuild, or another sequencer's batch): its per-payment
    // receipts are not here, so each voucher becomes one aggregate receipt.
    this.restoreReceipts(lb);
    this.confirmed = replay.state;
    // Our pending events now apply on top of the new state; drop those that no longer do.
    await this.rebaseSoft();
  }

  private record(rec: BatchRecord, ops: L2Op[], state: L2State, txHash: Hex, mine: boolean, gasUsed?: bigint, feeWei?: bigint, payments?: number): LiveBatch {
    const withdrawals = ops.flatMap((op) => (op.kind === "withdraw" ? [op] : [])).map((op, index) => ({ index, account: op.account, recipient: op.recipient, amount: op.amount, nonce: op.nonce }));
    const exits = new Map<Hex, number>(withdrawals.map((w) => [withdrawalId(w.account, w.nonce), w.index]));
    return { record: rec, ops, state, withdrawals, exits, txHash, mine, gasUsed, feeWei, payments, vouchers: ops.filter((o) => o.kind === "voucher").length };
  }

  private async rebaseSoft(): Promise<void> {
    const soft = this.confirmed.clone();
    const kept: PendingEvent[] = [];
    const consumed = this.live.length ? this.live[this.live.length - 1]!.record.depositsTo : 0;
    this.queuedDeposits = new Set();
    for (const ev of this.events) {
      if (ev.kind === "deposit" && ev.index < consumed) continue;
      const step: L2Step = ev.kind === "deposit" ? { kind: "deposit", index: BigInt(ev.index) } : ev;
      const r = await soft.apply(step, this.ctx);
      if (r.valid) {
        kept.push(ev);
        if (ev.kind === "deposit") this.queuedDeposits.add(ev.index);
      } else if (ev.kind === "voucher") {
        for (const id of ev.receipts) this.setStatus(id, "challenged");
        this.o.log?.(`dropped a pending voucher of ${ev.payer}: ${r.reason}`);
      }
    }
    this.events = kept;
    this.soft = soft;
  }

  /** Start over from L1 data alone: every live batch's calldata, replayed, plus deposits. */
  rebuild(): Promise<void> {
    return this.exclusive(() => this.rebuildNow());
  }

  private async rebuildNow(): Promise<void> {
    const r = this.o.reader;
    const pendingEvents = this.events.filter((e) => e.kind !== "deposit");
    this.live = [];
    this.rejected = new Set();
    this.blockedBy = undefined;
    this.confirmed = new L2State();
    this.soft = new L2State();
    this.events = [];
    this.queuedDeposits = new Set();
    this.deposits = [];
    const [count, depCount] = await Promise.all([r.batchCount(), r.depositCount()]);
    for (let i = 0; i < depCount; i++) this.deposits.push(await r.deposit(i));
    this.scanned = 0;
    for (let i = 0; i < count; i++) {
      const rec = await r.batch(i);
      if (rec.status === "rejected") {
        this.rejected.add(i);
        this.scanned = i + 1;
        continue;
      }
      await this.adoptForeign(rec);
      if (this.blockedBy) break;
      this.scanned = i + 1;
    }
    this.soft = this.confirmed.clone();
    this.events = pendingEvents;
    await this.rebaseSoft();
    this.synced = false;
    await this.syncNow();
  }

  /** After a cold start, per-payment receipts are gone; each voucher op becomes one aggregate receipt. */
  private restoreReceipts(lb: LiveBatch): void {
    const prevState = this.live.length > 1 ? this.live[this.live.length - 2]!.state : new L2State();
    for (const op of lb.ops) {
      if (op.kind !== "voucher") continue;
      const before = prevState.channel(op.payer, op.payee);
      const r: Omit<L2Receipt, "signature" | "sequencer" | "status"> = {
        txId: keccak256(`0x${lb.txHash.slice(2)}${lc(op.payer).slice(2)}${lc(op.payee).slice(2)}`),
        payer: op.payer,
        payee: op.payee,
        amountWei: (op.cumulative - before).toString(),
        cumulativeWei: op.cumulative.toString(),
        memo: `batch ${lb.record.index} (rebuilt from L1: every payment of the pair since the previous batch)`,
        sequencedAt: lb.record.postedAt,
        batchIndex: lb.record.index,
      };
      if (!this.receipts.has(r.txId)) this.store({ ...r, status: "posted", rollup: this.domain.rollup, chainId: this.domain.chainId });
    }
  }

  private async ensureSynced(): Promise<void> {
    if (!this.synced) await this.syncNow();
  }

  // ---------------------------------------------------------------- admission

  /** The pending voucher total of a pair: what the next voucher must add to. */
  channel(payer: Address, payee: Address): bigint {
    return this.soft.channel(payer, payee);
  }

  nonce(account: Address): bigint {
    return this.soft.account(account).nonce;
  }

  /** Admit one payment. Returns the sequencer-signed receipt. */
  pay(input: { payer: Address; payee: Address; amountWei: bigint; cumulativeWei: bigint; memo: string; sig: Hex }): Promise<L2Receipt> {
    return this.exclusive(async () => {
      await this.ensureSynced();
      const payer = getAddress(input.payer);
      const payee = getAddress(input.payee);
      if (input.amountWei <= 0n) throw new L2Rejection(400, "the amount must be positive");
      if (lc(payer) === lc(payee)) throw new L2Rejection(400, "payer and payee are the same account");
      if (input.memo.length > 256) throw new L2Rejection(400, "memo is longer than 256 characters");
      const prev = this.soft.channel(payer, payee);
      if (input.cumulativeWei !== prev + input.amountWei) {
        throw new L2Rejection(409, `the voucher total must be ${prev + input.amountWei} (settled or pending ${prev} + amount)`, { cumulative: prev.toString() });
      }
      const bal = this.soft.account(payer).balance;
      if (bal < input.amountWei) throw new L2Rejection(402, `L2 balance ${bal} wei is below ${input.amountWei} wei: deposit first`);
      const step: L2Step = { kind: "voucher", payer, payee, cumulative: input.cumulativeWei, sig: input.sig };
      const r = await this.soft.apply(step, this.ctx);
      if (!r.valid) throw new L2Rejection(400, r.reason);
      const sequencedAt = Math.floor(Date.now() / 1000);
      const fields = { payer, payee, amount: input.amountWei, cumulative: input.cumulativeWei, memo: input.memo, sequencedAt };
      const txId = receiptTxId(this.domain, fields);
      const receipt = signPaymentReceipt(this.o.key, this.domain, {
        txId,
        payer,
        payee,
        amountWei: input.amountWei.toString(),
        cumulativeWei: input.cumulativeWei.toString(),
        memo: input.memo,
        sequencedAt,
      });
      this.store(receipt);
      // Merge into the previous event only if it is not in a batch on its way to L1.
      const last = this.events.length > this.sealed ? this.events[this.events.length - 1] : undefined;
      if (last?.kind === "voucher" && lc(last.payer) === lc(payer) && lc(last.payee) === lc(payee)) {
        last.cumulative = input.cumulativeWei;
        last.sig = input.sig;
        last.receipts.push(txId);
      } else {
        this.events.push({ kind: "voucher", payer, payee, cumulative: input.cumulativeWei, sig: input.sig, receipts: [txId] });
      }
      return receipt;
    }).then((receipt) => {
      if (this.o.maxPendingPayments && this.pendingPayments() >= this.o.maxPendingPayments) void this.post().catch((e: unknown) => this.o.log?.(`auto-post failed: ${(e as Error).message}`));
      return receipt;
    });
  }

  /** Admit a withdrawal of L2 balance to an L1 address; posts a batch right away when it can. */
  async withdraw(input: { account: Address; recipient: Address; amountWei: bigint; nonce: bigint; sig: Hex }): Promise<{ exitId: string; claimableAt: number; batchIndex?: number }> {
    const account = getAddress(input.account);
    const recipient = getAddress(input.recipient);
    const id = withdrawalId(account, input.nonce);
    await this.exclusive(async () => {
      await this.ensureSynced();
      if (input.amountWei <= 0n) throw new L2Rejection(400, "the amount must be positive");
      const step: L2Step = { kind: "withdraw", account, recipient, amount: input.amountWei, nonce: input.nonce, sig: input.sig };
      const r = await this.soft.apply(step, this.ctx);
      if (!r.valid) throw new L2Rejection(r.reason.includes("over the balance") ? 402 : 400, r.reason);
      this.events.push({ ...step, kind: "withdraw", id });
    });
    if (this.o.writer) {
      await this.post();
      const e = this.exit(`${id}`);
      if (e) return { exitId: e.exitId, claimableAt: e.claimableAt, batchIndex: e.batchIndex };
    }
    const window = await this.o.reader.challengeWindow();
    return { exitId: id, claimableAt: Math.floor(Date.now() / 1000) + (this.o.intervalMs ?? 0) / 1000 + window };
  }

  private store(r: L2Receipt): void {
    this.receipts.set(r.txId, r);
    for (const a of [lc(r.payer), lc(r.payee)]) {
      const list = this.byAddr.get(a) ?? [];
      list.push(r.txId);
      this.byAddr.set(a, list);
    }
  }

  private setStatus(id: Hex, status: L2Receipt["status"], batchIndex?: number): void {
    const r = this.receipts.get(id);
    if (!r) return;
    r.status = status;
    if (batchIndex !== undefined) r.batchIndex = batchIndex;
  }

  // ---------------------------------------------------------------- batching

  pendingPayments(): number {
    return this.events.reduce((n, e) => n + (e.kind === "voucher" ? e.receipts.length : 0), 0);
  }

  pendingEvents(): number {
    return this.events.length;
  }

  /**
   * Turn pending events into batch operations. A payment merges into the pair's earlier
   * voucher op when nothing after that op touched the payer: the payer's balance at that
   * op is then exactly its balance now, so the larger debit passes the same check, and the
   * payee's credit only moves earlier. Otherwise it becomes a new op.
   */
  private plan(): { steps: L2Step[]; events: number; payments: number } {
    const steps: L2Step[] = [];
    const lastPairOp = new Map<string, number>();
    const lastTouch = new Map<string, number>();
    let bytes = 0;
    let used = 0;
    let payments = 0;
    const size = (s: L2Step) => (s.kind === "deposit" ? 41 : s.kind === "voucher" ? 91 : 99) + (s.kind === "deposit" ? 0 : (s.sig.length - 2) / 2);
    for (const ev of this.events) {
      if (ev.kind === "voucher") {
        const pair = `${lc(ev.payer)}|${lc(ev.payee)}`;
        const k = lastPairOp.get(pair);
        if (k !== undefined && lastTouch.get(lc(ev.payer)) === k) {
          steps[k] = { kind: "voucher", payer: ev.payer, payee: ev.payee, cumulative: ev.cumulative, sig: ev.sig };
          used++;
          payments += ev.receipts.length;
          continue;
        }
        const step: L2Step = { kind: "voucher", payer: ev.payer, payee: ev.payee, cumulative: ev.cumulative, sig: ev.sig };
        if (steps.length >= this.maxOps || bytes + size(step) > this.maxBytes) break;
        steps.push(step);
        bytes += size(step);
        lastPairOp.set(pair, steps.length - 1);
        lastTouch.set(lc(ev.payer), steps.length - 1);
        lastTouch.set(lc(ev.payee), steps.length - 1);
        payments += ev.receipts.length;
      } else {
        const step: L2Step = ev.kind === "deposit" ? { kind: "deposit", index: BigInt(ev.index) } : ev;
        if (steps.length >= this.maxOps || bytes + size(step) > this.maxBytes) break;
        steps.push(step);
        bytes += size(step);
        const who = ev.kind === "deposit" ? this.deposits[ev.index]!.account : ev.account;
        lastTouch.set(lc(who), steps.length - 1);
      }
      used++;
    }
    return { steps, events: used, payments };
  }

  /**
   * Build and post one batch of everything pending (up to the limits). Null when nothing
   * is pending. Payments keep being admitted while the batch is on its way to L1: the
   * events it holds are sealed (nothing merges into them) until it is committed.
   */
  post(): Promise<PostedBatch | null> {
    const run = this.postChain.catch(() => {}).then(() => this.postOnce());
    this.postChain = run;
    return run;
  }

  private postChain: Promise<unknown> = Promise.resolve();
  /** events[0..sealed) are in the batch being posted. */
  private sealed = 0;
  private inFlight = false;

  private async postOnce(): Promise<PostedBatch | null> {
    const writer = this.o.writer;
    if (!writer) throw new L2Rejection(503, "this sequencer has no L1 writer: it cannot post batches");
    const prepared = await this.exclusive(async () => {
      await this.syncNow();
      if (this.blockedBy) throw new L2Rejection(503, `batch ${this.blockedBy.index} on L1 does not replay (${this.blockedBy.reason}); waiting for it to be challenged`);
      if (this.events.length === 0) return null;
      const { steps, events, payments } = this.plan();
      if (steps.length === 0) return null;
      const state = this.confirmed.clone();
      const ops: L2Op[] = [];
      for (const s of steps) {
        const r = await state.apply(s, this.ctx);
        if (!r.valid) throw new Error(`internal: planned step no longer applies (${r.reason})`);
        ops.push({ ...s, postRoot: r.root } as L2Op);
      }
      const data = encodeBatch(ops);
      const index = await this.o.reader.batchCount();
      const sig = bytesToHex(pqcSign(this.o.key.secretKey, hexToBytes(batchMessage(this.domain, BigInt(index), this.confirmed.root(), keccak256(data)))));
      this.sealed = events;
      this.inFlight = true;
      return { state, ops, data, index, sig, events, payments };
    });
    if (!prepared) return null;
    const { state, ops, data, index, events, payments } = prepared;
    let tx: TxRef;
    try {
      tx = await writer.submitBatch(data, this.publicKey, prepared.sig);
    } catch (e) {
      await this.exclusive(async () => {
        this.sealed = 0;
        this.inFlight = false;
      });
      throw e;
    }
    return this.exclusive(async () => {
      this.inFlight = false;
      this.sealed = 0;
      const rec = await this.o.reader.batch(index);
      if (lc(rec.stateRoot) !== lc(state.root())) throw new Error(`batch ${index} on L1 has root ${rec.stateRoot}, expected ${state.root()}`);
      const included = this.events.slice(0, events);
      this.events = this.events.slice(events);
      for (const ev of included) {
        if (ev.kind === "voucher") for (const id of ev.receipts) this.setStatus(id, "posted", index);
        if (ev.kind === "deposit") this.queuedDeposits.delete(ev.index);
      }
      const lb = this.record(rec, ops, state, tx.hash as Hex, true, tx.gasUsed !== undefined ? BigInt(tx.gasUsed) : undefined, tx.feeUqor !== undefined ? tx.feeUqor * 1_000_000_000_000n : undefined, payments);
      this.live.push(lb);
      this.confirmed = state;
      this.scanned = index + 1;
      const posted: PostedBatch = { index, tx, ops: ops.length, payments, dataBytes: (data.length - 2) / 2, stateRoot: state.root() };
      this.lastPost = posted;
      this.o.log?.(`batch ${index}: ${ops.length} ops settle ${payments} payments, ${posted.dataBytes} bytes  ${tx.url ?? tx.hash}`);
      return posted;
    });
  }

  /** Post until nothing is pending. */
  async flush(): Promise<PostedBatch[]> {
    const out: PostedBatch[] = [];
    for (let i = 0; i < 50; i++) {
      const p = await this.post();
      if (!p) break;
      out.push(p);
    }
    return out;
  }

  start(): void {
    if (!this.o.intervalMs || this.timer) return;
    this.timer = setInterval(() => {
      if (this.events.length === 0) return;
      void this.post().catch((e: unknown) => this.o.log?.(`auto-post failed: ${(e as Error).message}`));
    }, this.o.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  // ---------------------------------------------------------------- reads

  private async finalIndex(): Promise<number> {
    const now = await this.o.reader.time();
    let f = -1;
    for (const b of this.live) if (now >= b.record.finalAt) f = b.record.index;
    return f;
  }

  async balance(addr: Address): Promise<{ pending: bigint; finalized: bigint }> {
    await this.exclusive(() => this.ensureSynced());
    const f = await this.finalIndex();
    const finalState = [...this.live].reverse().find((b) => b.record.index <= f)?.state;
    return { pending: this.soft.account(addr).balance, finalized: finalState?.account(addr).balance ?? 0n };
  }

  async receipt(txId: Hex): Promise<L2Receipt | undefined> {
    await this.warm();
    const r = this.receipts.get(txId);
    if (r) await this.refreshStatus([r]);
    return r;
  }

  async receiptsOf(addr: Address, limit = 50): Promise<L2Receipt[]> {
    await this.warm();
    const ids = this.byAddr.get(lc(addr)) ?? [];
    const out = ids.slice(-limit).reverse().map((id) => this.receipts.get(id)!).filter(Boolean);
    await this.refreshStatus(out);
    return out;
  }

  private async refreshStatus(rs: L2Receipt[]): Promise<void> {
    if (!rs.some((r) => r.status === "posted")) return;
    const f = await this.finalIndex();
    for (const r of rs) if (r.status === "posted" && r.batchIndex !== undefined && r.batchIndex <= f && !this.rejected.has(r.batchIndex)) r.status = "final";
  }

  async batches(limit = 20): Promise<L2Batch[]> {
    await this.warm();
    const now = await this.o.reader.time();
    const count = await this.o.reader.batchCount();
    const out: L2Batch[] = [];
    for (let i = count - 1; i >= 0 && out.length < limit; i--) {
      const lb = this.live.find((b) => b.record.index === i);
      if (lb) {
        out.push({
          index: i,
          stateRoot: lb.record.stateRoot,
          txCount: lb.record.opCount,
          postedTx: lb.txHash,
          postedAt: lb.record.postedAt,
          finalAt: lb.record.finalAt,
          status: now >= lb.record.finalAt ? "final" : "pending",
          ...(lb.payments !== undefined ? { payments: lb.payments } : {}),
          vouchers: lb.vouchers,
          dataBytes: (encodeBatch(lb.ops).length - 2) / 2,
          sequencer: lb.record.sequencer,
          ...(lb.gasUsed !== undefined ? { gasUsed: lb.gasUsed.toString() } : {}),
          ...(lb.feeWei !== undefined ? { feeWei: lb.feeWei.toString() } : {}),
          ...(this.o.reader.kind === "testnet" ? { url: `https://explore.qore.network/tx/${lb.txHash}` } : {}),
        });
        continue;
      }
      const rec = await this.o.reader.batch(i);
      let postedTx: Hex = "0x";
      try {
        postedTx = (await this.o.reader.batchData(i)).txHash;
      } catch {
        // unreadable
      }
      out.push({
        index: i,
        stateRoot: rec.stateRoot,
        txCount: rec.opCount,
        postedTx,
        postedAt: rec.postedAt,
        finalAt: rec.finalAt,
        status: rec.status === "rejected" ? "rejected" : now >= rec.finalAt ? "final" : "pending",
        sequencer: rec.sequencer,
        ...(this.o.reader.kind === "testnet" && postedTx !== "0x" ? { url: `https://explore.qore.network/tx/${postedTx}` } : {}),
      });
    }
    return out;
  }

  /** A withdrawal's claim data, by exit id ("<batch>:<index>") or by its L2 id. */
  exit(exitId: string): ExitInfo | undefined {
    let lb: LiveBatch | undefined;
    let wi: number | undefined;
    const m = /^(\d+):(\d+)$/.exec(exitId);
    if (m) {
      lb = this.live.find((b) => b.record.index === Number(m[1]));
      wi = Number(m[2]);
    } else {
      for (const b of this.live) {
        const i = b.exits.get(exitId as Hex);
        if (i !== undefined) {
          lb = b;
          wi = i;
        }
      }
    }
    if (!lb || wi === undefined) return undefined;
    const w = lb.withdrawals[wi];
    if (!w) return undefined;
    return {
      exitId: `${lb.record.index}:${wi}`,
      batchIndex: lb.record.index,
      withdrawalIndex: wi,
      account: w.account,
      recipient: w.recipient,
      amountWei: w.amount.toString(),
      nonce: w.nonce.toString(),
      proof: withdrawalProof(lb.withdrawals, wi),
      claimableAt: lb.record.finalAt,
      final: Math.floor(Date.now() / 1000) >= lb.record.finalAt,
    };
  }

  async exitWithStatus(exitId: string): Promise<ExitInfo | undefined> {
    await this.warm();
    const e = this.exit(exitId);
    if (!e) return undefined;
    return { ...e, claimed: await this.o.reader.claimed(e.batchIndex, e.withdrawalIndex) };
  }

  /**
   * Read answers (receipts, batches, exits) need the batches read back from L1 first: a fresh
   * process (a Vercel cold start) has none until its first sync. Cheap once synced (no lock).
   */
  async warm(): Promise<void> {
    if (!this.synced) await this.exclusive(() => this.ensureSynced());
  }

  /** Every exit of an account (for wallets). In a fresh process, sync first (the API's syncIfStale). */
  exitsOf(account: Address): ExitInfo[] {
    const out: ExitInfo[] = [];
    for (const b of this.live) for (const w of b.withdrawals) if (lc(w.account) === lc(account) || lc(w.recipient) === lc(account)) out.push(this.exit(`${b.record.index}:${w.index}`)!);
    return out;
  }

  status() {
    return {
      rollup: this.domain.rollup,
      chainId: this.domain.chainId,
      sequencerId: this.id,
      l1: this.o.reader.kind,
      liveBatches: this.live.length,
      tip: this.live.at(-1)?.record.index ?? null,
      stateRoot: this.confirmed.root(),
      pendingEvents: this.events.length,
      pendingPayments: this.pendingPayments(),
      receipts: this.receipts.size,
      deposits: this.deposits.length,
      ...(this.blockedBy ? { blockedBy: this.blockedBy } : {}),
      ...(this.lastPost ? { lastPost: { index: this.lastPost.index, tx: this.lastPost.tx.url ?? this.lastPost.tx.hash, payments: this.lastPost.payments } } : {}),
    };
  }

  /** The withdrawal message an account signs (for clients that do not use l2Client). */
  withdrawMessage(account: Address, recipient: Address, amount: bigint, nonce: bigint): Hex {
    return withdrawMessage(this.domain, account, recipient, amount, nonce);
  }

  /** A step of the confirmed state, for tests. */
  confirmedState(): L2State {
    return this.confirmed.clone();
  }
}

export { stepOf };
