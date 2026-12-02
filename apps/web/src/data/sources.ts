/**
 * Typed adapters for the Guardian screens. `data/register.ts` wires them to the backend at
 * startup (`/api/guardian/*` and `/api/l2/*`); a source whose endpoint is missing shows a
 * labelled "backend not reachable" state, never invented numbers:
 *
 *   registerGuardianSources(guardianSourcesFrom(api));   // data/guardianApi.ts
 *   registerL2Source(l2SourceFrom(api, accounts));        // data/guardianApi.ts
 *
 * Every function is read-only except `submitMandate`, which goes through the wallet
 * (data/mandateFlow.ts).
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { BackendMissing } from "./backend.ts";

export type Hex = `0x${string}`;

/** What a screen shows for one source. `awaiting` names who wires it. */
export type Loadable<T> =
  | { state: "awaiting"; reason: string }
  | { state: "loading" }
  | { state: "error"; error: string }
  | { state: "ready"; data: T };

/* ------------------------------------------------------------------ Guardian (agents B, C, lead) */

export interface TokenRef {
  symbol: string;
  address: Hex;
  decimals: number;
}

export interface PoolRef {
  id: string;
  /** AMM pair contract. */
  address: Hex;
  token0: TokenRef;
  token1: TokenRef;
  feeBps: number;
  label: string;
}

export type CashOutRule =
  | { kind: "none" }
  | { kind: "price-below"; price: string }
  | { kind: "drawdown"; pct: number }
  | { kind: "at-expiry" };

/** The mandate as the owner fills it in (New mandate). Amounts are decimal strings in token units. */
export interface MandateDraft {
  pool: string;
  maxPerTx: string;
  maxPerDay: string;
  maxSlippageBps: number;
  cashOut: CashOutRule;
  /** x402 data budget for oracle ticks and pool snapshots, in QOR. */
  dataBudgetQor: string;
  dataPerCallQor: string;
  maxDataCalls: number;
  expiryHours: number;
}

/** A mandate as the MandateVault stores it. */
export interface Mandate extends MandateDraft {
  id: Hex;
  owner: Hex;
  vault: Hex;
  createdBlock: number;
  /** unix seconds */
  expiresAt: number;
  status: "active" | "paused" | "expired" | "revoked";
  txHash: Hex;
  spentToday: string;
  dataSpentQor: string;
}

export interface Position {
  mandateId: Hex;
  pool: PoolRef;
  amount0: string;
  amount1: string;
  valueQusd: string;
  updatedBlock: number;
}

/** One ML-DSA-87-signed oracle tick bought over x402 (paid on the L2). */
export interface OracleTick {
  id: string;
  /** ms epoch */
  at: number;
  block?: number;
  pair: string;
  price: number;
  signer: Hex;
  /** pqcVerify accepted the tick's signature. */
  verified: boolean;
  costUqor?: string;
  l2ReceiptId?: string;
  /** The L2 receipt that paid for this tick (x402 over the QoreAgent L2). */
  l2?: { txId: string; status: string; batchIndex?: number };
  /** The AMM pool's price at the same moment, and its gap from the oracle in basis points. */
  poolPrice?: number;
  deviationBps?: number;
}

export interface Decision {
  id: string;
  at: number;
  agent: "watcher" | "analyst" | "executor";
  action: "hold" | "rebalance" | "cash-out" | "refused";
  summary: string;
  withinMandate: boolean;
  oracleReportHash?: Hex;
  txHash?: Hex;
  /** The decision sealed and minted to the owner as an ERC-721. */
  tokenId?: string;
  registry?: Hex;
}

export interface GuardianAgent {
  role: "watcher" | "analyst" | "executor";
  address?: Hex;
  status: "idle" | "watching" | "computing" | "executing" | "paused" | "failed";
  lastActionAt?: number;
  callsToday?: number;
  spentUqor?: string;
}

export interface GuardianSources {
  /** Agent B: MandateVault reads for the connected owner. */
  mandates?: () => Promise<Mandate[]>;
  positions?: () => Promise<Position[]>;
  /** Agent B: pools the vault may trade (AMM pairs). */
  pools?: () => Promise<PoolRef[]>;
  /** Agent B + C: encode the mandate and have the wallet sign and send it. */
  submitMandate?: (m: MandateDraft) => Promise<{ txHash: Hex; mandateId: Hex }>;
  /** Agent B (PQ oracle) / A (L2 receipts): latest ticks, newest last. */
  oracleTicks?: (pair: string, limit: number) => Promise<OracleTick[]>;
  /** Lead: watcher/analyst/executor decisions, sealed as ERC-721. */
  decisions?: () => Promise<Decision[]>;
  agents?: () => Promise<GuardianAgent[]>;
}

/* ------------------------------------------------------------------ L2 (agent A) */

export interface L2Info {
  rollupId: string;
  label: string;
  challengeWindowSec: number;
  status: string;
  createdHeight?: number;
  creator?: string;
  executionVm?: string;
  da?: string;
  /** True when the settlement layer is a local simulation (label it in the UI). */
  simulated?: boolean;
  /** QoreAgent L2: rollup contract, sequencer id, and the QoreSign chain id it accepts. */
  rollup?: string;
  sequencerId?: string;
  cosmosChainId?: string;
  evmChainId?: number;
}

