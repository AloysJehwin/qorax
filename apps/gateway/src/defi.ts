/**
 * The Liquidity Guardian's data capabilities, sold per call (x402) or through a grant:
 *
 *   oracle.price   REAL ETH/USD prices from public no-key tickers (Coinbase, Kraken, Bitstamp),
 *                  fetched through the egress guard, median taken, returned as a QoreOracle
 *                  report signed with the gateway's ML-DSA-87 key in the contract's exact
 *                  encoding. Any contract can check it on chain with pqcVerify
 *                  (QoreOracle.verifyReport), and AgentVault trades only against such reports.
 *
 *   pool.snapshot  Reserves, spot price, depth at a few sizes and recent Sync events of the
 *                  QoreAMM qETH/qUSD pool (testnet test tokens), read from the chain through
 *                  the egress guard and signed with the gateway's ML-DSA-87 key.
 *
 * The gateway account is the oracle provider: its AgentRegistry identity (agentId 2 on
 * testnet) is the one QoreOracle accepts reports from. Signing needs no transaction.
 */
import { createPublicClient, http, keccak256, toHex, type Hex, type PublicClient } from "viem";
import {
  DEFI_PAIR,
  DefiClient,
  POOL_SNAPSHOT_DOMAIN,
  canonicalJson,
  defiAddresses,
  deviationBps,
  evmChain,
  formatE8,
  medianE8,
  oracleReportMessage,
  pairId,
  priceToE8,
  qoreNetwork,
  reportToJson,
  signPoolSnapshot,
  signPriceReport,
  type DefiAddresses,
  type MessageSigner,
  type PriceReport,
  type QoreNetwork,
} from "@qorax/core";
import { capability } from "./capabilities.ts";
import { EgressDeniedError, guardedFetch, guardedFetcher, type EgressOptions } from "./egress.ts";

export const ORACLE_PRICE_ID = "oracle.price";
export const POOL_SNAPSHOT_ID = "pool.snapshot";
export const DEFI_CAPABILITY_IDS = [ORACLE_PRICE_ID, POOL_SNAPSHOT_ID] as const;
export const isDefiCapability = (id: string): boolean => (DEFI_CAPABILITY_IDS as readonly string[]).includes(id);

/** At least this many sources must answer for a price to be signed. */
export const MIN_SOURCES = 2;
/** Sources further than this from the median are reported but left out of the price. */
export const MAX_SOURCE_DEVIATION_BPS = 200;

export interface PriceSource {
  name: string;
  url: string;
  /** The decimal price string out of the source's JSON answer. */
  parse: (json: unknown) => unknown;
}

/** Public tickers that need no key. Their hosts are oracle.price's egress allowlist (capabilities.ts). */
export const ETH_USD_SOURCES: PriceSource[] = [
  {
    name: "coinbase",
    url: "https://api.coinbase.com/v2/prices/ETH-USD/spot",
    parse: (j) => (j as { data?: { amount?: unknown } }).data?.amount,
  },
  {
    name: "kraken",
    url: "https://api.kraken.com/0/public/Ticker?pair=ETHUSD",
    // c = last trade [price, lot volume].
    parse: (j) => (j as { result?: Record<string, { c?: unknown[] }> }).result?.XETHZUSD?.c?.[0],
  },
  {
    name: "bitstamp",
    url: "https://www.bitstamp.net/api/v2/ticker/ethusd/",
    parse: (j) => (j as { last?: unknown }).last,
  },
];

export class DefiInputError extends Error {}
export class DefiUpstreamError extends Error {}

export interface DefiDeps {
  /** The gateway's account: the oracle provider identity that signs. */
  signer: MessageSigner & { evm?: string };
  evmChainId: number;
  /** Defaults to qoreNetwork() from the environment. */
  net?: QoreNetwork;
  /** Defaults to the built-in deployment (DEFI_DEPLOYMENTS) or the env overrides. */
  addresses?: DefiAddresses;
  /** Injected in tests: DNS and transport under the egress guard. */
  egress?: EgressOptions;
  /** Injected in tests: a public client for pool.snapshot. */
  pub?: PublicClient;
  /** Milliseconds. */
  now?: () => number;
  sources?: PriceSource[];
}

export interface SourceObservation {
  source: string;
  url: string;
  /** As the source sent it. */
  price?: string;
  priceE8?: string;
  used: boolean;
  error?: string;
}

