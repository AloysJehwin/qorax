/**
 * The accounting rule that keeps TaskEscrow budgets (L1) and rollup balances (L2) from
 * counting the same money or the same charge twice.
 *
 * 1. ONE VENUE PER TASK. A task is opened either in TaskEscrow ("escrow") or on the
 *    rollup ("rollup"), and the venue never changes. An escrow task's money is the
 *    budget deposited in TaskEscrow; a rollup task's money is what was deposited into the
 *    rollup for its payer account. No amount is in both.
 * 2. RECEIPTS ARE VENUE-BOUND. The gateway signs escrow receipts over "Qorax:receipt:v1"
 *    (EVM chain id + escrow address) and rollup receipts over "Qorax:l2charge:v1" (chain
 *    id + rollup id). A receipt only verifies in its own venue (charges.ts).
 * 3. A RECEIPT ID IS SETTLED ONCE, ACROSS BOTH. This book holds one link per receipt id,
 *    whatever the venue; a second reservation is refused. The sequencer also asks
 *    TaskEscrow whether the id is already settled on L1 (`receiptSettled`).
 * 4. L2 SPEND NEVER EXCEEDS L2 FUNDS. A rollup charge is reserved only if
 *    spent + withdrawn + amount <= deposited for that task, before anything is posted.
 * 5. WITHDRAWALS ARE COUNTED ONCE. Money leaving L2 moves from "requested" (posted) to
 *    "pending" (in a batch) to "final" (challenge window over) to "paid" (executed on L1).
 *    It counts as L1 money only once paid. A rejected batch puts its charges and
 *    withdrawals back to "posted": the inbox rolls back and the next batch re-includes
 *    them, so nothing is lost or counted twice.
 */
export type Venue = "escrow" | "rollup";

export class AccountingError extends Error {}

export interface TaskTerms {
  taskId: string;
  venue: Venue;
  perCallUqor: bigint;
  /** Escrow: the TaskEscrow budget. Rollup: informational cap; the real limit is what was deposited. */
  budgetUqor: bigint;
  /** Allowed providers: L2 account ids (hex) for the rollup, 0x addresses for TaskEscrow. */
  providers: string[];
  /** Rollup venue: the L2 account that pays this task's charges. */
  payerAccount?: string;
}

export type LinkStatus = "reserved" | "posted" | "batched" | "final";

/** The explicit mapping from a gateway receipt to the payment that settles it. */
export interface ChargeLink {
  taskId: string;
  receiptId: string;
  venue: Venue;
  provider: string;
  amountUqor: bigint;
  status: LinkStatus;
  /** Rollup: SHA-256 of the posted qledger-v1 transaction (the chain's data_hash). */
  l2TxId?: string;
  /** Rollup: inbox sequence of the post. */
  inboxSequence?: number;
  /** L1 transaction that carried it (the post, or the TaskEscrow charge). */
  l1Tx?: string;
  /** Rollup: the batch that settled it. */
  batchIndex?: number;
}

export type WithdrawalStatus = "requested" | "pending" | "final" | "paid";

export interface WithdrawalRecord {
  taskId: string;
  /** L2 tx id of the withdraw transaction. */
  l2TxId: string;
  from: string;
  recipient: string;
  amountUqor: bigint;
  status: WithdrawalStatus;
  batchIndex?: number;
  /** Global withdrawal index in the rollup, once batched. */
  withdrawalIndex?: bigint;
  l1Tx?: string;
}

interface TaskState {
  terms: TaskTerms;
  depositedUqor: bigint;
  spentUqor: bigint;
  /** Withdrawals out of the payer account (refunds of unused budget). */
  payerWithdrawnUqor: bigint;
}

export class Accounting {
  private readonly tasks = new Map<string, TaskState>();
  private readonly links = new Map<string, ChargeLink>();
  private readonly withdrawals = new Map<string, WithdrawalRecord>();

  openTask(terms: TaskTerms): void {
    const id = norm(terms.taskId);
    const existing = this.tasks.get(id);
    if (existing) {
      if (existing.terms.venue !== terms.venue) {
        throw new AccountingError(`task ${id} is already open in ${existing.terms.venue}: a task has one venue for life`);
      }
      throw new AccountingError(`task ${id} is already open`);
    }
    if (terms.venue === "rollup" && !terms.payerAccount) throw new AccountingError("a rollup task needs its L2 payer account");
    this.tasks.set(id, {
      terms: { ...terms, taskId: id, providers: terms.providers.map(norm), payerAccount: terms.payerAccount && norm(terms.payerAccount) },
      depositedUqor: 0n,
      spentUqor: 0n,
      payerWithdrawnUqor: 0n,
    });
  }

  task(taskId: string): Readonly<TaskState> | undefined {
    return this.tasks.get(norm(taskId));
  }