export interface L2Batch {
  index: number;
  stateRoot: string;
  prevStateRoot: string;
  txCount: number;
  dataHash: string;
  status: string;
  submittedHeight: number;
  /** unix seconds */
  submittedTime?: number;
  finalizedHeight?: number;
  withdrawalsRoot?: string;
  inbox?: [number, number];
  l1Tx?: string;
  /** QoreAgent L2: when the challenge window ends (unix seconds). */
  finalTime?: number;
  /** Payments the batch settled (each voucher covers every payment of its pair since the last batch). Unknown for batches rebuilt from L1. */
  payments?: number;
  /** Cumulative vouchers in the batch, one per payer and payee. */
  vouchers?: number;
  dataBytes?: number;
  gasUsed?: string;
  feeWei?: string;
  l1TxUrl?: string;
  sequencer?: string;
}

export interface L2Receipt {
  id: string;
  batchIndex?: number;
  payer: string;
  payee: string;
  amountUqor: string;
  capability?: string;
  /** ms epoch */
  at: number;
  signatureVerified: boolean;
  /** QoreAgent L2: sequenced (receipt signed) -> posted (in a batch on L1) -> final. */
  status?: "sequenced" | "posted" | "final" | "challenged";
  amountWei?: string;
  /** True when the receipt carries the sequencer's ML-DSA-87 signature (checked by the payee). */
  sequencerSigned?: boolean;
}

export interface L2Challenge {
  id: string;
  batchIndex: number;
  challenger: string;
  status: "open" | "upheld" | "rejected";
  openedHeight: number;
  tx?: string;
  /** "previous": AgentRollup v1, kept as history (docs/l2.md). */
  contract?: "current" | "previous";
  rollup?: string;
  reason?: string;
}

export interface L2Withdrawal {
  id: string;
  account: string;
  to: string;
  amountUqor: string;
  batchIndex: number;
  status: "pending" | "claimable" | "claimed";
  /** unix seconds */
  claimableAt?: number;
  tx?: string;
  /** Exit id "<batch>:<index>" when batched. */
  exitId?: string;
  amountWei?: string;
}

/** The sequencer's live state (QoreAgent L2 `/l2/status`). */
export interface L2Status {
  tip: number | null;
  liveBatches: number;
  pendingPayments: number;
  receipts: number;
  deposits: number;
  blockedBy?: string;
  lastPost?: { index: number; tx: string; payments: number };
}

export interface L2Source {
  info(): Promise<L2Info>;
  batches(): Promise<L2Batch[]>;
  receipts?(): Promise<L2Receipt[]>;
  challenges?(): Promise<L2Challenge[]>;
  withdrawals?(): Promise<L2Withdrawal[]>;
  /** Receipts of one account (payer or payee), newest first. */
  receiptsOf?(address: string): Promise<L2Receipt[]>;
  status?(): Promise<L2Status>;
}

/* ------------------------------------------------------------------ registry */

let guardian: GuardianSources = {};
let qoraxL2: L2Source | undefined;
let version = 0;
const listeners = new Set<() => void>();
const bump = () => {
  version += 1;
  for (const l of listeners) l();
};

export function registerGuardianSources(s: Partial<GuardianSources>): void {
  guardian = { ...guardian, ...s };
  bump();
}

export function registerL2Source(s: L2Source): void {
  qoraxL2 = s;
  bump();
}

export const sources = {
  guardian: () => guardian,
  l2: () => qoraxL2,
};

/** Re-render when a source is registered. */
export function useSourcesVersion(): number {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => version,
  );
}

/**
 * Load one source. `fn` undefined means not wired yet: the result is `awaiting` with the
 * given reason. `intervalMs` re-reads while mounted.
 */
export function useLoadable<T>(fn: (() => Promise<T>) | undefined, awaitingReason: string, deps: unknown[] = [], intervalMs?: number): Loadable<T> {
  const v = useSourcesVersion();
  const [state, setState] = useState<Loadable<T>>(fn ? { state: "loading" } : { state: "awaiting", reason: awaitingReason });
  useEffect(() => {
    if (!fn) {
      setState({ state: "awaiting", reason: awaitingReason });
      return;
    }
    let live = true;
    const load = () =>
      fn()
        .then((data) => live && setState({ state: "ready", data }))
        .catch((e: unknown) => {
          if (!live) return;
          // An endpoint that is not there (404, or no backend at all) is "not reachable", not a failure.
          if (e instanceof BackendMissing) setState({ state: "awaiting", reason: e.message });
          else setState({ state: "error", error: e instanceof Error ? e.message : String(e) });
        });
    setState((s) => (s.state === "ready" ? s : { state: "loading" }));
    void load();
    const t = intervalMs ? setInterval(() => void load(), intervalMs) : undefined;
    return () => {
      live = false;
      if (t) clearInterval(t);
    };
    // fn identity changes every render; the caller lists what it depends on
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v, Boolean(fn), awaitingReason, intervalMs, ...deps]);
  return state;
}
