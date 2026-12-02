/**
 * Read-only chain access for the UI: the EVM head (eth_blockNumber) and the latest blocks,
 * polled from the public QoreChain RPC. One poller is shared by every component that asks;
 * it pauses while the tab is hidden. Nothing here signs or sends a transaction.
 */
import { useEffect, useSyncExternalStore } from "react";

export interface ChainConfig {
  /** Short network name shown in the badge. */
  name: string;
  cosmosChainId: string;
  evmChainId: number;
  evmRpc: string;
  rest: string;
  explorer: string;
}

const env = import.meta.env as Record<string, string | undefined>;

/** QoreChain Diana testnet; endpoints can be overridden at build time (VITE_QORE_*). */
export const DIANA: ChainConfig = {
  name: "Diana",
  cosmosChainId: "qorechain-diana",
  evmChainId: 9800,
  evmRpc: env.VITE_QORE_EVM_RPC || "https://evm-testnet.qore.host",
  rest: env.VITE_QORE_REST || "https://api-testnet.qore.host",
  explorer: env.VITE_QORE_EXPLORER || "https://explore.qore.network",
};

export const explorerUrl = {
  address: (a: string, ex = DIANA.explorer) => `${ex}/address/${a}`,
  tx: (h: string, ex = DIANA.explorer) => `${ex}/tx/${h}`,
  block: (n: number | string, ex = DIANA.explorer) => `${ex}/block/${n}`,
  token: (a: string, ex = DIANA.explorer) => `${ex}/token/${a}`,
};

let rpcId = 0;
/** One JSON-RPC call to the EVM endpoint (read-only methods only). */
export async function rpc<T>(method: string, params: unknown[] = [], url = DIANA.evmRpc, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    signal,
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result as T;
}

/* ------------------------------------------------------------------ head */

export interface ChainHead {
  status: "connecting" | "live" | "stale";
  block?: number;
  /** When the head last moved (ms). */
  at?: number;
  error?: string;
}

export interface ChainBlock {
  number: number;
  hash: string;
  timestamp: number;
  txCount: number;
  gasUsed: number;
  miner: string;
}

const POLL_MS = 4000;
let head: ChainHead = { status: "connecting" };
let blocks: ChainBlock[] = [];
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let wantBlocks = 0;

function emit() {
  for (const l of listeners) l();
}

async function fetchBlock(n: number): Promise<void> {
  const b = await rpc<{ number: string; hash: string; timestamp: string; transactions: unknown[]; gasUsed: string; miner: string } | null>(
    "eth_getBlockByNumber",
    [`0x${n.toString(16)}`, false],
  );
  if (!b) return;
  const block: ChainBlock = {
    number: Number.parseInt(b.number, 16),
    hash: b.hash,
    timestamp: Number.parseInt(b.timestamp, 16),
    txCount: b.transactions.length,
    gasUsed: Number.parseInt(b.gasUsed, 16),
    miner: b.miner,
  };
  if (blocks.some((x) => x.number === block.number)) return;
  blocks = [block, ...blocks].sort((a, z) => z.number - a.number).slice(0, 40);
  emit();
}

async function poll(): Promise<void> {
  timer = undefined;
  if (typeof document !== "undefined" && document.hidden) {
    schedule();
    return;
  }
  try {
    const n = Number.parseInt(await rpc<string>("eth_blockNumber"), 16);
    if (n !== head.block) head = { status: "live", block: n, at: Date.now() };
    else if (head.status !== "live") head = { ...head, status: "live", error: undefined };
    emit();
    if (wantBlocks > 0) {
      // First use: backfill a few recent blocks so the feed is not empty while waiting.
      const from = blocks.length === 0 ? n - 7 : n;
      await Promise.all(Array.from({ length: n - from + 1 }, (_, i) => fetchBlock(from + i).catch(() => undefined)));
    }
  } catch (e) {
    head = { ...head, status: "stale", error: e instanceof Error ? e.message : String(e) };
    emit();
  }
  schedule();
}

function schedule() {
  if (listeners.size > 0 && !timer) timer = setTimeout(() => void poll(), POLL_MS);
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  if (listeners.size === 1 && !timer) void poll();
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

/** The live EVM block height (shared poller, every 4 s while visible). */
export function useChainHead(): ChainHead {
  return useSyncExternalStore(subscribe, () => head);
}

/** The latest blocks seen since the page opened, newest first (one header read per new head). */
export function useRecentBlocks(): ChainBlock[] {
  useEffect(() => {
    wantBlocks += 1;
    const n = head.block;
    if (n && blocks.length === 0) for (let i = 0; i < 8; i++) void fetchBlock(n - i).catch(() => undefined);
    return () => {
      wantBlocks -= 1;
    };
  }, []);
  return useSyncExternalStore(subscribe, () => blocks);
}

/* ------------------------------------------------------------------ formatting */

const isHex = (s: string) => /^0x[0-9a-fA-F]+$/.test(s);

/** 0x1ef2…69c0 / qor1yrnf…6stv / 8171C1D3…8562 */
export function shortHash(s: string, chars = 4): string {
  if (!s) return "";
  const head = isHex(s) ? 2 + chars : s.startsWith("qor") ? 4 + chars : chars + 2;
  return s.length > head + chars + 1 ? `${s.slice(0, head)}…${s.slice(-chars)}` : s;
}

export const formatInt = (n: number | bigint | string) => {
  const v = typeof n === "string" ? Number(n) : n;
  return typeof v === "bigint" ? v.toLocaleString("en-US") : Number.isFinite(v) ? v.toLocaleString("en-US") : String(n);
};

export function timeAgo(ms: number, now = Date.now()): string {
  const s = Math.round((now - ms) / 1000);
  const a = Math.abs(s);
  const t = a < 60 ? `${a}s` : a < 3600 ? `${Math.round(a / 60)}m` : a < 172800 ? `${Math.round(a / 3600)}h` : `${Math.round(a / 86400)}d`;
  return s >= 0 ? `${t} ago` : `in ${t}`;
}

export function duration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}
