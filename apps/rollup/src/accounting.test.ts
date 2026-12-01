import { test } from "node:test";
import assert from "node:assert/strict";
import { Accounting, AccountingError } from "./accounting.ts";

const T = "aa".repeat(32);
const E = "bb".repeat(32);
const PROV = "cc".repeat(32);
const PAYER = "dd".repeat(32);
const rid = (i: number) => i.toString(16).padStart(64, "0");

function book() {
  const b = new Accounting();
  b.openTask({ taskId: T, venue: "rollup", perCallUqor: 100n, budgetUqor: 1_000n, providers: [PROV], payerAccount: PAYER });
  b.openTask({ taskId: E, venue: "escrow", perCallUqor: 100n, budgetUqor: 300n, providers: ["0x00000000000000000000000000000000000000AA"] });
  return b;
}

test("a task keeps one venue for life", () => {
  const b = book();
  assert.throws(() => b.openTask({ taskId: T, venue: "escrow", perCallUqor: 1n, budgetUqor: 1n, providers: [] }), /one venue for life/);
});

test("an escrow task cannot also be funded on the rollup", () => {
  const b = book();
  assert.throws(() => b.recordDeposit(E, 500n), /would count its money twice/);
});

test("rollup spend is capped by what was deposited, not by the stated budget", () => {
  const b = book();
  b.recordDeposit(T, 150n);
  b.reserve({ taskId: T, receiptId: rid(1), venue: "rollup", provider: PROV, amountUqor: 100n });
  assert.throws(() => b.reserve({ taskId: T, receiptId: rid(2), venue: "rollup", provider: PROV, amountUqor: 100n }), /over what the task has left \(50\)/);
  assert.equal(b.availableUqor(T), 50n);
});

test("a receipt id is charged once across both venues", () => {
  const b = book();
  b.recordDeposit(T, 1_000n);
  b.reserve({ taskId: E, receiptId: rid(7), venue: "escrow", provider: "0x00000000000000000000000000000000000000aa", amountUqor: 50n });
  assert.throws(() => b.reserve({ taskId: T, receiptId: rid(7), venue: "rollup", provider: PROV, amountUqor: 50n }), /already charged \(escrow/);
  b.reserve({ taskId: T, receiptId: rid(8), venue: "rollup", provider: PROV, amountUqor: 50n });
  assert.throws(() => b.reserve({ taskId: T, receiptId: `0x${rid(8).toUpperCase()}`, venue: "rollup", provider: PROV, amountUqor: 50n }), AccountingError);
});

test("venue, provider and per-call cap are enforced", () => {
  const b = book();
  b.recordDeposit(T, 1_000n);
  assert.throws(() => b.reserve({ taskId: T, receiptId: rid(1), venue: "escrow", provider: PROV, amountUqor: 1n }), /settles in rollup/);
  assert.throws(() => b.reserve({ taskId: T, receiptId: rid(1), venue: "rollup", provider: "ee".repeat(32), amountUqor: 1n }), /not approved/);
  assert.throws(() => b.reserve({ taskId: T, receiptId: rid(1), venue: "rollup", provider: PROV, amountUqor: 101n }), /per-call cap/);
  assert.throws(() => b.reserve({ taskId: E, receiptId: rid(2), venue: "escrow", provider: "0x00000000000000000000000000000000000000aa", amountUqor: 0n }), /positive/);
});

test("a reservation that never reached L1 is released; a posted one is not", () => {
  const b = book();
  b.recordDeposit(T, 200n);
  b.reserve({ taskId: T, receiptId: rid(1), venue: "rollup", provider: PROV, amountUqor: 100n });
  b.release(rid(1));
  assert.equal(b.availableUqor(T), 200n);
  b.reserve({ taskId: T, receiptId: rid(1), venue: "rollup", provider: PROV, amountUqor: 100n });
  b.markPosted(rid(1), { l2TxId: "01".repeat(32), inboxSequence: 3, l1Tx: "SIM-X" });
  assert.throws(() => b.release(rid(1)), /posted/);
});

test("links follow batches: batched, rejected back to posted, final", () => {
  const b = book();
  b.recordDeposit(T, 500n);
  b.reserve({ taskId: T, receiptId: rid(1), venue: "rollup", provider: PROV, amountUqor: 100n });
  b.markPosted(rid(1), { l2TxId: "01".repeat(32), l1Tx: "t" });
  b.markBatched(4, ["01".repeat(32)], () => undefined);
  assert.equal(b.link(rid(1))?.status, "batched");
  b.markRejected(4);
  assert.equal(b.link(rid(1))?.status, "posted");
  assert.equal(b.link(rid(1))?.batchIndex, undefined);
  b.markBatched(4, ["01".repeat(32)], () => undefined);
  b.markFinal(4);
  assert.equal(b.link(rid(1))?.status, "final");
  assert.equal(b.linkByL2Tx("01".repeat(32))?.receiptId, rid(1));
});

test("a withdrawal is counted once: requested, pending, final, paid", () => {
  const b = book();
  b.recordDeposit(T, 500n);
  b.requestWithdrawal({ taskId: T, l2TxId: "02".repeat(32), from: PAYER, recipient: "qor1x", amountUqor: 400n });
  assert.equal(b.availableUqor(T), 100n);
  assert.throws(() => b.requestWithdrawal({ taskId: T, l2TxId: "03".repeat(32), from: PAYER, recipient: "qor1x", amountUqor: 101n }), /over what the payer/);
  assert.throws(() => b.markPaid("02".repeat(32), "t"), /only a final withdrawal/);
  b.markBatched(1, ["02".repeat(32)], () => 0n);
  assert.equal(b.withdrawal("02".repeat(32))?.withdrawalIndex, 0n);
  b.markFinal(1);
  b.markPaid("02".repeat(32), "SIM-P");
  assert.deepEqual(
    { r: b.summary().withdrawalsRequested, p: b.summary().withdrawalsPending, f: b.summary().withdrawalsFinal, paid: b.summary().withdrawalsPaid },
    { r: "0", p: "0", f: "0", paid: "400" },
  );
  assert.throws(() => b.markPaid("02".repeat(32), "again"), /paid/);
});

test("invariants hold through a mixed history", () => {
  const b = book();
  b.recordDeposit(T, 1_000n);
  for (let i = 0; i < 5; i++) b.reserve({ taskId: T, receiptId: rid(100 + i), venue: "rollup", provider: PROV, amountUqor: 100n });
  b.reserve({ taskId: E, receiptId: rid(200), venue: "escrow", provider: "0x00000000000000000000000000000000000000AA", amountUqor: 100n });
  b.release(rid(104));
  assert.deepEqual(b.violations(), []);
  const s = b.summary();
  assert.equal(s.rollupDeposited, "1000");
  assert.equal(s.rollupSpent, "400");
  assert.equal(s.rollupAvailable, "600");
  assert.equal(s.escrowSpent, "100");
});
