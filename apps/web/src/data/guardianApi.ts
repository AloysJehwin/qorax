/**
 * Typed fetchers for the Guardian runner (`/api/guardian/*`) and the QoreAgent L2
 * (`/api/l2/*`), and the mappers from the sequencer's wire shapes to the console's types
 * (data/sources.ts). Pure: tested with fixtures in guardianApi.test.ts.
 *
 * Shapes:
 *   GET  /api/guardian/pools                    PoolRef[]
 *   GET  /api/guardian/mandates                 Mandate[]
 *   GET  /api/guardian/positions                Position[]
 *   GET  /api/guardian/ticks?pair=&limit=       OracleTick[] (oldest first), each optionally with l2, poolPrice, deviationBps
 *   GET  /api/guardian/decisions?limit=         Decision[]
 *   GET  /api/guardian/agents                   GuardianAgent[]
 *   POST /api/guardian/sessions                 { vault?, minutes, tickSeconds } -> NDJSON GuardianEvent stream
 *   POST /api/guardian/sessions/stop
 *   GET  /api/l2/info | status | batches?limit= | receipts/<addr>?limit= | balance/<addr> | exits/<addr> | exit/<id> | nonce/<addr>
 *   POST /api/l2/withdraw                       { account, recipient, amountWei, nonce, sig } -> { exitId, claimableAt, batchIndex? }
 */
import type { Backend } from "./backend.ts";
import type {
  Decision,
  GuardianAgent,
  GuardianSources,
  L2Batch,
  L2Challenge,
  L2Info,
  L2Receipt,
  L2Source,
  L2Status,
  L2Withdrawal,
  Mandate,
  OracleTick,
  PoolRef,
  Position,
} from "./sources.ts";

/* ------------------------------------------------------------------ wire shapes (apps/rollup) */

/** `GET /l2/info` */
export interface SeqInfo {
  rollup: string;
  chainId: number;
  sequencerId: string;
  cosmosChainId?: string;
  publicKey?: string;
  challengeWindow: number;
  batch?: { intervalMs: number; maxOps: number };
}

/** `GET /l2/status` */
export interface SeqStatus {
  rollup: string;
  chainId: number;
  sequencerId: string;
  l1: string;
  liveBatches: number;
  tip: number | null;
  stateRoot: string;
  pendingEvents: number;
  pendingPayments: number;
  receipts: number;
  deposits: number;
  blockedBy?: string;
  lastPost?: { index: number; tx: string; payments: number };
}

/** `GET /l2/batches` (newest first) */
export interface SeqBatch {
  index: number;
  stateRoot: string;
  txCount: number;
  postedTx: string;
  postedAt: number;
  finalAt: number;
  status: "pending" | "final" | "rejected";
  payments?: number;
  vouchers?: number;
  dataBytes?: number;
  gasUsed?: string;
  feeWei?: string;
  sequencer?: string;
  url?: string;
}

/** `GET /l2/receipts/<addr>` (newest first) and `GET /l2/tx/<id>` */
export interface SeqReceipt {
  txId: string;
  payer: string;
  payee: string;
  amountWei: string;
  memo: string;
  sequencedAt: number;
  batchIndex?: number;
  status: "sequenced" | "posted" | "final" | "challenged";
  cumulativeWei?: string;
  sequencer?: string;
  signature?: string;
}

/** `GET /l2/exits/<addr>` and `GET /l2/exit/<id>` */
export interface SeqExit {
  exitId: string;
  batchIndex: number;
  withdrawalIndex: number;
  account: string;
  recipient: string;
  amountWei: string;
  nonce: string;
  proof: string[];
  claimableAt: number;
  final: boolean;
  claimed?: boolean;
}

/* ------------------------------------------------------------------ mappers */

/** wei (decimal string) to micro-QOR (decimal string), truncated. */
export const weiToUqor = (wei: string | bigint | undefined): string => {
  try {
    return (BigInt(wei ?? 0) / 1_000_000_000_000n).toString();
  } catch {
    return "0";
  }
};

/** wei to a QOR number, for display and sums (6 decimals kept). */
export const weiToQorNumber = (wei: string | bigint | undefined): number => Number(weiToUqor(wei)) / 1e6;

