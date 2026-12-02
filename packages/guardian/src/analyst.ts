/**
 * The analyst's rules, pure (no I/O): how far the pool is from the oracle, what a trade the
 * size of the cap would do to the price, how volatile the oracle is, and what to do about it
 * inside the mandate. The vault re-checks every rule that matters on chain; these rules keep
 * the agent from ever asking for something the vault would refuse (except the deliberate
 * probe, which the runner labels as such).
 */
import { AMM_FEE_BPS, BPS, PRICE_SCALE, ammAmountOut, ammSpotPrice, deviationBps, slippageFloor, tradeQuoteValue } from "@qorax/core";

export interface PoolView {
  reserve0: bigint;
  reserve1: bigint;
}

export interface MandateView {
  maxTradeQuotePerTx: bigint;
  maxTradeQuotePerDay: bigint;
  /** What the vault says is left of today's cap (remainingToday). */
  remainingToday: bigint;
  maxSlippageBps: number;
  /** 1e8; 0 = off. */
  cashOutBelowPrice: bigint;
  /** Unix seconds. */
  expiresAt: bigint;
  paused: boolean;
  /** The agent is the mandate's executor. */
  isExecutor: boolean;
}

export interface VaultBalances {
  qeth: bigint;
  qusd: bigint;
}

export interface Thresholds {
  /** Act when the pool is at least this far from the oracle. */
  rebalanceBps: number;
  /** Below this trade value (qUSD, 1e18) the gap is not worth the gas. */
  minTradeQuote: bigint;
  /** Aim for this fraction of the way to the oracle (bps of the full gap). */
  targetFractionBps: number;
  /** minOut = max(vault floor, expected out minus this tolerance). */
  minOutToleranceBps: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  rebalanceBps: 40,
  minTradeQuote: 25n * 10n ** 18n,
  targetFractionBps: 10_000,
  minOutToleranceBps: 100,
};

export type Clamp = "per-tx cap" | "daily cap" | "vault balance";

export type Plan =
  | { action: "hold"; reason: string }
  | {
      action: "rebalance";
      reason: string;
      zeroForOne: boolean;
      amountIn: bigint;
      /** What the pool returns now for amountIn. */
      expectedOut: bigint;
      /** The vault's own floor at the mandate's slippage. */
      floor: bigint;
      minOut: bigint;
      tradeQuote: bigint;
      clampedBy: Clamp[];
    }
  | { action: "cash-out"; reason: string; amountIn: bigint; expectedOut: bigint; floor: bigint; minOut: bigint };

export interface DecideInput {
  oracleE8: bigint;
  pool: PoolView;
  mandate: MandateView;
  vault: VaultBalances;
  /** Unix seconds. */
  now: bigint;
  thresholds?: Partial<Thresholds>;
}

const fmtQ = (v: bigint) => (Number(v / 10n ** 14n) / 10_000).toString();

/** Integer square root (Newton), for the constant-product target. */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("negative");
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/**
 * The input that moves a constant-product pool's price to `targetE8` (fee included).
 * zeroForOne: sell token0 (pool above target); else sell token1.
 */
export function amountToTarget(pool: PoolView, targetE8: bigint): { zeroForOne: boolean; amountIn: bigint } {
  const spot = ammSpotPrice(pool.reserve0, pool.reserve1);
  const k = pool.reserve0 * pool.reserve1;
  if (spot > targetE8) {
    // r1/r0 = target  =>  r0' = sqrt(k / target)
    const r0 = isqrt((k * PRICE_SCALE) / targetE8);
    const net = r0 > pool.reserve0 ? r0 - pool.reserve0 : 0n;
    return { zeroForOne: true, amountIn: (net * BPS) / (BPS - AMM_FEE_BPS) };
  }
  const r1 = isqrt((k * targetE8) / PRICE_SCALE);
  const net = r1 > pool.reserve1 ? r1 - pool.reserve1 : 0n;
  return { zeroForOne: false, amountIn: (net * BPS) / (BPS - AMM_FEE_BPS) };
}

/** Price impact (bps, after the fee) of selling `amountIn` into the pool. */
export function priceImpactBps(pool: PoolView, zeroForOne: boolean, amountIn: bigint): number {
  if (amountIn === 0n) return 0;
  const [rin, rout] = zeroForOne ? [pool.reserve0, pool.reserve1] : [pool.reserve1, pool.reserve0];
  const out = ammAmountOut(rin, rout, amountIn);
  const spot = ammSpotPrice(pool.reserve0, pool.reserve1);
  // Execution price in token1 per token0, 1e8.
  const exec = zeroForOne ? (out * PRICE_SCALE) / amountIn : (amountIn * PRICE_SCALE) / out;
  return Math.abs(Number(((exec - spot) * BPS) / spot));
}

/** Rolling volatility: the standard deviation of tick-to-tick log returns, in bps. */
export function rollingVolatilityBps(prices: number[], window = 30): number {
  const p = prices.slice(-window - 1).filter((x) => x > 0);
  if (p.length < 3) return 0;
  const r: number[] = [];
  for (let i = 1; i < p.length; i++) r.push(Math.log(p[i]! / p[i - 1]!));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const v = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.round(Math.sqrt(v) * 10_000 * 100) / 100;
}