/** Fetch every source through the egress guard; the median of those that answered sanely. */
export async function observeEthUsd(deps: Pick<DefiDeps, "egress" | "sources">): Promise<{ priceE8: bigint; observations: SourceObservation[] }> {
  const cap = capability(ORACLE_PRICE_ID);
  const sources = deps.sources ?? ETH_USD_SOURCES;
  const observations = await Promise.all(
    sources.map(async (s): Promise<SourceObservation> => {
      try {
        const res = await guardedFetch(cap, s.url, { headers: { accept: "application/json", "user-agent": "qorax-oracle/1" } }, { maxBytes: 256 * 1024, timeoutMs: 8_000, ...deps.egress });
        if (!res.ok) return { source: s.name, url: s.url, used: false, error: `HTTP ${res.status}` };
        const raw = s.parse(await res.json());
        const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
        if (!/^\d+(\.\d+)?$/.test(text)) return { source: s.name, url: s.url, used: false, error: "no price in the answer" };
        const e8 = priceToE8(text);
        if (e8 <= 0n) return { source: s.name, url: s.url, used: false, error: "non-positive price" };
        return { source: s.name, url: s.url, price: text, priceE8: e8.toString(), used: true };
      } catch (e) {
        const msg = e instanceof EgressDeniedError ? e.message : `fetch failed: ${(e as Error).message}`;
        return { source: s.name, url: s.url, used: false, error: msg };
      }
    }),
  );
  const answered = observations.filter((o) => o.used);
  if (answered.length < MIN_SOURCES) {
    throw new DefiUpstreamError(`only ${answered.length} of ${sources.length} price sources answered (need ${MIN_SOURCES}): ${observations.map((o) => `${o.source}: ${o.error ?? "ok"}`).join("; ")}`);
  }
  // Leave out outliers, then take the median of the rest.
  const first = medianE8(answered.map((o) => BigInt(o.priceE8!)));
  for (const o of answered) {
    const dev = Math.abs(deviationBps(BigInt(o.priceE8!), first));
    if (dev > MAX_SOURCE_DEVIATION_BPS) {
      o.used = false;
      o.error = `${dev} bps from the median: left out`;
    }
  }
  const used = observations.filter((o) => o.used);
  if (used.length < MIN_SOURCES) throw new DefiUpstreamError(`price sources disagree by more than ${MAX_SOURCE_DEVIATION_BPS} bps; nothing signed`);
  return { priceE8: medianE8(used.map((o) => BigInt(o.priceE8!))), observations };
}

/** The sources commitment in the report: keccak256 of the canonical JSON of what was observed. */
export const sourcesHashOf = (pair: string, observations: SourceObservation[]): Hex => keccak256(toHex(canonicalJson({ pair, observations })));

function resolveAddresses(deps: DefiDeps): { net: QoreNetwork; addresses: DefiAddresses } {
  const net = deps.net ?? qoreNetwork();
  try {
    return { net, addresses: deps.addresses ?? defiAddresses(net) };
  } catch (e) {
    throw new DefiUpstreamError(`the Liquidity Guardian contracts are not configured on ${net.name}: ${(e as Error).message}`);
  }
}

/** oracle.price: a fresh, ML-DSA-87 signed QoreOracle report built from live public prices. */
export async function oraclePrice(input: Record<string, unknown>, deps: DefiDeps) {
  const pair = input.pair === undefined ? DEFI_PAIR : String(input.pair);
  if (pair !== DEFI_PAIR) throw new DefiInputError(`oracle.price serves ${DEFI_PAIR} only (got "${pair}")`);
  const { addresses } = resolveAddresses(deps);
  const nowMs = (deps.now ?? Date.now)();
  const { priceE8, observations } = await observeEthUsd(deps);
  const report: PriceReport = {
    pair: pairId(pair),
    price: priceE8,
    timestamp: BigInt(Math.floor(nowMs / 1000)),
    // Milliseconds: increases with every report this provider signs, across instances.
    round: BigInt(nowMs),
    sourcesHash: sourcesHashOf(pair, observations),
  };
  const used = observations.filter((o) => o.used).map((o) => BigInt(o.priceE8!));
  const lo = used.reduce((a, b) => (b < a ? b : a));
  const hi = used.reduce((a, b) => (b > a ? b : a));
  return {
    pair,
    price: formatE8(priceE8),
    report: reportToJson(report),
    message: oracleReportMessage(deps.evmChainId, addresses.oracle, report),
    signature: signPriceReport(deps.signer, deps.evmChainId, addresses.oracle, report),
    signatureAlgorithm: "ML-DSA-87",
    oracle: addresses.oracle,
    evmChainId: deps.evmChainId,
    signer: { qor: deps.signer.cosmos, ...(deps.signer.evm ? { evm: deps.signer.evm } : {}) },
    sources: observations,
    spreadBps: Number(((hi - lo) * 10_000n) / priceE8),
    method: `median of ${used.length} live public tickers; sourcesHash = keccak256(canonical JSON of {pair, observations})`,
    verify: "QoreOracle.verifyReport(report, signature) on chain (pqcVerify), or verifyPriceReport in @qorax/core",
  };
}

/** A public client whose every RPC request goes through the egress guard (pool.snapshot's hosts only). */
export function guardedPublicClient(net: QoreNetwork, egress: EgressOptions = {}): PublicClient {
  return createPublicClient({
    chain: evmChain(net),
    transport: http(net.evmRpc, { fetchFn: guardedFetcher(capability(POOL_SNAPSHOT_ID), { maxBytes: 2 * 1024 * 1024, timeoutMs: 15_000, ...egress }), retryCount: 2 }),
  }) as PublicClient;
}

const str = (v: bigint) => v.toString();