export function mapL2Info(info: SeqInfo, label = "AgentRollup v2 · QoreAgent L2"): L2Info {
  return {
    rollupId: info.rollup,
    label,
    challengeWindowSec: info.challengeWindow,
    status: "active",
    executionVm: "AgentRollup (EVM settlement)",
    da: "L1 calldata",
    simulated: false,
    rollup: info.rollup,
    sequencerId: info.sequencerId,
    ...(info.cosmosChainId ? { cosmosChainId: info.cosmosChainId } : {}),
    evmChainId: info.chainId,
  };
}

export function mapL2Status(s: SeqStatus): L2Status {
  return {
    tip: s.tip,
    liveBatches: s.liveBatches,
    pendingPayments: s.pendingPayments,
    receipts: s.receipts,
    deposits: s.deposits,
    ...(s.blockedBy ? { blockedBy: s.blockedBy } : {}),
    ...(s.lastPost ? { lastPost: s.lastPost } : {}),
  };
}

export function mapL2Batch(b: SeqBatch): L2Batch {
  return {
    index: b.index,
    stateRoot: b.stateRoot,
    prevStateRoot: "",
    txCount: b.txCount,
    dataHash: "",
    status: b.status,
    submittedHeight: 0,
    submittedTime: b.postedAt,
    finalTime: b.finalAt,
    ...(b.postedTx && b.postedTx !== "0x" ? { l1Tx: b.postedTx } : {}),
    ...(b.url ? { l1TxUrl: b.url } : {}),
    ...(b.payments !== undefined ? { payments: b.payments } : {}),
    ...(b.vouchers !== undefined ? { vouchers: b.vouchers } : {}),
    ...(b.dataBytes !== undefined ? { dataBytes: b.dataBytes } : {}),
    ...(b.gasUsed !== undefined ? { gasUsed: b.gasUsed } : {}),
    ...(b.feeWei !== undefined ? { feeWei: b.feeWei } : {}),
    ...(b.sequencer ? { sequencer: b.sequencer } : {}),
  };
}

export function mapL2Receipt(r: SeqReceipt): L2Receipt {
  return {
    id: r.txId,
    ...(r.batchIndex !== undefined ? { batchIndex: r.batchIndex } : {}),
    payer: r.payer,
    payee: r.payee,
    amountUqor: weiToUqor(r.amountWei),
    amountWei: r.amountWei,
    ...(r.memo ? { capability: r.memo } : {}),
    at: r.sequencedAt * 1000,
    // The browser does not re-check ML-DSA-87; the payee (gateway) checks the sequencer's signature.
    signatureVerified: false,
    sequencerSigned: Boolean(r.signature && r.signature.length > 2),
    status: r.status,
  };
}

export function mapL2Exit(e: SeqExit, nowSec: number): L2Withdrawal {
  return {
    id: e.exitId,
    exitId: e.exitId,
    account: e.account,
    to: e.recipient,
    amountUqor: weiToUqor(e.amountWei),
    amountWei: e.amountWei,
    batchIndex: e.batchIndex,
    status: e.claimed ? "claimed" : e.final || nowSec >= e.claimableAt ? "claimable" : "pending",
    claimableAt: e.claimableAt,
  };
}

/**
 * AgentRollup v1 history (docs/l2.md §5): the deliberately invalid batch 21 from the test
 * sequencer, caught by the watchtower and rejected on chain. Kept as "previous contract".
 */
export const AGENT_ROLLUP_V1 = "0x733F3D2f021A6e1f75f6D2c694d015e9cAE36429";
export const V1_CHALLENGES: L2Challenge[] = [
  {
    id: "v1:21:0",
    batchIndex: 21,
    // The owner account (0xE60E…32d4 in docs/l2.md) relayed the watchtower's challenge; the page fills its full address from /api/status.
    challenger: "",
    status: "upheld",
    openedHeight: 0,
    tx: "0x9fc78a318a41fb4f567f6f09b18bca8008f245411a30e63dcf7b44b9b2338622",
    contract: "previous",
    rollup: AGENT_ROLLUP_V1,
    reason: "step 0: the voucher was signed with the test sequencer's key, not the payer's; pqcVerify refused it. Batch 21 rejected, 0.5 QOR of bond to the challenger.",
  },
];

