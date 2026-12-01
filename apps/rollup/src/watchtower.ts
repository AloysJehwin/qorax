/**
 * The independent watchtower.
 *
 * It trusts no sequencer and shares no state with one: it is built from a `RollupReader`
 * (L1 reads only) and, optionally, its own `RollupWriter` to challenge. For every batch
 * L1 lists, in order, it:
 *
 * 1. reads back the inbox entries the batch consumed from L1 data (the posting
 *    transactions and deposit events);
 * 2. checks them against the batch's own `data_hash` (the inbox range commitment), so a
 *    node cannot feed it different data;
 * 3. replays them with the qledger-v1 executor from its own copy of the parent state;
 * 4. compares the state root and withdrawals root the batch published.
 *
 * On a mismatch it builds the QLFP fraud proof, decides it locally exactly as the chain
 * does (`checkQledgerFraud`), and, if it holds a challenger key and the batch is still
 * inside its challenge window, sends `challengeBatch`.
 */
import {
  EMPTY_INBOX_ACC,
  QledgerLedger,
  buildQledgerFraudProof,
  bytesToHex,
  checkQledgerFraud,
  executeQledger,
  qledgerEmptyRoot,
  type BatchView,
} from "@qorechain/rdk";
import { entriesMatchBatch } from "./entries.ts";
import { L1Refusal, isFinal, isRejected, type PastChallenge, type PastSubmission, type RollupReader, type RollupWriter, type TxRef } from "./l1.ts";

export type Verdict = "valid" | "fraud" | "data-mismatch" | "wrong-parent" | "unreadable";

export interface BatchReport {
  batchIndex: number;
  status: string;
  entries: number;
  verdict: Verdict;
  publishedRoot: string;
  honestRoot?: string;
  /** The local decision of the fraud proof, made exactly as the chain makes it. */
  proofDecides?: boolean;
  proofBytes?: number;
  challenge?: { tx?: TxRef; refused?: string; skipped?: string };
  ms: number;
  detail?: string;
}

export interface WatchtowerOptions {
  chainId: string;
  rollupId: string;
  reader: RollupReader;
  /** The watchtower's own key; without it the tower only reports. */
  challenger?: RollupWriter;
  log?: (line: string) => void;
}

interface Verified {
  stateRoot: string;
  dataHash: string;
  ledger: QledgerLedger;
  accTo: Uint8Array;
  entries: number;
  inboxEnd: number;
}

/** The verdict on a batch submission found in L1 history (including rejected ones). */
export interface HistoryReport {
  submission: PastSubmission;
  verdict: Verdict | "live" | "no-parent";
  honestRoot?: string;
  proofDecides?: boolean;
  proofBytes?: number;
  /** The challenge the chain upheld against this submission, if any. */
  upheldOnChain?: PastChallenge;
  detail?: string;
}

const norm = (h: string) => h.replace(/^0x/, "").toLowerCase();

export class Watchtower {
  private readonly verified = new Map<number, Verified>();
  private readonly challenged = new Set<string>();

  constructor(private readonly o: WatchtowerOptions) {}