/** The analyst's plan for one tick. */
export function decide(input: DecideInput): Plan {
  const t = { ...DEFAULT_THRESHOLDS, ...input.thresholds };
  const { oracleE8, pool, mandate: m, vault } = input;
  if (oracleE8 <= 0n) return { action: "hold", reason: "no oracle price" };
  if (!m.isExecutor) return { action: "hold", reason: "this agent is not the mandate's executor" };
  if (m.paused) return { action: "hold", reason: "the owner paused the vault" };
  if (input.now >= m.expiresAt) return { action: "hold", reason: "the mandate has expired" };

  // Cash-out rule: below the owner's price, sell all qETH (the vault ignores the caps here).
  if (m.cashOutBelowPrice > 0n && oracleE8 < m.cashOutBelowPrice) {
    if (vault.qeth === 0n) return { action: "hold", reason: "below the cash-out price, but the vault holds no qETH" };
    const expectedOut = ammAmountOut(pool.reserve0, pool.reserve1, vault.qeth);
    const floor = slippageFloor(true, vault.qeth, oracleE8, m.maxSlippageBps);
    if (expectedOut < floor) return { action: "hold", reason: `below the cash-out price, but the pool would pay ${fmtQ(expectedOut)} qUSD, under the slippage floor ${fmtQ(floor)}` };
    return { action: "cash-out", reason: `oracle below the cash-out price: sell all ${fmtQ(vault.qeth)} qETH`, amountIn: vault.qeth, expectedOut, floor, minOut: floor };
  }

  const spot = ammSpotPrice(pool.reserve0, pool.reserve1);
  const dev = deviationBps(spot, oracleE8);
  if (Math.abs(dev) < t.rebalanceBps) return { action: "hold", reason: `pool within ${t.rebalanceBps} bps of the oracle (${dev} bps)` };

  // Aim the pool at the oracle (or part of the way), then clamp inside the mandate.
  const target = oracleE8 + ((spot - oracleE8) * BigInt(10_000 - t.targetFractionBps)) / 10_000n;
  const want = amountToTarget(pool, target);
  const { zeroForOne } = want;
  let amountIn = want.amountIn;
  const clampedBy: Clamp[] = [];
  const quoteOf = (a: bigint) => tradeQuoteValue(zeroForOne, a, oracleE8);
  const inForQuote = (q: bigint) => (zeroForOne ? (q * PRICE_SCALE) / oracleE8 : q);
  if (quoteOf(amountIn) > m.maxTradeQuotePerTx) {
    amountIn = inForQuote(m.maxTradeQuotePerTx);
    clampedBy.push("per-tx cap");
  }
  if (quoteOf(amountIn) > m.remainingToday) {
    amountIn = inForQuote(m.remainingToday);
    clampedBy.push("daily cap");
  }
  const balance = zeroForOne ? vault.qeth : vault.qusd;
  if (amountIn > balance) {
    amountIn = balance;
    clampedBy.push("vault balance");
  }
  // Rounding in inForQuote can land a wei above the cap: step down until the vault's own math agrees.
  while (amountIn > 0n && (quoteOf(amountIn) > m.maxTradeQuotePerTx || quoteOf(amountIn) > m.remainingToday)) amountIn -= 1n;
  const tradeQuote = quoteOf(amountIn);
  const side = zeroForOne ? "sell qETH" : "buy qETH with qUSD";
  if (m.remainingToday === 0n) return { action: "hold", reason: `pool ${dev} bps from the oracle, but today's cap is used up` };
  if (tradeQuote < t.minTradeQuote) return { action: "hold", reason: `pool ${dev} bps from the oracle; the trade inside the mandate (${fmtQ(tradeQuote)} qUSD) is below the ${fmtQ(t.minTradeQuote)} qUSD minimum` };

  const [rin, rout] = zeroForOne ? [pool.reserve0, pool.reserve1] : [pool.reserve1, pool.reserve0];
  const expectedOut = ammAmountOut(rin, rout, amountIn);
  const floor = slippageFloor(zeroForOne, amountIn, oracleE8, m.maxSlippageBps);
  if (expectedOut < floor) return { action: "hold", reason: `pool ${dev} bps from the oracle, but ${side} ${fmtQ(amountIn)} would get ${fmtQ(expectedOut)}, under the slippage floor ${fmtQ(floor)}` };
  const tolerant = (expectedOut * (BPS - BigInt(t.minOutToleranceBps))) / BPS;
  const minOut = tolerant > floor ? tolerant : floor;
  return {
    action: "rebalance",
    reason: `pool ${dev > 0 ? "above" : "below"} the oracle by ${Math.abs(dev)} bps: ${side} ${fmtQ(amountIn)} (${fmtQ(tradeQuote)} qUSD)${clampedBy.length ? `, clamped by the ${clampedBy.join(" and ")}` : ""}`,
    zeroForOne,
    amountIn,
    expectedOut,
    floor,
    minOut,
    tradeQuote,
    clampedBy,
  };
}

/**
 * What the agent may still spend on paid data. The vault records dataBudgetWei but does not
 * enforce it (those payments never touch the vault): the agent enforces it here, before
 * every purchase, and the gateway's price check bounds each call.
 */
export class DataBudget {
  constructor(
    readonly budgetWei: bigint,
    public spentWei: bigint = 0n,
  ) {}

  /** Room for `calls` more calls at `priceWei` each. */
  canBuy(priceWei: bigint, calls = 1): boolean {
    return this.spentWei + priceWei * BigInt(calls) <= this.budgetWei;
  }

  spend(priceWei: bigint): void {
    if (!this.canBuy(priceWei)) throw new Error(`data budget exhausted: ${this.spentWei} + ${priceWei} > ${this.budgetWei} wei`);
    this.spentWei += priceWei;
  }

  get remainingWei(): bigint {
    return this.budgetWei > this.spentWei ? this.budgetWei - this.spentWei : 0n;
  }
}
