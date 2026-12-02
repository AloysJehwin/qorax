import assert from "node:assert/strict";
import { test } from "node:test";
import { ammAmountOut, ammSpotPrice, deviationBps, slippageFloor, tradeQuoteValue } from "@qorax/core";
import { DataBudget, amountToTarget, decide, isqrt, priceImpactBps, rollingVolatilityBps, type DecideInput, type MandateView } from "./analyst.ts";

const E = (n: number | string) => BigInt(Math.round(Number(n) * 1e6)) * 10n ** 12n;
const P = (n: number) => BigInt(Math.round(n * 1e8));

// The testnet pool: about 200 qETH against 335k qUSD (1,675 qUSD per qETH).
const pool = { reserve0: E(200), reserve1: E(335_000) };
const mandate: MandateView = {
  maxTradeQuotePerTx: E(1000),
  maxTradeQuotePerDay: E(3000),
  remainingToday: E(3000),
  maxSlippageBps: 150,
  cashOutBelowPrice: P(1340.73),
  expiresAt: 2_000_000_000n,
  paused: false,
  isExecutor: true,
};
const vault = { qeth: E(5), qusd: E(10_000) };
const at = (oracle: number, over: Partial<DecideInput> = {}): DecideInput => ({ oracleE8: P(oracle), pool, mandate, vault, now: 1_800_000_000n, ...over });

test("isqrt is exact on squares and floors otherwise", () => {
  assert.equal(isqrt(0n), 0n);
  assert.equal(isqrt(10n ** 36n), 10n ** 18n);
  assert.equal(isqrt(10n ** 36n + 5n), 10n ** 18n);
  assert.equal(isqrt(99n), 9n);
});

test("hold inside the rebalance band, act just outside it (both sides of the boundary)", () => {
  const spot = Number(ammSpotPrice(pool.reserve0, pool.reserve1)) / 1e8;
  // 39 bps away: hold.
  const inside = decide(at(spot / 1.0039));
  assert.equal(inside.action, "hold");
  assert.match(inside.reason, /within 40 bps/);
  // 41 bps away: rebalance.
  const outside = decide(at(spot / 1.0041));
  assert.equal(outside.action, "rebalance");
});

test("pool above the oracle: sell qETH, sized to reach the oracle, inside the cap", () => {
  const spot = Number(ammSpotPrice(pool.reserve0, pool.reserve1)) / 1e8;
  const oracle = spot * 0.997; // pool 30 bps... above by ~30; make it 0.5%
  const p = decide(at(oracle * 0.998));
  assert.equal(p.action, "rebalance");
  if (p.action !== "rebalance") return;
  assert.equal(p.zeroForOne, true);
  assert.ok(p.tradeQuote <= mandate.maxTradeQuotePerTx);
  // After the trade the pool sits near the oracle (or the cap stopped it short).
  const out = ammAmountOut(pool.reserve0, pool.reserve1, p.amountIn);
  const after = ammSpotPrice(pool.reserve0 + p.amountIn, pool.reserve1 - out);
  assert.ok(after < ammSpotPrice(pool.reserve0, pool.reserve1));
});

test("amountToTarget lands the pool on the target price (within rounding)", () => {
  const target = P(1650);
  const t = amountToTarget(pool, target);
  assert.equal(t.zeroForOne, true);
  const out = ammAmountOut(pool.reserve0, pool.reserve1, t.amountIn);
  const after = ammSpotPrice(pool.reserve0 + t.amountIn, pool.reserve1 - out);
  assert.ok(Math.abs(deviationBps(after, target)) <= 1, `landed ${after} for ${target}`);
  const up = amountToTarget(pool, P(1700));
  assert.equal(up.zeroForOne, false);
});

test("a big gap is clamped by the per-tx cap, then by what is left of the day", () => {
  const big = decide(at(1500)); // pool ~11% above: wants far more than 1,000 qUSD
  assert.equal(big.action, "rebalance");
  if (big.action !== "rebalance") return;
  assert.deepEqual(big.clampedBy, ["per-tx cap"]);
  assert.ok(big.tradeQuote <= E(1000) && big.tradeQuote > E(999));
  assert.equal(tradeQuoteValue(true, big.amountIn, P(1500)) <= mandate.maxTradeQuotePerTx, true);

  const late = decide(at(1500, { mandate: { ...mandate, remainingToday: E(300) } }));
  assert.equal(late.action, "rebalance");
  if (late.action !== "rebalance") return;
  assert.ok(late.clampedBy.includes("daily cap"));
  assert.ok(late.tradeQuote <= E(300));

  const spent = decide(at(1500, { mandate: { ...mandate, remainingToday: 0n } }));
  assert.equal(spent.action, "hold");
  assert.match(spent.reason, /cap is used up/);
});

