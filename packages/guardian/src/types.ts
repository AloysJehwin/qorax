/**
 * The Guardian API shapes. The first block mirrors apps/web/src/data/sources.ts exactly (the
 * console reads these from GET /api/guardian/*); the second is the session's NDJSON stream
 * (POST /api/guardian/sessions), documented in docs/guardian.md.
 */

export type Hex = `0x${string}`;

/* ------------------------------------------------------------------ the console's shapes */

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

export type CashOutRule = { kind: "none" } | { kind: "price-below"; price: string } | { kind: "drawdown"; pct: number } | { kind: "at-expiry" };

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

/** The L2 receipt behind a paid tick (extra field, optional). */
export interface TickL2Receipt {
  txId: Hex;
  status: "sequenced" | "posted" | "final" | "challenged";
  batchIndex?: number;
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
  /** The tick's ML-DSA-87 signature verified against the provider key the chain holds. */
  verified: boolean;
  costUqor?: string;
  l2ReceiptId?: string;
  /* extra, optional */
  l2?: TickL2Receipt;
  /** Pool spot price (qUSD per qETH) from the same tick's pool.snapshot. */
  poolPrice?: number;
  /** Pool vs oracle, bps (positive: pool above the oracle). */
  deviationBps?: number;
  round?: string;
  sessionId?: string;
}

export type AgentRole = "watcher" | "analyst" | "executor";

export interface Decision {
  id: string;
  at: number;
  agent: AgentRole;
  action: "hold" | "rebalance" | "cash-out" | "refused";
  summary: string;
  withinMandate: boolean;
  oracleReportHash?: Hex;
  txHash?: Hex;
  /** The decision sealed and minted to the owner as an ERC-721 (the session report). */
  tokenId?: string;
  registry?: Hex;
  /* extra, optional */
  sessionId?: string;
  url?: string;
  /** True for the executor's deliberate over-cap probe (a test of the mandate, not a strategy). */
  probe?: boolean;
}

export interface GuardianAgent {
  role: AgentRole;
  address?: Hex;
  status: "idle" | "watching" | "computing" | "executing" | "paused" | "failed";
  lastActionAt?: number;
  callsToday?: number;
  spentUqor?: string;
}

/* ------------------------------------------------------------------ the session stream */

export interface SessionRequest {
  /** Default: the owner's first vault. */
  vault?: Hex;
  minutes: number;
  tickSeconds: number;
}

/** A paid L2 receipt as the watcher saw it. */
export interface PaidCall {
  capability: string;
  txId: Hex;
  amountWei: string;
  sequencedAt: number;
  status: TickL2Receipt["status"];
  batchIndex?: number;
}

export interface SessionSummary {
  sessionId: string;
  vault: Hex;
  startedAt: number;
  endedAt: number;
  ticks: number;
  paidCalls: number;
  dataSpentWei: string;
  dataBudgetWei: string;
  dataBudgetExhausted: boolean;
  trades: number;
  refusals: number;
  decisions: number;
  l2Batches: number[];
  /** Risk runs in the sandbox (data.analyze) that succeeded / were attempted. */
  riskRuns: { ok: number; attempted: number; backend?: string; note?: string };
  sealed?: { tokenId: string; registry: Hex; url: string };
  stoppedBy: "time" | "stop" | "data-budget" | "mandate" | "error";
}

/**
 * One line of the NDJSON stream. Every event has `type`, `at` (ms epoch) and `sessionId`;
 * the rest is the event's payload, flat. "setup" is an extra type (owner deposit, windows,
 * the session's TaskEscrow task); a reader that does not know it can skip it.
 */
export type GuardianEvent =
  | ({ type: "tick" } & OracleTick & { at: number; sessionId: string; seq: number; costUqor: string })
  | {
      type: "snapshot";
      at: number;
      sessionId: string;
      seq: number;
      block: number;
      poolPrice: number;
      reserve0: string;
      reserve1: string;
      /** The snapshot's ML-DSA-87 signature checked against the oracle provider's key on chain. */
      verified: boolean;
      costUqor: string;
      l2ReceiptId?: string;
      deviationBps?: number;
      depth1pctQeth?: string;
      depth1pctQusd?: string;
    }
  | {
      type: "analysis";
      at: number;
      sessionId: string;
      seq: number;
      oraclePrice: number;
      poolPrice: number;
      deviationBps: number;
      /** Price impact of a trade the size of the per-trade cap, each way, bps. */
      impactAtCapBps: { sellQeth: number; sellQusd: number };
      /** Rolling volatility of the oracle price: stdev of tick-to-tick log returns, bps. */
      volatilityBps: number;
      remainingDailyQusd: string;
      dataSpentQor: string;
      dataBudgetQor: string;
      recommendation: "hold" | "rebalance" | "cash-out";
      reason: string;
      /** Every K ticks: the sandboxed risk run (data.analyze through the gateway). */
      risk?: { ok: boolean; backend?: string; result?: unknown; note?: string };
    }
  | ({ type: "decision" } & Decision & { sessionId: string })
  | {
      type: "trade";
      at: number;
      sessionId: string;
      kind: "rebalance" | "cash-out";
      txHash: Hex;
      url: string;
      zeroForOne: boolean;
      amountIn: string;
      amountOut: string;
      oraclePrice: string;
      executionPrice: string;
      spentTodayQusd: string;
      round: string;
      gasUsed: string;
      costQor: string;
    }
  | {
      type: "refusal";
      at: number;
      sessionId: string;
      reason: string;
      /** describeRefusal(): the refusal in plain words. */
      plain: string;
      /** "simulation": eth_call before sending; "chain": a mined transaction the vault reverted. */
      source: "simulation" | "chain";
      probe: boolean;
      txHash?: Hex;
      url?: string;
      gasUsed?: string;
      costQor?: string;
    }
  | {
      type: "l2batch";
      at: number;
      sessionId: string;
      index: number;
      postedTx: Hex;
      url?: string;
      payments?: number;
      feeWei?: string;
      status: "pending" | "final" | "rejected";
      /** How many of this session's paid calls it settled. */
      sessionPayments: number;
      /** Their L2 receipt ids (the ticks' l2ReceiptId). */
      receiptIds?: Hex[];
    }
  | {
      type: "sealed";
      at: number;
      sessionId: string;
      tokenId: string;
      registry: Hex;
      txHash: Hex;
      url: string;
      taskId: Hex;
      contentHash: Hex;
      sealedHash: Hex;
      dataTx?: Hex;
      dataUrl?: string;
      bytes: number;
      sealedBytes: number;
    }
  | { type: "setup"; at: number; sessionId: string; step: string; detail: string; txHash?: string; url?: string }
  | { type: "error"; at: number; sessionId: string; stage: string; message: string }
  | { type: "done"; at: number; sessionId: string; summary: SessionSummary };

export type GuardianEventType = GuardianEvent["type"];
export const GUARDIAN_EVENT_TYPES: GuardianEventType[] = ["tick", "snapshot", "analysis", "decision", "trade", "refusal", "l2batch", "sealed", "setup", "error", "done"];