  /** Check every listed batch; challenge the first fraudulent one if possible. */
  async scan(): Promise<BatchReport[]> {
    const env = { chainId: this.o.chainId, rollupId: this.o.rollupId };
    const batches = (await this.o.reader.listBatches(this.o.rollupId)).filter((b) => !isRejected(b)).sort((a, b) => a.batchIndex - b.batchIndex);
    const reports: BatchReport[] = [];
    let ledger = new QledgerLedger();
    let root = qledgerEmptyRoot();
    let acc: Uint8Array = EMPTY_INBOX_ACC;
    for (const b of batches) {
      const t0 = Date.now();
      const cached = this.verified.get(b.batchIndex);
      if (cached && cached.stateRoot === norm(b.stateRoot) && cached.dataHash === norm(b.dataHash)) {
        ledger = cached.ledger;
        root = ledger.root();
        acc = cached.accTo;
        reports.push(this.report(b, "valid", cached.entries, t0, { honestRoot: cached.stateRoot, detail: "cached" }));
        continue;
      }
      if (norm(b.prevStateRoot) !== bytesToHex(root)) {
        reports.push(this.report(b, "wrong-parent", 0, t0, { detail: "prev_state_root is not the replayed state" }));
        break;
      }
      let entries;
      try {
        entries = await this.o.reader.readEntries(this.o.rollupId, b.inboxStart, b.inboxEnd);
      } catch (e) {
        reports.push(this.report(b, "unreadable", 0, t0, { detail: (e as Error).message }));
        break;
      }
      const match = entriesMatchBatch(this.o.chainId, this.o.rollupId, acc, entries, b);
      if (!match.ok) {
        reports.push(this.report(b, "data-mismatch", entries.length, t0, { detail: "entries do not hash to the batch's data_hash" }));
        break;
      }
      const next = ledger.clone();
      const honest = executeQledger(env, next, entries);
      const okState = bytesToHex(honest.stateRoot) === norm(b.stateRoot);
      const okW = bytesToHex(honest.withdrawalsRoot) === norm(b.withdrawalsRoot ?? "");
      if (okState && okW) {
        this.verified.set(b.batchIndex, { stateRoot: norm(b.stateRoot), dataHash: norm(b.dataHash), ledger: next, accTo: match.accTo, entries: entries.length, inboxEnd: b.inboxEnd });
        reports.push(this.report(b, "valid", entries.length, t0, { honestRoot: bytesToHex(honest.stateRoot) }));
        ledger = next;
        root = next.root();
        acc = match.accTo;
        continue;
      }
      // Fraud: build the proof from OUR parent state and decide it as the chain would.
      const { proof } = buildQledgerFraudProof(env, ledger, acc, entries);
      const claim = {
        inboxStart: b.inboxStart,
        inboxEnd: b.inboxEnd,
        dataHash: b.dataHash,
        prevStateRoot: b.prevStateRoot,
        stateRoot: b.stateRoot,
        withdrawalsRoot: b.withdrawalsRoot ?? "",
      };
      const proofDecides = checkQledgerFraud(env, claim, proof);
      const r = this.report(b, "fraud", entries.length, t0, { honestRoot: bytesToHex(honest.stateRoot), proofDecides, proofBytes: proof.length });
      r.challenge = await this.challenge(b, proof, proofDecides);
      r.ms = Date.now() - t0;
      reports.push(r);
      // Later batches are built on this one; the chain rejects them with it.
      break;
    }
    for (const r of reports) this.o.log?.(line(r));
    return reports;
  }

