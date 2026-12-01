/**
 * Rate-limit-aware reads. The public node answers HTTP 429 when pushed, serves eth_getLogs
 * only from height ~8.79M and in ranges of at most 10,000 blocks. So every read goes
 * through a small concurrency limiter, retries with backoff on 429 and 5xx, and log chunks
 * of finalized ranges are cached for the life of the process.
 */
import { createPublicClient, http, type Address, type Hex, type PublicClient } from "viem";
import { evmChain, type QoreNetwork } from "@qorax/core";

export const LOG_CHUNK = 10_000n;
/** Blocks behind the head after which a log range is treated as final and cached. */
const FINAL_DEPTH = 32n;

export interface RpcStats {
  calls: number;
  rateLimited: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** At most `n` tasks at once, in order. */
export function limiter(n: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => queue.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

const RETRYABLE = /429|too many requests|rate limit|503|502|504|timeout|ECONNRESET|fetch failed|socket hang up/i;

/** Retry `fn` with exponential backoff when the error looks like a rate limit or a transient failure. */
export async function withBackoff<T>(fn: () => Promise<T>, stats?: RpcStats, tries = 5, baseMs = 400): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const text = e instanceof Error ? `${e.message} ${(e as { details?: string }).details ?? ""}` : String(e);
      if (!RETRYABLE.test(text)) throw e;
      if (/429|too many|rate limit/i.test(text) && stats) stats.rateLimited++;
      await sleep(baseMs * 2 ** i + Math.floor(Math.random() * 150));
    }
  }
  throw last;
}

export interface RawLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  transactionHash: Hex;
  logIndex: number;
}

/** Everything the Sentinel reads from the EVM lane and the REST API, behind one limiter. */
export class ChainReader {
  readonly pub: PublicClient;
  readonly stats: RpcStats = { calls: 0, rateLimited: 0 };
  private readonly limit = limiter(3);
  private readonly fetchImpl: typeof fetch;

  constructor(
    readonly net: QoreNetwork,
    opts: { fetch?: typeof fetch; pub?: PublicClient } = {},
  ) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.pub =
      opts.pub ??
      createPublicClient({
        chain: evmChain(net),
        transport: http(net.evmRpc, {
          retryCount: 0,
          timeout: 20_000,
          onFetchResponse: (r) => {
            if (r.status === 429) this.stats.rateLimited++;
          },
        }),
      });
  }

  /** One RPC read through the limiter, with backoff. */
  call<T>(fn: (pub: PublicClient) => Promise<T>): Promise<T> {
    return this.limit(() =>
      withBackoff(() => {
        this.stats.calls++;
        return fn(this.pub);
      }, this.stats),
    );
  }

  /** A REST GET (cosmos side), through the same limiter. */
  rest<T>(path: string): Promise<T> {
    return this.limit(() =>
      withBackoff(async () => {
        this.stats.calls++;
        const r = await this.fetchImpl(`${this.net.rest}${path}`, { signal: AbortSignal.timeout(20_000) });
        if (r.status === 429) throw new Error("HTTP 429 too many requests");
        if (!r.ok) throw new Error(`HTTP ${r.status} for ${path}`);
        return (await r.json()) as T;
      }, this.stats),
    );
  }

  /** A fetch that goes through the limiter and backoff, for SDK helpers that take one. */
  readonly limitedFetch = ((input: string | URL | Request, init?: RequestInit) =>
    this.limit(() =>
      withBackoff(async () => {
        this.stats.calls++;
        const r = await this.fetchImpl(input, init);
        if (r.status === 429) throw new Error("HTTP 429 too many requests");
        return r;
      }, this.stats),
    )) as typeof fetch;

  latestBlock(): Promise<bigint> {
    return this.call((p) => p.getBlockNumber({ cacheTime: 0 }));
  }

  /**
   * Every log of `addresses` in [from, to], in chunks aligned to 10,000 blocks so the cache
   * hits across scans. Stops after `maxChunks` chunks, newest first, and says so.
   */
  async logs(addresses: Address[], from: bigint, to: bigint, maxChunks: number): Promise<{ logs: RawLog[]; chunks: number; complete: boolean; from: bigint }> {
    const out: RawLog[] = [];
    let chunks = 0;
    let start = (to / LOG_CHUNK) * LOG_CHUNK;
    let lowest = to;
    const key = addresses.map((a) => a.toLowerCase()).sort().join(",");
    while (start + LOG_CHUNK - 1n >= from) {
      if (chunks >= maxChunks) return { logs: out, chunks, complete: false, from: lowest };
      const lo = start < from ? from : start;
      const hi = start + LOG_CHUNK - 1n > to ? to : start + LOG_CHUNK - 1n;
      const cacheKey = `${this.net.chainId}|${key}|${lo}|${hi}`;
      let got = LOG_CACHE.get(cacheKey);
      if (!got) {
        const raw = (await this.call((p) =>
          p.request({
            method: "eth_getLogs",
            params: [{ address: addresses, fromBlock: `0x${lo.toString(16)}`, toBlock: `0x${hi.toString(16)}` }],
          }),
        )) as { address: Address; topics: Hex[]; data: Hex; blockNumber: Hex; transactionHash: Hex; logIndex: Hex }[];
        got = raw.map((l) => ({
          address: l.address,
          topics: l.topics,
          data: l.data,
          blockNumber: BigInt(l.blockNumber),
          transactionHash: l.transactionHash,
          logIndex: Number(l.logIndex),
        }));
        // Only ranges well behind the head are final; a full chunk below that is cached.
        if (hi === start + LOG_CHUNK - 1n && hi + FINAL_DEPTH < to) LOG_CACHE.set(cacheKey, got);
      }
      out.push(...got);
      chunks++;
      lowest = lo;
      start -= LOG_CHUNK;
    }
    out.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
    return { logs: out, chunks, complete: true, from: lowest };
  }
}

/** Finalized log chunks, shared by every scan in this process. */
const LOG_CACHE = new Map<string, RawLog[]>();
/** Facts that never change once true (a closed task's state, a verified signature), by key. */
export const FINAL_CACHE = new Map<string, unknown>();
