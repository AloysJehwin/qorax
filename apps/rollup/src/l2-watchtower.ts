/**
 * The QoreAgent L2 watchtower.
 *
 * It trusts no sequencer and shares no state with one: it is built from an
 * `AgentRollupReader` (L1 reads only) and, optionally, its own writer to challenge. For
 * every batch L1 lists, in order, it:
 *
 * 1. reads the batch data back from the calldata of the transaction that posted it, and
 *    checks it against the batch's stored data hash;
 * 2. re-executes every operation from its own copy of the parent state, with the same
 *    rules as AgentRollup (registered ML-DSA-87 keys, voucher totals, balances, nonces);
 * 3. compares the state root the batch published after each operation.
 *
 * On the first invalid operation or wrong root it holds the sparse-Merkle witnesses the
 * contract needs, and, if it has a challenger key and the batch is inside its window,
 * sends `challenge(index, data, opIndex, witnesses)`: the contract re-executes that one
 * step (pqcVerify included) and, if the fraud is real, rejects the batch and every later
 * one and pays the watchtower half the sequencer's bond.
 */
import { keccak256, type Hex } from "viem";
import { L2State, decodeBatch, replayBatch, type L2Deposit, type StepContext } from "@qorax/core";
import { chainVerifier, type AgentRollupReader, type AgentRollupWriter, type Verifier } from "./agent-l1.ts";
import { L1Refusal, type TxRef } from "./l1.ts";

export type L2Verdict = "valid" | "fraud" | "rejected" | "data-mismatch" | "unreadable";

export interface L2BatchReport {
  index: number;
  verdict: L2Verdict;
  ops: number;
  publishedRoot: Hex;
  /** For fraud: the first bad step and why. */
  opIndex?: number;
  reason?: string;
  invalidOp?: boolean;
  honestRoot?: Hex;
  challenge?: { tx?: TxRef; refused?: string; skipped?: string };
  ms: number;
}

export interface L2WatchtowerOptions {
  reader: AgentRollupReader;
  challenger?: AgentRollupWriter;
  verify?: Verifier;
  log?: (line: string) => void;
}

export class L2Watchtower {
  private readonly verify: Verifier;
  /** index -> state after the batch, for batches already verified. */
  private readonly verified = new Map<number, { root: Hex; state: L2State }>();
  private readonly challenged = new Set<number>();

  constructor(private readonly o: L2WatchtowerOptions) {
    this.verify = o.verify ?? chainVerifier(o.reader);
  }

  async scan(): Promise<L2BatchReport[]> {
    const r = this.o.reader;
    const [count, depCount] = await Promise.all([r.batchCount(), r.depositCount()]);
    const deposits: L2Deposit[] = [];
    for (let i = 0; i < depCount; i++) deposits.push(await r.deposit(i));
    const ctx: StepContext = { domain: r.domain, deposit: (i) => deposits[Number(i)], verify: this.verify };
    const now = await r.time();
    const reports: L2BatchReport[] = [];
    let state = new L2State();
    for (let i = 0; i < count; i++) {
      const t0 = Date.now();
      const rec = await r.batch(i);
      if (rec.status === "rejected") {
        reports.push({ index: i, verdict: "rejected", ops: rec.opCount, publishedRoot: rec.stateRoot, ms: 0 });
        continue;
      }
      const cached = this.verified.get(i);
      if (cached && cached.root === rec.stateRoot) {
        state = cached.state;
        reports.push({ index: i, verdict: "valid", ops: rec.opCount, publishedRoot: rec.stateRoot, ms: 0, reason: "verified earlier" });
        continue;
      }
      let data: Hex;
      try {
        data = (await r.batchData(i)).data;
      } catch (e) {
        reports.push({ index: i, verdict: "unreadable", ops: rec.opCount, publishedRoot: rec.stateRoot, reason: (e as Error).message, ms: Date.now() - t0 });
        break;
      }
      if (keccak256(data) !== rec.dataHash) {
        reports.push({ index: i, verdict: "data-mismatch", ops: rec.opCount, publishedRoot: rec.stateRoot, ms: Date.now() - t0 });
        break;
      }
      const replay = await replayBatch(state, decodeBatch(data), ctx);
      if (replay.ok) {
        this.verified.set(i, { root: rec.stateRoot, state: replay.state });
        state = replay.state;
        reports.push({ index: i, verdict: "valid", ops: rec.opCount, publishedRoot: rec.stateRoot, ms: Date.now() - t0 });
        continue;
      }
      const rep: L2BatchReport = {
        index: i,
        verdict: "fraud",
        ops: rec.opCount,
        publishedRoot: rec.stateRoot,
        opIndex: replay.opIndex,
        reason: replay.reason,
        invalidOp: replay.invalid,
        ...(replay.honestRoot ? { honestRoot: replay.honestRoot } : {}),
        ms: 0,
      };
      if (now >= rec.finalAt) rep.challenge = { skipped: "past its challenge window" };
      else if (!this.o.challenger) rep.challenge = { skipped: "report-only (no challenger key)" };
      else if (this.challenged.has(i)) rep.challenge = { skipped: "already challenged" };
      else {
        this.challenged.add(i);
        try {
          rep.challenge = { tx: await this.o.challenger.challenge(i, data, replay.opIndex, replay.witnesses) };
        } catch (e) {
          rep.challenge = { refused: e instanceof L1Refusal ? e.reason : (e as Error).message };
          this.challenged.delete(i);
        }
      }
      rep.ms = Date.now() - t0;
      reports.push(rep);
      // Every later batch builds on this one: the contract rejects them with it.
      break;
    }
    for (const rep of reports) this.o.log?.(line(rep));
    return reports;
  }
}

function line(r: L2BatchReport): string {
  const head = `batch ${r.index} (${r.ops} ops): ${r.verdict.toUpperCase()}`;
  if (r.verdict === "valid") return `${head}, root ${r.publishedRoot.slice(0, 14)}… ${r.reason ? `(${r.reason})` : "re-executed from L1 calldata"}`;
  if (r.verdict !== "fraud") return `${head}${r.reason ? `: ${r.reason}` : ""}`;
  const c = r.challenge;
  const what = c?.tx ? `challenged: ${c.tx.url ?? c.tx.hash}` : c?.refused ? `challenge refused: ${c.refused}` : `not challenged: ${c?.skipped}`;
  return `${head}: step ${r.opIndex} ${r.invalidOp ? "is invalid" : "has a wrong root"} (${r.reason}); ${what}`;
}