  /**
   * Re-judge every batch submission in L1 history, including the ones the chain later
   * rejected (which the batch list no longer shows): replay its inbox range from L1 data
   * on the verified parent state and decide the fraud proof exactly as the chain does.
   * Read-only; needs a reader with `pastSubmissions` (the real chain).
   */
  async auditHistory(): Promise<HistoryReport[]> {
    const r = this.o.reader;
    if (!r.pastSubmissions) throw new Error("this reader has no L1 history");
    await this.scan();
    const env = { chainId: this.o.chainId, rollupId: this.o.rollupId };
    const live = new Map((await r.listBatches(this.o.rollupId)).filter((b) => !isRejected(b)).map((b) => [b.batchIndex, norm(b.stateRoot)]));
    const subs = await r.pastSubmissions(this.o.rollupId);
    const challenges = (await r.pastChallenges?.(this.o.rollupId)) ?? [];
    const out: HistoryReport[] = [];
    for (const [i, sub] of subs.entries()) {
      if (live.get(sub.batchIndex) === sub.stateRoot) {
        out.push({ submission: sub, verdict: "live" });
        continue;
      }
      const parent = sub.batchIndex === 0 ? { ledger: new QledgerLedger(), accTo: EMPTY_INBOX_ACC, inboxEnd: 0 } : this.verified.get(sub.batchIndex - 1);
      if (!parent) {
        out.push({ submission: sub, verdict: "no-parent", detail: `batch ${sub.batchIndex - 1} is not verified` });
        continue;
      }
      const nextSame = subs.slice(i + 1).find((x) => x.batchIndex === sub.batchIndex);
      const upheldOnChain = challenges.find((c) => c.batchIndex === sub.batchIndex && c.height >= sub.height && (!nextSame || c.height <= nextSame.height));
      if (sub.prevStateRoot !== bytesToHex(parent.ledger.root())) {
        out.push({ submission: sub, verdict: "wrong-parent", upheldOnChain });
        continue;
      }
      let entries;
      try {
        entries = await r.readEntries(this.o.rollupId, parent.inboxEnd, sub.inboxEnd);
      } catch (e) {
        out.push({ submission: sub, verdict: "unreadable", detail: (e as Error).message, upheldOnChain });
        continue;
      }
      const claim = { inboxStart: parent.inboxEnd, inboxEnd: sub.inboxEnd, dataHash: sub.dataHash, prevStateRoot: sub.prevStateRoot, stateRoot: sub.stateRoot, withdrawalsRoot: sub.withdrawalsRoot };
      if (!entriesMatchBatch(this.o.chainId, this.o.rollupId, parent.accTo, entries, claim).ok) {
        out.push({ submission: sub, verdict: "data-mismatch", upheldOnChain });
        continue;
      }
      const next = parent.ledger.clone();
      const honest = executeQledger(env, next, entries);
      const fraud = bytesToHex(honest.stateRoot) !== sub.stateRoot || bytesToHex(honest.withdrawalsRoot) !== sub.withdrawalsRoot;
      if (!fraud) {
        out.push({ submission: sub, verdict: "valid", honestRoot: bytesToHex(honest.stateRoot), upheldOnChain });
        continue;
      }
      const { proof } = buildQledgerFraudProof(env, parent.ledger, parent.accTo, entries);
      out.push({
        submission: sub,
        verdict: "fraud",
        honestRoot: bytesToHex(honest.stateRoot),
        proofDecides: checkQledgerFraud(env, claim, proof),
        proofBytes: proof.length,
        upheldOnChain,
      });
    }
    return out;
  }

  private async challenge(b: BatchView, proof: Uint8Array, decides: boolean): Promise<BatchReport["challenge"]> {
    if (!decides) return { skipped: "the local check does not uphold the proof" };
    if (isFinal(b)) return { skipped: "batch already final: outside its challenge window" };
    if (!this.o.challenger) return { skipped: "report-only mode (no challenger key)" };
    const key = `${b.batchIndex}:${norm(b.stateRoot)}`;
    if (this.challenged.has(key)) return { skipped: "already challenged" };
    this.challenged.add(key);
    try {
      return { tx: await this.o.challenger.challengeBatch(this.o.rollupId, BigInt(b.batchIndex), proof) };
    } catch (e) {
      return e instanceof L1Refusal ? { refused: e.reason, tx: e.tx } : { refused: (e as Error).message };
    }
  }

  private report(b: BatchView, verdict: Verdict, entries: number, t0: number, extra: Partial<BatchReport> = {}): BatchReport {
    return { batchIndex: b.batchIndex, status: b.status, entries, verdict, publishedRoot: norm(b.stateRoot), ms: Date.now() - t0, ...extra };
  }
}

function line(r: BatchReport): string {
  const head = `batch ${r.batchIndex} (${r.status}, ${r.entries} entries): ${r.verdict.toUpperCase()}`;
  if (r.verdict === "valid") return `${head}, root ${r.publishedRoot.slice(0, 16)}… ${r.detail === "cached" ? "(verified earlier)" : "replayed from L1 data"}`;
  if (r.verdict !== "fraud") return `${head}: ${r.detail ?? ""}`;
  const c = r.challenge;
  const what = c?.tx && !c.refused ? `challenged in ${c.tx.hash}` : c?.refused ? `challenge refused: ${c.refused}` : `not challenged: ${c?.skipped}`;
  return `${head}: published …${r.publishedRoot.slice(-12)}, honest …${r.honestRoot?.slice(-12)}; fraud proof (${r.proofBytes} bytes) upheld locally: ${r.proofDecides}; ${what}`;
}