  /** A confirmed L1 deposit into the rollup for a rollup task's payer account. */
  recordDeposit(taskId: string, amountUqor: bigint): void {
    const t = this.mustTask(taskId);
    if (t.terms.venue !== "rollup") throw new AccountingError(`task ${t.terms.taskId} settles in TaskEscrow: a rollup deposit would count its money twice`);
    if (amountUqor <= 0n) throw new AccountingError("deposit must be positive");
    t.depositedUqor += amountUqor;
  }

  /** What a rollup task can still spend on L2. */
  availableUqor(taskId: string): bigint {
    const t = this.mustTask(taskId);
    if (t.terms.venue === "escrow") return t.terms.budgetUqor - t.spentUqor;
    return t.depositedUqor - t.spentUqor - t.payerWithdrawnUqor;
  }

  /** Reserve a charge before paying it. Throws if it would break a rule. */
  reserve(input: { taskId: string; receiptId: string; venue: Venue; provider: string; amountUqor: bigint }): ChargeLink {
    const t = this.mustTask(input.taskId);
    const rid = norm(input.receiptId);
    const prior = this.links.get(rid);
    if (prior) throw new AccountingError(`receipt ${rid} is already charged (${prior.venue}, ${prior.status})`);
    if (t.terms.venue !== input.venue) {
      throw new AccountingError(`task ${t.terms.taskId} settles in ${t.terms.venue}, not ${input.venue}`);
    }
    if (!t.terms.providers.includes(norm(input.provider))) throw new AccountingError(`provider ${input.provider} is not approved for this task`);
    if (input.amountUqor <= 0n) throw new AccountingError("amount must be positive");
    if (input.amountUqor > t.terms.perCallUqor) throw new AccountingError(`amount ${input.amountUqor} over the per-call cap ${t.terms.perCallUqor}`);
    if (input.amountUqor > this.availableUqor(input.taskId)) {
      throw new AccountingError(`amount ${input.amountUqor} over what the task has left (${this.availableUqor(input.taskId)})`);
    }
    t.spentUqor += input.amountUqor;
    const link: ChargeLink = { taskId: t.terms.taskId, receiptId: rid, venue: input.venue, provider: norm(input.provider), amountUqor: input.amountUqor, status: "reserved" };
    this.links.set(rid, link);
    return link;
  }

  /** Undo a reservation whose payment never reached L1 (refused before posting). */
  release(receiptId: string): void {
    const l = this.links.get(norm(receiptId));
    if (!l) return;
    if (l.status !== "reserved") throw new AccountingError(`receipt ${receiptId} is already ${l.status}: it can no longer be released`);
    this.mustTask(l.taskId).spentUqor -= l.amountUqor;
    this.links.delete(norm(receiptId));
  }

  /** The payment is on L1 (posted to the inbox, or charged in TaskEscrow). */
  markPosted(receiptId: string, p: { l2TxId?: string; inboxSequence?: number; l1Tx: string }): ChargeLink {
    const l = this.mustLink(receiptId);
    Object.assign(l, p, { status: "posted" as const });
    return l;
  }

  link(receiptId: string): ChargeLink | undefined {
    return this.links.get(norm(receiptId));
  }

  linkByL2Tx(l2TxId: string): ChargeLink | undefined {
    for (const l of this.links.values()) if (l.l2TxId === norm(l2TxId)) return l;
    return undefined;
  }

  allLinks(): ChargeLink[] {
    return [...this.links.values()];
  }

  /** A withdraw transaction was posted for a task's payer account (unused budget going back to L1). */
  requestWithdrawal(w: Omit<WithdrawalRecord, "status">): void {
    const t = this.mustTask(w.taskId);
    if (t.terms.venue !== "rollup") throw new AccountingError("only rollup tasks withdraw from L2");
    if (norm(w.from) === t.terms.payerAccount) {
      if (w.amountUqor > this.availableUqor(w.taskId)) throw new AccountingError("withdrawal over what the payer account has left");
      t.payerWithdrawnUqor += w.amountUqor;
    }
    if (this.withdrawals.has(norm(w.l2TxId))) throw new AccountingError("withdrawal already recorded");
    this.withdrawals.set(norm(w.l2TxId), { ...w, l2TxId: norm(w.l2TxId), from: norm(w.from), status: "requested" });
  }

  withdrawal(l2TxId: string): WithdrawalRecord | undefined {
    return this.withdrawals.get(norm(l2TxId));
  }

  allWithdrawals(): WithdrawalRecord[] {
    return [...this.withdrawals.values()];
  }

  /** A batch carrying these L2 txs was submitted. */
  markBatched(batchIndex: number, l2TxIds: string[], withdrawalIndexOf: (l2TxId: string) => bigint | undefined): void {
    const ids = new Set(l2TxIds.map(norm));
    for (const l of this.links.values()) {
      if (l.l2TxId && ids.has(l.l2TxId) && l.status === "posted") Object.assign(l, { status: "batched", batchIndex });
    }
    for (const w of this.withdrawals.values()) {
      if (ids.has(w.l2TxId) && w.status === "requested") Object.assign(w, { status: "pending", batchIndex, withdrawalIndex: withdrawalIndexOf(w.l2TxId) });
    }
  }

