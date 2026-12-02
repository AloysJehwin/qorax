/**
 * The exact bytes QoreOracle checks, rebuilt off chain, and the price math the Liquidity
 * Guardian contracts use. Each function mirrors a Solidity function of the same name; the
 * Hardhat tests (contracts/test/Defi.ts) assert both sides agree byte for byte.
 *
 * This file depends on viem only, so the contract tests, the gateway and a browser wallet
 * can all import it.
 */
import { encodeAbiParameters, keccak256, toHex, type Address, type Hex } from "viem";

/** QoreOracle.DOMAIN: keccak256("qorax:oracle-report:v1"). */
export const ORACLE_REPORT_DOMAIN: Hex = keccak256(toHex("qorax:oracle-report:v1"));
/** Prices are scaled by 1e8 (QoreOracle.DECIMALS, QoreAMM.PRICE_SCALE). */
export const PRICE_DECIMALS = 8;
export const PRICE_SCALE = 100_000_000n;
export const BPS = 10_000n;
/** QoreAMM.FEE_BPS: 0.3%. */
export const AMM_FEE_BPS = 30n;

/** QoreOracle.pairId: keccak256 of the pair symbol, e.g. pairId("ETH/USD"). */
export const pairId = (symbol: string): Hex => keccak256(toHex(symbol));

/** QoreOracle.Report. */
export interface PriceReport {
  /** pairId(symbol). */
  pair: Hex;
  /** Price of the base in the quote, scaled by 1e8. */
  price: bigint;
  /** Unix seconds the price was observed. */
  timestamp: bigint;
  /** Strictly increasing per pair across stored reports. */
  round: bigint;
  /** Hash of the observations the price came from. */
  sourcesHash: Hex;
}

/**
 * QoreOracle.reportMessage: abi.encode(DOMAIN, chainid, oracle, pair, price, timestamp,
 * round, sourcesHash). The oracle provider signs exactly these bytes with ML-DSA-87.
 */
export function oracleReportMessage(chainId: number | bigint, oracle: Address, r: PriceReport): Hex {
  return encodeAbiParameters(
    [
      { type: "bytes32" },
      { type: "uint256" },
      { type: "address" },
      { type: "bytes32" },
      { type: "uint256" },
      { type: "uint64" },
      { type: "uint64" },
      { type: "bytes32" },
    ],
    [ORACLE_REPORT_DOMAIN, BigInt(chainId), oracle, r.pair, r.price, r.timestamp, r.round, r.sourcesHash],
  );
}

/** QoreOracle.reportDigest. */
export const oracleReportDigest = (chainId: number | bigint, oracle: Address, r: PriceReport): Hex =>
  keccak256(oracleReportMessage(chainId, oracle, r));

/** "2875.43" (or a number) -> 287543000000n at 1e8. At most 8 decimals are kept (truncated). */
export function priceToE8(price: string | number): bigint {
  const s = typeof price === "number" ? price.toFixed(8) : price.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`not a decimal price: "${price}"`);
  const [i = "0", f = ""] = s.split(".");
  return BigInt(i) * PRICE_SCALE + BigInt((f + "00000000").slice(0, 8));
}

/** 287543000000n -> "2875.43". */
export function formatE8(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const frac = (a % PRICE_SCALE).toString().padStart(8, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${a / PRICE_SCALE}${frac ? `.${frac}` : ""}`;
}

/** The median of a non-empty list (mean of the two middle values for an even count). */
export function medianE8(values: bigint[]): bigint {
  if (values.length === 0) throw new Error("no prices");
  const s = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2n;
}

/** QoreAMM.getAmountOut: constant product with the 0.3% fee. */
export function ammAmountOut(reserveIn: bigint, reserveOut: bigint, amountIn: bigint): bigint {
  if (reserveIn === 0n || reserveOut === 0n) throw new Error("no liquidity");
  const inWithFee = amountIn * (BPS - AMM_FEE_BPS);
  return (inWithFee * reserveOut) / (reserveIn * BPS + inWithFee);
}

/** QoreAMM.spotPrice: token1 per token0 at 1e8. */
export const ammSpotPrice = (reserve0: bigint, reserve1: bigint): bigint => (reserve0 === 0n ? 0n : (reserve1 * PRICE_SCALE) / reserve0);

/** What the oracle says `amountIn` is worth in the other token (AgentVault's "fair" value). */
export const fairOut = (zeroForOne: boolean, amountIn: bigint, priceE8: bigint): bigint =>
  zeroForOne ? (amountIn * priceE8) / PRICE_SCALE : (amountIn * PRICE_SCALE) / priceE8;

/** AgentVault's floor: the least it accepts for `amountIn` at `maxSlippageBps` below the oracle. */
export const slippageFloor = (zeroForOne: boolean, amountIn: bigint, priceE8: bigint, maxSlippageBps: number | bigint): bigint =>
  (fairOut(zeroForOne, amountIn, priceE8) * (BPS - BigInt(maxSlippageBps))) / BPS;

/** AgentVault's trade value in the quote token, counted against the caps. */
export const tradeQuoteValue = (zeroForOne: boolean, amountIn: bigint, priceE8: bigint): bigint =>
  zeroForOne ? (amountIn * priceE8) / PRICE_SCALE : amountIn;

/** The pool's price versus the oracle, in basis points (positive: the pool is above). */
export const deviationBps = (poolE8: bigint, oracleE8: bigint): number =>
  oracleE8 === 0n ? 0 : Number(((poolE8 - oracleE8) * BPS) / oracleE8);