/** pool.snapshot: the pool's state and recent activity, signed by the gateway. */
export async function poolSnapshot(input: Record<string, unknown>, deps: DefiDeps) {
  const { net, addresses } = resolveAddresses(deps);
  const sizes = Array.isArray(input.sizes) ? input.sizes.slice(0, 5).map(String) : ["0.1", "1", "5"];
  const sizesWei = sizes.map((s) => {
    if (!/^\d+(\.\d{1,18})?$/.test(s)) throw new DefiInputError(`sizes are qETH amounts like "1" or "0.5" (got "${s}")`);
    const [i = "0", f = ""] = s.split(".");
    return BigInt(i) * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18));
  });
  const recentBlocks = Math.min(Math.max(Number(input.recentBlocks ?? 2_000) || 2_000, 1), 10_000);
  const maxEvents = Math.min(Math.max(Number(input.maxEvents ?? 10) || 10, 0), 50);

  const pub = deps.pub ?? guardedPublicClient(net, deps.egress);
  const client = new DefiClient(net, addresses, pub);
  const pool = await client.readPool({ sizes: sizesWei });
  const oracle = await client.readOracle(DEFI_PAIR, pool.block).catch(() => undefined);
  const events = maxEvents > 0 ? await client.poolEvents({ fromBlock: pool.block - BigInt(recentBlocks) + 1n, toBlock: pool.block }) : { syncs: [], swaps: [] };

  const snapshot = {
    chainId: deps.evmChainId,
    pool: addresses.amm,
    block: str(pool.block),
    observedAt: Math.floor((deps.now ?? Date.now)() / 1000),
    pair: DEFI_PAIR,
    note: "qETH and qUSD are testnet test tokens with no value",
    token0: pool.token0,
    token1: pool.token1,
    reserve0: str(pool.reserve0),
    reserve1: str(pool.reserve1),
    spotPrice: formatE8(pool.spotPrice),
    spotPriceE8: str(pool.spotPrice),
    lpSupply: str(pool.lpSupply),
    swapCount: str(pool.swapCount),
    lastUpdated: pool.lastUpdated,
    depth: pool.depth.map((d) => ({
      side: d.zeroForOne ? "sell qETH" : "sell qUSD",
      amountIn: str(d.amountIn),
      amountOut: str(d.amountOut),
      executionPrice: formatE8(d.executionPrice),
      priceImpactBps: d.priceImpactBps,
      spotAfter: formatE8(d.spotAfter),
    })),
    depthAtImpact: pool.depthAtImpact.map((d) => ({ impactBps: d.impactBps, sellQeth: str(d.sellToken0), sellQusd: str(d.sellToken1) })),
    oracle: oracle
      ? {
          address: oracle.address,
          price: formatE8(oracle.price),
          round: str(oracle.round),
          timestamp: oracle.timestamp,
          fresh: oracle.fresh,
          poolVsOracleBps: oracle.price > 0n ? deviationBps(pool.spotPrice, oracle.price) : null,
        }
      : null,
    recentSyncs: events.syncs.slice(-maxEvents).map((e) => ({ block: str(e.blockNumber), tx: e.txHash, reserve0: str(e.reserve0), reserve1: str(e.reserve1), spotPrice: formatE8(e.spotPrice) })),
    recentSwaps: events.swaps.slice(-maxEvents).map((e) => ({
      block: str(e.blockNumber),
      tx: e.txHash,
      trader: e.sender,
      side: e.zeroForOne ? "sell qETH" : "sell qUSD",
      amountIn: str(e.amountIn),
      amountOut: str(e.amountOut),
      spotPrice: formatE8(e.spotPrice),
    })),
    eventWindowBlocks: recentBlocks,
  };
  return {
    snapshot,
    signature: signPoolSnapshot(deps.signer, snapshot),
    signatureAlgorithm: "ML-DSA-87",
    domain: POOL_SNAPSHOT_DOMAIN,
    signer: { qor: deps.signer.cosmos, ...(deps.signer.evm ? { evm: deps.signer.evm } : {}) },
    verify: "verifyPoolSnapshot(snapshot, signature, key) in @qorax/core, with the gateway's ML-DSA-87 key read from the chain",
  };
}

export type DefiOutcome = { ok: true; result: unknown } | { ok: false; status: 400 | 502 | 503; reason: string };

/** Serve one of the DeFi capabilities and map its refusals to HTTP (bad input 400, upstream 502, not deployed 503). */
export async function serveDefi(id: string, input: Record<string, unknown>, deps: DefiDeps): Promise<DefiOutcome> {
  try {
    if (id === ORACLE_PRICE_ID) return { ok: true, result: await oraclePrice(input, deps) };
    if (id === POOL_SNAPSHOT_ID) return { ok: true, result: await poolSnapshot(input, deps) };
    return { ok: false, status: 400, reason: `no DeFi capability "${id}"` };
  } catch (e) {
    if (e instanceof DefiInputError) return { ok: false, status: 400, reason: e.message };
    if (e instanceof EgressDeniedError) return { ok: false, status: 502, reason: e.message };
    if (e instanceof DefiUpstreamError) return { ok: false, status: /not configured/.test(e.message) ? 503 : 502, reason: e.message };
    return { ok: false, status: 502, reason: `upstream error: ${(e as Error).message}` };
  }
}

