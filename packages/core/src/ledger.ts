/**
 * The charges ledger: every charge the user's money paid, read from the chain (and the
 * rollup's sequencer), never from what an agent says it spent.
 *
 * Sources, one per kind:
 *   escrow-charge  TaskEscrow `Charged` events of tasks the user opened (pqcVerify-checked receipts)
 *   x402-payment   plain EVM transfers from the user or their agent to a capability's x402 payTo
 *   l2-payment     the rollup's receipts where the user or their agent paid (oracle ticks)
 *   vault-trade    the vault's `Rebalanced` / `CashedOut` events, priced against the oracle
 *   window-fee     the fee of each MsgOpenEVMWindow the user or agent signed
 *   gas-fee        the fee of every other transaction the user or agent signed
 *
 * Everything here is pure: the backend reads the chain and hands the raw facts in.
 */
import { getAddress } from "viem";

export type ChargeKind = "escrow-charge" | "x402-payment" | "l2-payment" | "vault-trade" | "window-fee" | "gas-fee";

export const CHARGE_KINDS: { kind: ChargeKind; label: string }[] = [
  { kind: "l2-payment", label: "L2 micro-payments" },
  { kind: "escrow-charge", label: "TaskEscrow charges" },
  { kind: "x402-payment", label: "x402 payments (L1)" },
  { kind: "vault-trade", label: "Vault trades (cost vs oracle)" },
  { kind: "window-fee", label: "EVM window fees" },
  { kind: "gas-fee", label: "Gas fees" },
];

export interface LedgerEntry {
  /** Unique within the ledger: tx hash plus a suffix. */
  id: string;
  kind: ChargeKind;
  /** ISO time, when known. */
  at?: string;
  block?: string;
  /** In base units of `asset` (18 decimals for QOR, qUSD and qETH). */
  amountWei: string;
  asset: string;
  /** 0x address whose balance paid. */
  payer: string;
  /** 0x address of the agent that spent, when an agent did. */
  agent?: string;
  capability?: string;
  /** Who was paid: a provider's 0x address, or "network" for fees. */
  provider?: string;
  tx?: string;
  url?: string;
  /** Where this fact came from. */
  source: string;
  note?: string;
}

const WEI_PER_UQOR = 1_000_000_000_000n;
const lower = (a: string | undefined) => (a ?? "").toLowerCase();
const shortType = (t: string) => t.split(".").pop() ?? t;

/** Map a price (wei) to the capabilities that charge it; charges carry no capability id. */
export function capabilityByPrice(caps: { id: string; priceUqor: string }[]): (amountWei: bigint) => string | undefined {
  const m = new Map<string, string[]>();
  for (const c of caps) {
    const k = (BigInt(c.priceUqor) * WEI_PER_UQOR).toString();
    m.set(k, [...(m.get(k) ?? []), c.id]);
  }
  return (amountWei) => m.get(amountWei.toString())?.join(" or ");
}

/* --------------------------------------------------------------- REST transactions */

export interface RestTx {
  txhash: string;
  height: string;
  timestamp?: string;
  code?: number;
  gas_used?: string;
  events?: { type: string; attributes: { key: string; value: string }[] }[];
  tx?: {
    body?: { messages?: Record<string, unknown>[] };
    auth_info?: { fee?: { amount?: { denom: string; amount: string }[]; gas_limit?: string } };
  };
}

export interface RestTxContext {
  /** The account whose transactions these are. */
  payer: { evm: string; cosmos: string };
  /** Set when `payer` is an agent spending for the user. */
  agent?: string;
  /** x402 payees (lowercase 0x) → provider label. */
  payTo: Map<string, string>;
  capabilityOf?: (amountWei: bigint) => string | undefined;
  explorer: string;
}

/** The 0x sender of a MsgEthereumTx (`from` is base64 of the 20 address bytes). */
function evmFrom(m: Record<string, unknown>): string | undefined {
  const f = m.from;
  if (typeof f !== "string") return undefined;
  if (/^0x[0-9a-fA-F]{40}$/.test(f)) return f;
  try {
    const b = Buffer.from(f, "base64");
    return b.length === 20 ? `0x${b.toString("hex")}` : undefined;
  } catch {
    return undefined;
  }
}

function attrs(tx: RestTx, type: string): Record<string, string>[] {
  return (tx.events ?? []).filter((e) => e.type === type).map((e) => Object.fromEntries(e.attributes.map((a) => [a.key, a.value])));
}

