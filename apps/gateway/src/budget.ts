/**
 * Atomic budget and call reservation at the gateway (blueprint section 10: "reserve budget
 * before calling a paid service; prevent concurrent requests from overspending").
 *
 * A call is admitted only if it fits every bound on its path at once: the acting grant's
 * own allowance, the budget of the grant and of each ancestor (a grant's whole subtree
 * spends at most its budget), and the task's call limit. The check and the reservation
 * happen in one synchronous step, with no await in between, so concurrent requests
 * (several child agents at once, or one agent firing in parallel) are serialized here:
 * the request that would overspend is refused before any upstream call is made.
 *
 * A reservation is released if the call fails and kept once the call was served and its
 * receipt signed. TaskEscrow still caps the money on chain; this stops the gateway from
 * doing (and signing receipts for) work the budget cannot pay for.
 */

export interface Bound {
  /** Accounting key, e.g. `own:<grant>`, `tree:<grant>`, `task:<taskId>`. */
  key: string;
  /** Largest total amount (wei) reserved under this key. */
  amountLimit?: bigint;
  /** Largest number of calls reserved under this key. */
  callLimit?: number;
  /** For refusal messages. */
  label: string;
}

export interface Reservation {
  readonly id: number;
  readonly amount: bigint;
  readonly keys: string[];
}

export type ReserveResult = { ok: true; reservation: Reservation } | { ok: false; reason: string };

interface Usage {
  amount: bigint;
  calls: number;
  /** Of which committed (served and receipted). */
  spent: bigint;
}

export class BudgetLedger {
  private readonly usage = new Map<string, Usage>();
  private readonly open = new Map<number, Reservation>();
  private next = 1;

  private use(key: string): Usage {
    let u = this.usage.get(key);
    if (!u) this.usage.set(key, (u = { amount: 0n, calls: 0, spent: 0n }));
    return u;
  }

  /** Reserve `amount` and one call under every bound, or nothing at all. Synchronous by design. */
  reserve(bounds: Bound[], amount: bigint): ReserveResult {
    for (const b of bounds) {
      const u = this.usage.get(b.key) ?? { amount: 0n, calls: 0, spent: 0n };
      if (b.amountLimit !== undefined && u.amount + amount > b.amountLimit) {
        return { ok: false, reason: `${b.label}: ${fmt(u.amount)} of ${fmt(b.amountLimit)} QOR already reserved, this call needs ${fmt(amount)}` };
      }
      if (b.callLimit !== undefined && u.calls + 1 > b.callLimit) {
        return { ok: false, reason: `${b.label}: call limit of ${b.callLimit} reached` };
      }
    }
    for (const b of bounds) {
      const u = this.use(b.key);
      u.amount += amount;
      u.calls += 1;
    }
    const reservation: Reservation = { id: this.next++, amount, keys: bounds.map((b) => b.key) };
    this.open.set(reservation.id, reservation);
    return { ok: true, reservation };
  }

  /** The call was not served: give the amount and the call back. */
  release(r: Reservation): void {
    if (!this.open.delete(r.id)) return;
    for (const k of r.keys) {
      const u = this.use(k);
      u.amount -= r.amount;
      u.calls -= 1;
    }
  }

  /** The call was served and receipted: the reservation becomes spending. */
  commit(r: Reservation): void {
    if (!this.open.delete(r.id)) return;
    for (const k of r.keys) this.use(k).spent += r.amount;
  }

  /** What is reserved (and spent) under a key. */
  get(key: string): { reserved: bigint; spent: bigint; calls: number } {
    const u = this.usage.get(key);
    return { reserved: u?.amount ?? 0n, spent: u?.spent ?? 0n, calls: u?.calls ?? 0 };
  }
}

/** wei -> "0.25" QOR, for messages. */
export function fmt(wei: bigint): string {
  const s = (Number(wei / 10n ** 12n) / 1e6).toFixed(6);
  return s.replace(/\.?0+$/, "") || "0";
}
