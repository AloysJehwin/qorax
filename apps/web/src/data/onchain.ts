/**
 * Two read-only eth_calls the console makes itself, so the oracle price and the pool's
 * price show even before the Guardian runner answers: QoreOracle.latest(ETH/USD) (the last
 * ML-DSA-87-verified price pushed on chain) and QoreAMM.spotPrice(). Both are scaled 1e8.
 * Selectors and the pair id are keccak256 values, computed with viem (docs/defi.md).
 */

/** keccak256("latest(bytes32)")[0:4] */
const LATEST = "0x79feb107";
/** keccak256("spotPrice()")[0:4] */
const SPOT = "0x398482d8";
/** QoreOracle pair id: keccak256("ETH/USD") */
export const ETH_USD_PAIR_ID = "0x0b43555ace6b39aae1b894097d0a9fc17f504c62fea598fa206cc6f5088e6e45";

const word = (hex: string, i: number): bigint => {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  const w = h.slice(i * 64, i * 64 + 64);
  if (w.length !== 64) throw new Error("short return data");
  return BigInt(`0x${w}`);
};

/** Decode QoreOracle.latest: (uint256 price, uint64 timestamp, uint64 round, bytes32 sourcesHash, bytes32 digest). */
export function decodeOracleLatest(hex: string): { price: number; timestamp: number; round: number } {
  return { price: Number(word(hex, 0)) / 1e8, timestamp: Number(word(hex, 1)), round: Number(word(hex, 2)) };
}

export const decodePrice1e8 = (hex: string): number => Number(word(hex, 0)) / 1e8;

type Rpc = <T>(method: string, params?: unknown[]) => Promise<T>;

export async function oracleLatest(rpc: Rpc, oracle: string, pairId = ETH_USD_PAIR_ID) {
  const data = `${LATEST}${pairId.slice(2)}`;
  return decodeOracleLatest(await rpc<string>("eth_call", [{ to: oracle, data }, "latest"]));
}

export async function poolSpot(rpc: Rpc, pool: string): Promise<number> {
  return decodePrice1e8(await rpc<string>("eth_call", [{ to: pool, data: SPOT }, "latest"]));
}