/**
 * The charges in one indexed transaction the payer signed: its fee (a window fee for
 * MsgOpenEVMWindow, a gas fee otherwise) and, for an EVM transfer to an x402 payTo, the payment.
 * Returns [] for transactions the payer did not sign (the REST query also matches internal senders).
 */
export function entriesFromRestTx(tx: RestTx, ctx: RestTxContext): LedgerEntry[] {
  const msgs = tx.tx?.body?.messages ?? [];
  const first = msgs[0];
  if (!first) return [];
  const type = String(first["@type"] ?? "");
  const isEvm = type.endsWith("MsgEthereumTx");
  const signer = isEvm ? evmFrom(first) : typeof first.sender === "string" ? first.sender : typeof first.from_address === "string" ? first.from_address : undefined;
  const mine = isEvm ? lower(signer) === lower(ctx.payer.evm) : signer === ctx.payer.cosmos;
  if (!mine) return [];

  const base = {
    at: tx.timestamp,
    block: tx.height,
    payer: getAddress(ctx.payer.evm),
    ...(ctx.agent ? { agent: getAddress(ctx.agent) } : {}),
    tx: isEvm ? (attrs(tx, "ethereum_tx").find((a) => a.ethereumTxHash)?.ethereumTxHash ?? tx.txhash) : tx.txhash,
  };
  const url = `${ctx.explorer}/tx/${base.tx}`;
  const out: LedgerEntry[] = [];

  // The fee. Native: the fee in uqor. EVM: the deducted fee the `tx` event reports, in wei
  // (labelled uqor by the node, but 18-decimal), else gas used times the offered price.
  let feeWei = 0n;
  if (isEvm) {
    const reported = attrs(tx, "tx").map((a) => a.fee).find(Boolean);
    const n = reported ? BigInt(reported.replace(/[a-z]+$/i, "") || "0") : 0n;
    if (n > 0n) feeWei = n;
    else {
      const offered = tx.tx?.auth_info?.fee?.amount?.find((x) => x.denom === "aqor");
      const limit = BigInt(tx.tx?.auth_info?.fee?.gas_limit ?? "0");
      const used = BigInt(attrs(tx, "ethereum_tx").map((a) => a.txGasUsed).find(Boolean) ?? tx.gas_used ?? "0");
      if (offered && limit > 0n) feeWei = (BigInt(offered.amount) * used) / limit;
    }
  } else {
    const uqor = tx.tx?.auth_info?.fee?.amount?.find((x) => x.denom === "uqor")?.amount ?? "0";
    feeWei = BigInt(uqor) * WEI_PER_UQOR;
  }
  const failed = (tx.code ?? 0) !== 0;
  if (feeWei > 0n) {
    const isWindow = type.endsWith("MsgOpenEVMWindow");
    out.push({
      ...base,
      id: `${base.tx}:fee`,
      kind: isWindow ? "window-fee" : "gas-fee",
      amountWei: feeWei.toString(),
      asset: "QOR",
      provider: "network",
      url,
      source: "QoreChain REST transaction index",
      note: `${isWindow ? "open EVM window" : shortType(type)}${msgs.length > 1 ? ` +${msgs.length - 1} more` : ""}${failed ? " (failed, fee still paid)" : ""}`,
    });
  }

  if (isEvm && !failed) {
    const main = attrs(tx, "ethereum_tx").find((a) => a.recipient && a.amount !== undefined);
    const to = lower(main?.recipient);
    const amount = BigInt(main?.amount ?? "0");
    const provider = ctx.payTo.get(to);
    if (provider !== undefined && amount > 0n) {
      out.push({
        ...base,
        id: `${base.tx}:x402`,
        kind: "x402-payment",
        amountWei: amount.toString(),
        asset: "QOR",
        provider: getAddress(main!.recipient!),
        capability: ctx.capabilityOf?.(amount),
        url,
        source: "QoreChain REST transaction index (EVM transfer to an x402 payTo)",
        ...(provider ? { note: provider } : {}),
      });
    }
  }
  return out;
}

/* --------------------------------------------------------------- TaskEscrow */

export interface EscrowOpened {
  taskId: string;
  owner: string;
  agent: string;
}
export interface EscrowCharge {
  taskId: string;
  receiptId: string;
  provider: string;
  amount: bigint;
  block: bigint;
  tx: string;
  at?: string;
}