/** On the current contract a rejected batch is the trace of an upheld challenge (the API has no challenge list). */
export function challengesFromBatches(batches: L2Batch[], rollup?: string): L2Challenge[] {
  return batches
    .filter((b) => b.status === "rejected")
    .map((b) => ({
      id: `cur:${b.index}`,
      batchIndex: b.index,
      challenger: "",
      status: "upheld" as const,
      openedHeight: 0,
      contract: "current" as const,
      ...(rollup ? { rollup } : {}),
      reason: "batch rejected on chain after a challenge",
    }));
}

/** Cost per settled payment, from the batches' own fees (gas used x price, read from L1). */
export function costPerCharge(batches: L2Batch[]): { payments: number; batches: number; feeQor: number; perChargeQor: number | undefined } {
  let payments = 0;
  let fee = 0n;
  let n = 0;
  for (const b of batches) {
    if (!b.feeWei || !b.payments) continue;
    payments += b.payments;
    fee += BigInt(b.feeWei);
    n += 1;
  }
  const feeQor = weiToQorNumber(fee);
  return { payments, batches: n, feeQor, perChargeQor: payments ? feeQor / payments : undefined };
}

/** Measured on the testnet, docs/l2.md §6 (2026-12-01 21:55 UTC, gas price 112.5 gwei). */
export const MEASURED_L2_COST = {
  measuredOn: "2026-12-01",
  measuredAt: "21:55 UTC",
  source: "docs/l2.md §6, pnpm rollup l2 bench",
  l1ChargeQor: 0.029,
  batchQor: 0.0534,
  rows: [
    { label: "Main run, 50 payments per batch", payments: 200, batches: 4, perChargeQor: 0.00107, vsL1: "27x cheaper" },
    { label: "Small batches (1 to 7 payments)", payments: 44, batches: 15, perChargeQor: 0.0182, vsL1: "1.6x cheaper" },
    { label: "Every payment", payments: 244, batches: 19, perChargeQor: 0.0042, vsL1: "7x cheaper" },
  ],
} as const;

/* ------------------------------------------------------------------ fetchers */

const q = encodeURIComponent;

export function guardianApi(b: Backend) {
  return {
    pools: () => b.get<PoolRef[]>("/api/guardian/pools"),
    mandates: () => b.get<Mandate[]>("/api/guardian/mandates"),
    positions: () => b.get<Position[]>("/api/guardian/positions"),
    ticks: (pair: string, limit = 200) => b.get<OracleTick[]>(`/api/guardian/ticks?pair=${q(pair)}&limit=${limit}`),
    decisions: (limit = 100) => b.get<Decision[]>(`/api/guardian/decisions?limit=${limit}`),
    agents: () => b.get<GuardianAgent[]>("/api/guardian/agents"),
    startSession: (body: { vault?: string; minutes: number; tickSeconds: number }, onEvent: (e: GuardianEvent) => void, signal?: AbortSignal) =>
      b.stream("/api/guardian/sessions", body, (o) => onEvent(normalizeEvent(o)), signal),
    stopSession: () => b.post<{ ok?: boolean; stopped?: boolean }>("/api/guardian/sessions/stop", {}),
  };
}
export type GuardianApi = ReturnType<typeof guardianApi>;

export function l2Api(b: Backend) {
  return {
    info: () => b.get<SeqInfo>("/api/l2/info"),
    status: () => b.get<SeqStatus>("/api/l2/status"),
    batches: (limit = 50) => b.get<SeqBatch[]>(`/api/l2/batches?limit=${limit}`),
    receipts: (address: string, limit = 100) => b.get<SeqReceipt[]>(`/api/l2/receipts/${q(address)}?limit=${limit}`),
    balance: (address: string) => b.get<{ pending: string; finalized: string }>(`/api/l2/balance/${q(address)}`),
    exits: (address: string) => b.get<SeqExit[]>(`/api/l2/exits/${q(address)}`),
    exit: (id: string) => b.get<SeqExit>(`/api/l2/exit/${q(id)}`),
    nonce: (address: string) => b.get<{ nonce: string }>(`/api/l2/nonce/${q(address)}`),
    withdraw: (body: { account: string; recipient: string; amountWei: string; nonce: string; sig: string }) =>
      b.post<{ exitId: string; claimableAt: number; batchIndex?: number }>("/api/l2/withdraw", body),
  };
}
export type L2Api = ReturnType<typeof l2Api>;