test("the vault's balance clamps the trade, and dust is not worth a trade", () => {
  const poor = decide(at(1500, { vault: { qeth: E(0.1), qusd: E(10_000) } }));
  assert.equal(poor.action, "rebalance");
  if (poor.action === "rebalance") {
    assert.ok(poor.clampedBy.includes("vault balance"));
    assert.equal(poor.amountIn, E(0.1));
  }
  const dust = decide(at(1500, { vault: { qeth: E(0.001), qusd: E(10_000) } }));
  assert.equal(dust.action, "hold");
  assert.match(dust.reason, /below the .* minimum/);
});

test("minOut is never below the vault's slippage floor", () => {
  for (const oracle of [1500, 1600, 1660, 1700, 1800]) {
    const p = decide(at(oracle));
    if (p.action !== "rebalance") continue;
    assert.equal(p.floor, slippageFloor(p.zeroForOne, p.amountIn, P(oracle), 150));
    assert.ok(p.minOut >= p.floor);
    assert.ok(p.expectedOut >= p.minOut);
  }
});

test("slippage: a trade the pool cannot fill within the mandate's bound is a hold", () => {
  // Pool 45 bps above the oracle and a 5 bps bound: the fills average about 22 bps above the
  // oracle, minus the 30 bps fee, so about 8 bps under it: the vault would refuse, so hold.
  const spot = Number(ammSpotPrice(pool.reserve0, pool.reserve1)) / 1e8;
  const p = decide(at(spot / 1.0045, { mandate: { ...mandate, maxSlippageBps: 5 } }));
  assert.equal(p.action, "hold");
  assert.match(p.reason, /slippage floor/);
  // The mandate's 150 bps allows the same trade.
  assert.equal(decide(at(spot / 1.0045)).action, "rebalance");
});

test("cash-out below the owner's price: sell all qETH; just above it: no cash-out", () => {
  const deep = (price: number) => ({ reserve0: E(2000), reserve1: E(2000 * price) });
  const below = decide(at(1340.72, { pool: deep(1340.72) }));
  assert.equal(below.action, "cash-out");
  if (below.action === "cash-out") {
    assert.equal(below.amountIn, vault.qeth);
    assert.equal(below.minOut, slippageFloor(true, vault.qeth, P(1340.72), 150));
  }
  const above = decide(at(1340.74, { pool: deep(1340.74) }));
  // Selling 5 qETH into the 200 qETH pool costs about 2.8%, beyond the 150 bps bound: hold, and say why.
  const thin = decide(at(1340.72, { pool: { reserve0: E(200), reserve1: E(200 * 1340.72) } }));
  assert.equal(thin.action, "hold");
  assert.match(thin.reason, /slippage floor/);
  assert.notEqual(above.action, "cash-out");
  const empty = decide(at(1300, { vault: { qeth: 0n, qusd: E(10_000) } }));
  assert.equal(empty.action, "hold");
  const off = decide(at(1300, { mandate: { ...mandate, cashOutBelowPrice: 0n } }));
  assert.notEqual(off.action, "cash-out");
});

test("no action outside the mandate: paused, expired, not the executor", () => {
  assert.match(decide(at(1500, { mandate: { ...mandate, paused: true } })).reason, /paused/);
  assert.match(decide(at(1500, { now: 2_000_000_000n })).reason, /expired/);
  assert.match(decide(at(1500, { mandate: { ...mandate, isExecutor: false } })).reason, /not the mandate's executor/);
});

test("price impact at the cap size and rolling volatility", () => {
  const sellQusd = priceImpactBps(pool, false, E(1000));
  const sellQeth = priceImpactBps(pool, true, E(0.6));
  // 1,000 qUSD is 0.3% of the qUSD reserve: about 30 bps of impact plus the 30 bps fee.
  assert.ok(sellQusd > 55 && sellQusd < 65, `${sellQusd}`);
  assert.ok(sellQeth > 55 && sellQeth < 65, `${sellQeth}`);
  assert.equal(rollingVolatilityBps([1, 1]), 0);
  assert.equal(rollingVolatilityBps([100, 100, 100, 100]), 0);
  const v = rollingVolatilityBps([100, 101, 100, 101, 100]);
  assert.ok(v > 90 && v < 120, `${v}`);
});

test("the data budget stops purchases exactly at the mandate's figure", () => {
  const per = 2_000_000_000_000_000n; // 0.002 QOR
  const b = new DataBudget(50_000_000_000_000_000n); // 0.05 QOR = 25 calls
  let calls = 0;
  while (b.canBuy(per)) {
    b.spend(per);
    calls++;
  }
  assert.equal(calls, 25);
  assert.equal(b.remainingWei, 0n);
  assert.throws(() => b.spend(per), /exhausted/);
  // A tick buys two answers: with one call's room left, the watcher stops.
  const c = new DataBudget(5n * per, 4n * per);
  assert.equal(c.canBuy(per, 2), false);
  assert.equal(c.canBuy(per, 1), true);
});