  /** A batch passed its challenge window. */
  markFinal(batchIndex: number): void {
    for (const l of this.links.values()) if (l.batchIndex === batchIndex && l.status === "batched") l.status = "final";
    for (const w of this.withdrawals.values()) if (w.batchIndex === batchIndex && w.status === "pending") w.status = "final";
  }

  /** A batch (and every later one) was rejected: back to posted, to be re-included. */
  markRejected(fromBatchIndex: number): void {
    for (const l of this.links.values()) {
      if (l.batchIndex !== undefined && l.batchIndex >= fromBatchIndex && l.status !== "reserved") Object.assign(l, { status: "posted", batchIndex: undefined });
    }
    for (const w of this.withdrawals.values()) {
      if (w.batchIndex !== undefined && w.batchIndex >= fromBatchIndex && w.status !== "paid") {
        Object.assign(w, { status: "requested", batchIndex: undefined, withdrawalIndex: undefined });
      }
    }
  }

  markPaid(l2TxId: string, l1Tx: string): void {
    const w = this.withdrawals.get(norm(l2TxId));
    if (!w) throw new AccountingError("unknown withdrawal");
    if (w.status !== "final") throw new AccountingError(`withdrawal is ${w.status}: only a final withdrawal can be paid`);
    w.status = "paid";
    w.l1Tx = l1Tx;
  }

  /** Where the money is, in uqor. */
  summary(): Record<string, string> {
    let escrowBudget = 0n;
    let escrowSpent = 0n;
    let deposited = 0n;
    let l2Spent = 0n;
    let l2Available = 0n;
    for (const t of this.tasks.values()) {
      if (t.terms.venue === "escrow") {
        escrowBudget += t.terms.budgetUqor;
        escrowSpent += t.spentUqor;
      } else {
        deposited += t.depositedUqor;
        l2Spent += t.spentUqor;
        l2Available += t.depositedUqor - t.spentUqor - t.payerWithdrawnUqor;
      }
    }
    const w = (s: WithdrawalStatus) => this.allWithdrawals().filter((x) => x.status === s).reduce((a, x) => a + x.amountUqor, 0n);
    return {
      escrowBudget: String(escrowBudget),
      escrowSpent: String(escrowSpent),
      rollupDeposited: String(deposited),
      rollupSpent: String(l2Spent),
      rollupAvailable: String(l2Available),
      withdrawalsRequested: String(w("requested")),
      withdrawalsPending: String(w("pending")),
      withdrawalsFinal: String(w("final")),
      withdrawalsPaid: String(w("paid")),
    };
  }

  /** Every broken invariant (empty when the book is consistent). */
  violations(): string[] {
    const out: string[] = [];
    const seenL2 = new Set<string>();
    for (const t of this.tasks.values()) {
      const charged = this.allLinks().filter((l) => l.taskId === t.terms.taskId).reduce((a, l) => a + l.amountUqor, 0n);
      if (charged !== t.spentUqor) out.push(`task ${t.terms.taskId}: links sum ${charged} != spent ${t.spentUqor}`);
      if (t.terms.venue === "rollup" && t.spentUqor + t.payerWithdrawnUqor > t.depositedUqor) {
        out.push(`task ${t.terms.taskId}: spent + withdrawn ${t.spentUqor + t.payerWithdrawnUqor} > deposited ${t.depositedUqor}`);
      }
      if (t.terms.venue === "escrow" && t.spentUqor > t.terms.budgetUqor) out.push(`task ${t.terms.taskId}: escrow spent over budget`);
    }
    for (const l of this.links.values()) {
      const t = this.tasks.get(l.taskId);
      if (!t) out.push(`receipt ${l.receiptId}: unknown task`);
      else if (t.terms.venue !== l.venue) out.push(`receipt ${l.receiptId}: venue ${l.venue} != task venue ${t.terms.venue}`);
      if (l.l2TxId) {
        if (seenL2.has(l.l2TxId)) out.push(`L2 tx ${l.l2TxId} settles two receipts`);
        seenL2.add(l.l2TxId);
      }
    }
    return out;
  }

  toJSON(): unknown {
    const big = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
    return JSON.parse(
      JSON.stringify({ tasks: [...this.tasks.values()], links: this.allLinks(), withdrawals: this.allWithdrawals(), summary: this.summary() }, big),
    );
  }

  private mustTask(taskId: string): TaskState {
    const t = this.tasks.get(norm(taskId));
    if (!t) throw new AccountingError(`unknown task ${taskId}`);
    return t;
  }

  private mustLink(receiptId: string): ChargeLink {
    const l = this.links.get(norm(receiptId));
    if (!l) throw new AccountingError(`unknown receipt ${receiptId}`);
    return l;
  }
}

function norm(s: string): string {
  return s.replace(/^0x/, "").toLowerCase();
}