/** The Guardian screens' sources, backed by the runner's endpoints. `submitMandate` lives in mandateFlow.ts (it needs the wallet). */
export function guardianSourcesFrom(api: GuardianApi): Partial<GuardianSources> {
  return {
    pools: api.pools,
    mandates: api.mandates,
    positions: api.positions,
    oracleTicks: (pair, limit) => api.ticks(pair, limit),
    decisions: () => api.decisions(100),
    agents: api.agents,
  };
}

/** The L2 explorer's source: the sequencer through /api/l2, for the accounts the console follows (agent, gateway, you). */
export function l2SourceFrom(api: L2Api, accounts: () => string[], now: () => number = () => Math.floor(Date.now() / 1000)): L2Source {
  const unique = () => [...new Map(accounts().filter(Boolean).map((a) => [a.toLowerCase(), a] as const)).values()];
  return {
    info: () => api.info().then((i) => mapL2Info(i)),
    status: () => api.status().then(mapL2Status),
    batches: () => api.batches(50).then((bs) => bs.map(mapL2Batch)),
    receiptsOf: (address) => api.receipts(address, 200).then((rs) => rs.map(mapL2Receipt)),
    async receipts() {
      const lists = await Promise.all(unique().map((a) => api.receipts(a, 200).catch(() => [] as SeqReceipt[])));
      const byId = new Map<string, L2Receipt>();
      for (const r of lists.flat()) byId.set(r.txId, mapL2Receipt(r));
      return [...byId.values()].sort((x, y) => y.at - x.at);
    },
    async withdrawals() {
      const lists = await Promise.all(unique().map((a) => api.exits(a).catch(() => [] as SeqExit[])));
      const byId = new Map<string, SeqExit>();
      for (const e of lists.flat()) byId.set(e.exitId, e);
      // exits/<addr> does not say whether a final exit was paid: ask exit/<id> for those (a few at most).
      const out = await Promise.all(
        [...byId.values()].map(async (e) => (e.final && e.claimed === undefined ? await api.exit(e.exitId).catch(() => e) : e)),
      );
      return out.map((e) => mapL2Exit(e, now())).sort((x, y) => y.batchIndex - x.batchIndex);
    },
    async challenges() {
      const bs = await api.batches(200).catch(() => [] as SeqBatch[]);
      return [...challengesFromBatches(bs.map(mapL2Batch)), ...V1_CHALLENGES];
    },
  };
}

/* ------------------------------------------------------------------ the session stream */

export type GuardianEventType = "tick" | "snapshot" | "analysis" | "decision" | "trade" | "refusal" | "l2batch" | "sealed" | "error" | "done";

/** One line of `POST /api/guardian/sessions`: `{ type, at, ...payload }`, `at` normalized to ms. */
export interface GuardianEvent {
  type: GuardianEventType | (string & {});
  at: number;
  [k: string]: unknown;
}

/** ms epoch from a number (s or ms) or an ISO string. */
export function toMs(v: unknown, fallback = Date.now()): number {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string") {
    const n = Number(v);
    if (v.trim() && Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
    const d = Date.parse(v);
    if (!Number.isNaN(d)) return d;
  }
  return fallback;
}

export function normalizeEvent(o: unknown): GuardianEvent {
  const e = (o && typeof o === "object" ? o : { type: "error", error: String(o) }) as Record<string, unknown>;
  const type = typeof e.type === "string" ? e.type : e.ok === false ? "error" : "unknown";
  return { ...e, type, at: toMs(e.at) } as GuardianEvent;
}

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** The first numeric field among `keys` (numbers, or numeric strings). */
export function pickNum(o: Record<string, unknown> | undefined, ...keys: string[]): number | undefined {
  if (!o) return undefined;
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

export function pickStr(o: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  if (!o) return undefined;
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v) return v;
    if (typeof v === "number" || typeof v === "bigint") return String(v);
  }
  return undefined;
}