/** Charges on tasks the user opened: paid from the user's deposit, each against a pqcVerify-checked receipt. */
export function entriesFromEscrow(
  user: string,
  opened: EscrowOpened[],
  charges: EscrowCharge[],
  o: { capabilityOf?: (amountWei: bigint) => string | undefined; explorer: string },
): LedgerEntry[] {
  const mine = new Map(opened.filter((t) => lower(t.owner) === lower(user)).map((t) => [lower(t.taskId), t]));
  return charges
    .filter((c) => mine.has(lower(c.taskId)))
    .map((c) => {
      const t = mine.get(lower(c.taskId))!;
      return {
        id: `${c.tx}:${c.receiptId}`,
        kind: "escrow-charge" as const,
        ...(c.at ? { at: c.at } : {}),
        block: c.block.toString(),
        amountWei: c.amount.toString(),
        asset: "QOR",
        payer: getAddress(user),
        agent: getAddress(t.agent),
        capability: o.capabilityOf?.(c.amount),
        provider: getAddress(c.provider),
        tx: c.tx,
        url: `${o.explorer}/tx/${c.tx}`,
        source: "TaskEscrow Charged event",
        note: `task ${c.taskId.slice(0, 10)}…, receipt verified on chain by pqcVerify`,
      };
    });
}

/* --------------------------------------------------------------- vault */

export interface VaultTrade {
  vault: string;
  executor: string;
  pool: string;
  amountIn: bigint;
  amountOut: bigint;
  /** 1e8-scaled quote per base. */
  oraclePrice: bigint;
  executionPrice: bigint;
  /** Trade size in quote units, valued at the oracle price. */
  tradeQuote: bigint;
  /** True when the trade sold the base token (qETH) for the quote token, when known. */
  sellsBase?: boolean;
  cashOut?: boolean;
  block: bigint;
  tx: string;
  at?: string;
}

/**
 * What a trade cost against the oracle (the pool fee plus price impact), in quote units.
 * Prices are quote per base. A sell of base loses when it executes below the oracle; a buy
 * loses when it executes above. A trade at or better than the oracle costs 0. When the
 * direction is unknown, any gap counts as a cost (the conservative reading).
 */
export function tradeCostQuote(t: Pick<VaultTrade, "oraclePrice" | "executionPrice" | "tradeQuote"> & { sellsBase?: boolean }): bigint {
  if (t.oraclePrice <= 0n) return 0n;
  let gap: bigint;
  if (t.sellsBase === true) gap = t.oraclePrice - t.executionPrice;
  else if (t.sellsBase === false) gap = t.executionPrice - t.oraclePrice;
  else gap = t.oraclePrice > t.executionPrice ? t.oraclePrice - t.executionPrice : t.executionPrice - t.oraclePrice;
  return gap > 0n ? (t.tradeQuote * gap) / t.oraclePrice : 0n;
}

export function entriesFromVault(owner: string, trades: VaultTrade[], o: { quoteAsset: string; explorer: string }): LedgerEntry[] {
  return trades.map((t, i) => ({
    id: `${t.tx}:trade:${i}`,
    kind: "vault-trade" as const,
    ...(t.at ? { at: t.at } : {}),
    block: t.block.toString(),
    amountWei: tradeCostQuote(t).toString(),
    asset: o.quoteAsset,
    payer: getAddress(owner),
    agent: getAddress(t.executor),
    capability: t.cashOut ? "vault.cashOut" : "vault.rebalance",
    provider: getAddress(t.pool),
    tx: t.tx,
    url: `${o.explorer}/tx/${t.tx}`,
    source: `AgentVault ${t.cashOut ? "CashedOut" : "Rebalanced"} event`,
    note: `traded ${fmtUnits(t.tradeQuote)} ${o.quoteAsset} worth; cost = pool fee + price impact vs the oracle`,
  }));
}

/* --------------------------------------------------------------- L2 */

/** A receipt from the rollup's sequencer (packages/core/src/l2.ts L2Receipt). */
export interface L2ReceiptLike {
  txId: string;
  payer: string;
  payee: string;
  amountWei: string | bigint;
  memo?: string;
  /** Unix seconds or ms, or ISO. */
  sequencedAt?: number | string;
  batchIndex?: number | string | null;
  status?: string;
}

const toIso = (t: number | string | undefined): string | undefined => {
  if (t === undefined) return undefined;
  if (typeof t === "string" && !/^\d+$/.test(t)) return t;
  const n = Number(t);
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
};