/** The tick in a "tick" event: `{ tick: OracleTick }` or the tick's fields on the event itself. */
export function tickFromEvent(e: GuardianEvent): OracleTick | undefined {
  const t = obj(e.tick) ?? e;
  const price = pickNum(t, "price", "oraclePrice");
  if (price === undefined) return undefined;
  const l2raw = obj(t.l2) ?? obj(e.l2);
  const l2 = l2raw && pickStr(l2raw, "txId", "id") ? { txId: pickStr(l2raw, "txId", "id")!, status: pickStr(l2raw, "status") ?? "sequenced", ...(pickNum(l2raw, "batchIndex") !== undefined ? { batchIndex: pickNum(l2raw, "batchIndex")! } : {}) } : undefined;
  const costWei = pickStr(t, "costWei") ?? pickStr(e, "costWei");
  const costUqor = pickStr(t, "costUqor") ?? (costWei ? weiToUqor(costWei) : undefined);
  const poolPrice = pickNum(t, "poolPrice") ?? pickNum(e, "poolPrice");
  const deviationBps = pickNum(t, "deviationBps") ?? pickNum(e, "deviationBps");
  const block = pickNum(t, "block");
  return {
    id: pickStr(t, "id") ?? l2?.txId ?? `${e.at}-${price}`,
    at: toMs(t.at, e.at),
    pair: pickStr(t, "pair") ?? "ETH/USD",
    price,
    signer: (pickStr(t, "signer") ?? "0x") as OracleTick["signer"],
    verified: t.verified === true,
    ...(block !== undefined ? { block } : {}),
    ...(costUqor ? { costUqor } : {}),
    ...(l2 ? { l2, l2ReceiptId: l2.txId } : pickStr(t, "l2ReceiptId") ? { l2ReceiptId: pickStr(t, "l2ReceiptId")! } : {}),
    ...(poolPrice !== undefined ? { poolPrice } : {}),
    ...(deviationBps !== undefined ? { deviationBps } : {}),
  };
}

/** The decision in a "decision" event: `{ decision: Decision }` or flattened. */
export function decisionFromEvent(e: GuardianEvent): Decision {
  const d = obj(e.decision) ?? e;
  const action = pickStr(d, "action") ?? (e.type === "refusal" ? "refused" : "hold");
  return {
    id: pickStr(d, "id") ?? `${e.type}-${e.at}`,
    at: toMs(d.at, e.at),
    agent: (pickStr(d, "agent", "role") ?? "analyst") as Decision["agent"],
    action: action as Decision["action"],
    summary: pickStr(d, "summary", "reason", "message", "text") ?? action,
    withinMandate: d.withinMandate !== false && e.type !== "refusal",
    ...(pickStr(d, "oracleReportHash", "reportHash") ? { oracleReportHash: pickStr(d, "oracleReportHash", "reportHash") as Decision["oracleReportHash"] } : {}),
    ...(pickStr(d, "txHash", "tx") ? { txHash: pickStr(d, "txHash", "tx") as Decision["txHash"] } : {}),
    ...(pickStr(d, "tokenId") ? { tokenId: pickStr(d, "tokenId")! } : {}),
    ...(pickStr(d, "registry") ? { registry: pickStr(d, "registry") as Decision["registry"] } : {}),
  };
}

/** The live analysis numbers, whatever their exact field names. */
export function analysisFromEvent(e: GuardianEvent) {
  const a = obj(e.analysis) ?? e;
  return {
    deviationBps: pickNum(a, "deviationBps", "deviation"),
    depthQusd: pickNum(a, "depthQusd", "depth", "liquidityQusd", "depthQuote"),
    volatilityBps: pickNum(a, "volatilityBps", "volatility", "volBps"),
    remainingCapQusd: pickNum(a, "remainingCapQusd", "remainingToday", "capRemaining", "remainingCap", "remainingQusd"),
    poolPrice: pickNum(a, "poolPrice"),
    oraclePrice: pickNum(a, "oraclePrice", "price"),
    recommendation: pickStr(a, "recommendation", "action", "summary"),
  };
}

/** Where a transaction link points: the event's URL, else the explorer. */
export function txOf(e: Record<string, unknown> | undefined, explorer: string): { hash?: string; url?: string } {
  const hash = pickStr(e, "txHash", "tx", "hash", "postedTx");
  const url = pickStr(e, "url", "txUrl", "explorerUrl") ?? (hash && hash !== "0x" ? `${explorer}/tx/${hash}` : undefined);
  return { ...(hash ? { hash } : {}), ...(url ? { url } : {}) };
}