/** L2 micro-payments the user or their agents made. The memo names the capability when the payer set one. */
export function entriesFromL2(payers: Map<string, { agent?: string }>, receipts: L2ReceiptLike[], o: { capabilityOf?: (amountWei: bigint) => string | undefined } = {}): LedgerEntry[] {
  const seen = new Set<string>();
  const out: LedgerEntry[] = [];
  for (const r of receipts) {
    const who = payers.get(lower(r.payer));
    if (!who || seen.has(r.txId)) continue;
    seen.add(r.txId);
    const amount = BigInt(r.amountWei);
    const memoCap = r.memo && /^[a-z][\w.-]{1,63}$/i.test(r.memo.split(/[\s:|]/)[0] ?? "") ? r.memo.split(/[\s:|]/)[0] : undefined;
    out.push({
      id: `l2:${r.txId}`,
      kind: "l2-payment",
      ...(toIso(r.sequencedAt) ? { at: toIso(r.sequencedAt) } : {}),
      amountWei: amount.toString(),
      asset: "QOR",
      payer: getAddress(r.payer),
      ...(who.agent ? { agent: getAddress(who.agent) } : {}),
      capability: memoCap ?? o.capabilityOf?.(amount),
      provider: getAddress(r.payee),
      tx: r.txId,
      source: "Qorax rollup sequencer receipt",
      note: `${r.status ?? "sequenced"}${r.batchIndex !== undefined && r.batchIndex !== null ? `, batch ${r.batchIndex}` : ", not yet in a batch"}${r.memo ? `, memo "${r.memo.slice(0, 60)}"` : ""}`,
    });
  }
  return out;
}

/* --------------------------------------------------------------- aggregation */

export type Sums = Record<string, Record<string, { amountWei: string; count: number }>>;

export interface LedgerSummary {
  entries: LedgerEntry[];
  totals: Record<string, string>;
  byKind: Sums;
  byAgent: Sums;
  byCapability: Sums;
  byProvider: Sums;
  /** One bucket per UTC day (or hour, when everything is within two days), QOR only. */
  timeline: { t: string; byKind: Partial<Record<ChargeKind, string>> }[];
  timelineUnit: "day" | "hour";
}

function addTo(s: Sums, key: string, asset: string, amount: bigint) {
  const row = (s[key] ??= {});
  const cell = (row[asset] ??= { amountWei: "0", count: 0 });
  cell.amountWei = (BigInt(cell.amountWei) + amount).toString();
  cell.count++;
}

/** Group the entries by kind, agent, capability and provider (per asset), and bucket QOR over time. Newest first. */
export function aggregateLedger(entries: LedgerEntry[]): LedgerSummary {
  const sorted = [...entries].sort((a, b) => {
    const ta = a.at ? Date.parse(a.at) : Number(a.block ?? 0);
    const tb = b.at ? Date.parse(b.at) : Number(b.block ?? 0);
    return tb - ta;
  });
  const s: Omit<LedgerSummary, "entries" | "timeline" | "timelineUnit"> = { totals: {}, byKind: {}, byAgent: {}, byCapability: {}, byProvider: {} };
  for (const e of sorted) {
    const amount = BigInt(e.amountWei);
    s.totals[e.asset] = (BigInt(s.totals[e.asset] ?? "0") + amount).toString();
    addTo(s.byKind, e.kind, e.asset, amount);
    addTo(s.byAgent, e.agent ?? "you (no agent)", e.asset, amount);
    addTo(s.byCapability, e.capability ?? (e.kind === "gas-fee" || e.kind === "window-fee" ? "network fees" : "unattributed"), e.asset, amount);
    addTo(s.byProvider, e.provider ?? "unknown", e.asset, amount);
  }
  const times = sorted.filter((e) => e.at && e.asset === "QOR").map((e) => Date.parse(e.at!));
  const span = times.length ? Math.max(...times) - Math.min(...times) : 0;
  const unit: "day" | "hour" = span <= 2 * 86_400_000 ? "hour" : "day";
  const buckets = new Map<string, Partial<Record<ChargeKind, bigint>>>();
  for (const e of sorted) {
    if (!e.at || e.asset !== "QOR") continue;
    const iso = new Date(Date.parse(e.at)).toISOString();
    const t = unit === "day" ? `${iso.slice(0, 10)}T00:00:00Z` : `${iso.slice(0, 13)}:00:00Z`;
    const b = buckets.get(t) ?? {};
    b[e.kind] = (b[e.kind] ?? 0n) + BigInt(e.amountWei);
    buckets.set(t, b);
  }
  const timeline = [...buckets.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([t, b]) => ({ t, byKind: Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v!.toString()])) as Partial<Record<ChargeKind, string>> }));
  return { entries: sorted, ...s, timeline, timelineUnit: unit };
}

function fmtUnits(v: bigint): string {
  const whole = v / 10n ** 18n;
  const frac = (v % 10n ** 18n).toString().padStart(18, "0").slice(0, 4).replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""}`;
}

