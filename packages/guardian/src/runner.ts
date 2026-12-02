/**
 * One Guardian session: the watcher buys signed data over x402 on the L2, the analyst plans
 * inside the mandate, the executor asks the vault (which has the final word), and the
 * reporter seals the session to the owner. Everything chain- or network-facing goes through
 * GuardianPorts, so the tests drive the same loop with fakes; live.ts implements the ports
 * against the testnet.
 */
import { keccak256, toHex } from "viem";
import { describeRefusal, formatE8, type PriceReport } from "@qorax/core";
import { DataBudget, decide, priceImpactBps, rollingVolatilityBps, type Plan, type Thresholds } from "./analyst.ts";
import type { AgentRole, Decision, GuardianEvent, Hex, PaidCall, SessionSummary } from "./types.ts";

export interface VaultRead {
  address: Hex;
  owner: Hex;
  executor: Hex;
  expiresAt: bigint;
  maxTradeQuotePerTx: bigint;
  maxTradeQuotePerDay: bigint;
  remainingToday: bigint;
  spentToday: bigint;
  maxSlippageBps: number;
  cashOutBelowPrice: bigint;
  dataBudgetWei: bigint;
  mandateVersion: bigint;
  paused: boolean;
  pool: Hex;
  balances: { qeth: bigint; qusd: bigint };
}

export interface PriceTick {
  report: PriceReport;
  signature: Hex;
  priceE8: bigint;
  signer: Hex;
  verified: boolean;
  costWei: bigint;
  receipt: PaidCall;
}

export interface SnapshotTick {
  block: number;
  reserve0: bigint;
  reserve1: bigint;
  spotE8: bigint;
  verified: boolean;
  costWei: bigint;
  receipt: PaidCall;
  depth1pct?: { sellQeth: string; sellQusd: string };
}

export interface TradeResult {
  txHash: Hex;
  url: string;
  gasUsed: bigint;
  costWei: bigint;
  amountIn: bigint;
  amountOut: bigint;
  oraclePrice: bigint;
  executionPrice: bigint;
  spentToday: bigint;
}

export interface ExecArgs {
  pool: Hex;
  zeroForOne: boolean;
  amountIn: bigint;
  minOut: bigint;
  report: PriceReport;
  signature: Hex;
}

export interface L2BatchView {
  index: number;
  postedTx: Hex;
  postedAt: number;
  status: "pending" | "final" | "rejected";
  payments?: number;
  feeWei?: string;
  url?: string;
}

export interface SealResult {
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

export interface SetupStep {
  step: string;
  detail: string;
  txHash?: string;
  url?: string;
}

export interface RiskResult {
  ok: boolean;
  backend?: string;
  result?: unknown;
  note?: string;
}

/** Everything the session touches outside its own memory. */
export interface GuardianPorts {
  /** Per-call price of oracle.price and pool.snapshot (wei), as the registry publishes it. */
  priceWei: bigint;
  /** Owner top-up of the agent's L2 balance, the session's TaskEscrow task, the risk grant. */
  setup(o: { sessionId: string; vault: VaultRead; neededWei: bigint }): Promise<SetupStep[]>;
  readVault(): Promise<VaultRead>;
  buyPrice(): Promise<PriceTick>;
  buySnapshot(): Promise<SnapshotTick>;
  /** The vault's answer to a rebalance from the agent, by eth_call: null = it would execute. */
  simulateRebalance(a: ExecArgs): Promise<string | null>;
  simulateCashOut(a: Omit<ExecArgs, "zeroForOne" | "amountIn">): Promise<string | null>;
  rebalance(a: ExecArgs): Promise<TradeResult>;
  cashOut(a: Omit<ExecArgs, "zeroForOne" | "amountIn">): Promise<TradeResult>;
  /** Send a trade the vault will refuse, without simulating, so the refusal is mined. */
  mineRefusal?(a: ExecArgs): Promise<{ txHash: Hex; url: string; gasUsed: bigint; costWei: bigint; status: "success" | "reverted" }>;
  risk?(rows: RiskRow[]): Promise<RiskResult>;
  batches(): Promise<L2BatchView[]>;
  /** Receipt statuses of this session's payments (by txId). */
  receipts(txIds: Hex[]): Promise<Map<string, { status: PaidCall["status"]; batchIndex?: number }>>;
  /** Post pending L2 payments now. */
  flush(): Promise<void>;
  seal(report: SessionReport, name: string): Promise<SealResult>;
  now?(): number;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface RiskRow {
  seq: number;
  at: number;
  oracle: number;
  pool: number;
  deviationBps: number;
}

export interface SessionOptions {
  sessionId?: string;
  minutes: number;
  tickSeconds: number;
  /** Data already spent under this mandate (earlier sessions), wei. */
  dataSpentWei?: bigint;
  /** Run the sandboxed risk computation every K ticks (0 = never). */
  riskEvery?: number;
  /** At most this many trades per session (the agent pays the gas). */
  maxTrades?: number;
  /** Ticks to wait after a trade before trading again. */
  cooldownTicks?: number;
  /**
   * The executor's deliberate over-cap probe: once, an oversized rebalance (per-tx cap + 1 qUSD)
   * the vault must refuse. "simulate" asks by eth_call; "mine" also sends it so the refusal is on chain.
   */
  probe?: "off" | "simulate" | "mine";
  /** Send the probe at this tick (default: after the first trade, or tick 6). */
  probeAtTick?: number;
  thresholds?: Partial<Thresholds>;
  /** Emit a "still holding" decision at most every this many ticks. */
  holdEvery?: number;
}

export interface SessionReport {
  kind: "qorax-guardian-session-report";
  version: 1;
  note: string;
  summary: Omit<SessionSummary, "sealed" | "endedAt" | "stoppedBy"> & { endedAt: number; stoppedBy: SessionSummary["stoppedBy"] };
  mandate: Record<string, string | number | boolean>;
  ticks: { seq: number; at: number; oracle: string; pool: string; deviationBps: number; round: string; verified: boolean; l2ReceiptId: string }[];
  l2: { receipts: PaidCall[]; batches: L2BatchView[] };
  decisions: Decision[];
  trades: Extract<GuardianEvent, { type: "trade" }>[];
  refusals: Extract<GuardianEvent, { type: "refusal" }>[];
  risk: RiskResult[];
  spend: { dataWei: string; tradeGasWei: string; probeGasWei: string };
}

const QUSD = (v: bigint) => (Number(v / 10n ** 12n) / 1e6).toFixed(2);
const QOR = (v: bigint) => (Number(v / 10n ** 12n) / 1e6).toString();
const e8num = (v: bigint) => Number(v) / 1e8;

export const reportHash = (r: PriceReport): Hex => keccak256(toHex(`${r.pair}|${r.price}|${r.timestamp}|${r.round}|${r.sourcesHash}`));

/**
 * Run one session. Resolves with its summary after the "done" event; never throws (failures
 * become "error" events). Stop it early with `signal`.
 */
export async function runSession(ports: GuardianPorts, o: SessionOptions, emit: (e: GuardianEvent) => void, signal?: AbortSignal): Promise<SessionSummary> {
  const now = ports.now ?? Date.now;
  const sleep =
    ports.sleep ??
    ((ms: number, s?: AbortSignal) =>
      new Promise<void>((r) => {
        const t = setTimeout(r, ms);
        s?.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
      }));
  const sessionId = o.sessionId ?? `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const startedAt = now();
  const deadline = startedAt + o.minutes * 60_000;
  const tickMs = Math.max(1, o.tickSeconds) * 1000;
  const riskEvery = o.riskEvery ?? 12;
  const maxTrades = o.maxTrades ?? 2;
  const cooldown = o.cooldownTicks ?? 6;
  const holdEvery = o.holdEvery ?? 12;
  const probeMode = o.probe ?? "off";

  const decisions: Decision[] = [];
  const trades: Extract<GuardianEvent, { type: "trade" }>[] = [];
  const refusals: Extract<GuardianEvent, { type: "refusal" }>[] = [];
  const ticks: SessionReport["ticks"] = [];
  const paid: PaidCall[] = [];
  const batchesSeen = new Map<number, L2BatchView>();
  const riskRuns: RiskResult[] = [];
  const riskRows: RiskRow[] = [];
  const oraclePrices: number[] = [];
  let tradeGas = 0n;
  let probeGas = 0n;
  let stoppedBy: SessionSummary["stoppedBy"] = "time";
  let seq = 0;
  let lastTradeSeq = -1_000;
  let probed = false;
  let lastHold = { reason: "", seq: -1_000 };
  let decisionN = 0;

  const out = (e: GuardianEvent) => {
    try {
      emit(e);
    } catch {
      // a closed stream must not stop the session
    }
  };
  const fail = (stage: string, e: unknown) => out({ type: "error", at: now(), sessionId, stage, message: e instanceof Error ? e.message : String(e) });
  const decision = (agent: AgentRole, action: Decision["action"], summary: string, extra: Partial<Decision> = {}) => {
    const d: Decision = { id: `${sessionId.slice(0, 10)}-${++decisionN}`, at: now(), agent, action, summary, withinMandate: action !== "refused", sessionId, ...extra };
    decisions.push(d);
    out({ type: "decision", ...d, sessionId });
    return d;
  };

  let vault: VaultRead;
  try {
    vault = await ports.readVault();
  } catch (e) {
    fail("mandate", e);
    const summary = blankSummary(sessionId, startedAt, now(), "error");
    out({ type: "done", at: now(), sessionId, summary });
    return summary;
  }
  const budget = new DataBudget(vault.dataBudgetWei, o.dataSpentWei ?? 0n);
  if (!budget.canBuy(ports.priceWei, 2)) {
    // Nothing to watch with: no deposit, no task, no report (each would cost the owner or the agent).
    decision("watcher", "hold", `the mandate's data budget is used up (${QOR(budget.spentWei)} of ${QOR(budget.budgetWei)} QOR): no session started; the owner can raise it with setMandate`);
    const summary = { ...blankSummary(sessionId, startedAt, now(), "data-budget", vault.address), decisions: 1, dataSpentWei: budget.spentWei.toString(), dataBudgetWei: budget.budgetWei.toString(), dataBudgetExhausted: true };
    out({ type: "done", at: now(), sessionId, summary });
    return summary;
  }

  // Setup: the agent's L2 balance (topped up by the owner when short), the session's task.
  const ticksPlanned = Math.ceil((o.minutes * 60) / Math.max(1, o.tickSeconds));
  const callsAffordable = budget.remainingWei / (ports.priceWei || 1n);
  const neededWei = ports.priceWei * BigInt(Math.min(ticksPlanned * 2, Number(callsAffordable)));
  try {
    for (const s of await ports.setup({ sessionId, vault, neededWei })) out({ type: "setup", at: now(), sessionId, ...s });
  } catch (e) {
    fail("setup", e);
    const summary = blankSummary(sessionId, startedAt, now(), "error", vault.address);
    out({ type: "done", at: now(), sessionId, summary });
    return summary;
  }

  const refreshBatches = async () => {
    try {
      const bs = await ports.batches();
      const fresh = bs.filter((b) => !batchesSeen.has(b.index) && b.postedAt * 1000 >= startedAt - 5_000).sort((a, b) => a.index - b.index);
      if (!fresh.length) return;
      const statuses = await ports.receipts(paid.map((p) => p.txId));
      for (const p of paid) {
        const s = statuses.get(p.txId.toLowerCase());
        if (s) Object.assign(p, s);
      }
      for (const b of fresh) {
        batchesSeen.set(b.index, b);
        out({
          type: "l2batch",
          at: now(),
          sessionId,
          index: b.index,
          postedTx: b.postedTx,
          status: b.status,
          sessionPayments: paid.filter((p) => p.batchIndex === b.index).length,
          receiptIds: paid.filter((p) => p.batchIndex === b.index).map((p) => p.txId),
          ...(b.url ? { url: b.url } : {}),
          ...(b.payments !== undefined ? { payments: b.payments } : {}),
          ...(b.feeWei ? { feeWei: b.feeWei } : {}),
        });
      }
    } catch (e) {
      fail("l2", e);
    }
  };

  const execute = async (plan: Extract<Plan, { action: "rebalance" | "cash-out" }>, price: PriceTick, pool: Hex): Promise<void> => {
    const report = { report: price.report, signature: price.signature };
    const rh = reportHash(price.report);
    try {
      if (plan.action === "cash-out") {
        const args = { pool, minOut: plan.minOut, ...report };
        const sim = await ports.simulateCashOut(args);
        if (sim) {
          const r = { type: "refusal" as const, at: now(), sessionId, reason: sim, plain: describeRefusal(sim), source: "simulation" as const, probe: false };
          refusals.push(r);
          out(r);
          decision("executor", "refused", `the vault would refuse the cash-out: ${describeRefusal(sim)}`, { oracleReportHash: rh });
          return;
        }
        const t = await ports.cashOut(args);
        tradeGas += t.costWei;
        record(t, "cash-out", false, price);
        decision("executor", "cash-out", `cashed out ${QUSD(t.amountIn)} qETH for ${QUSD(t.amountOut)} qUSD at ${formatE8(t.executionPrice)} (oracle ${formatE8(t.oraclePrice)})`, { txHash: t.txHash, url: t.url, oracleReportHash: rh });
        return;
      }
      const args: ExecArgs = { pool, zeroForOne: plan.zeroForOne, amountIn: plan.amountIn, minOut: plan.minOut, ...report };
      const sim = await ports.simulateRebalance(args);
      if (sim) {
        const r = { type: "refusal" as const, at: now(), sessionId, reason: sim, plain: describeRefusal(sim), source: "simulation" as const, probe: false };
        refusals.push(r);
        out(r);
        decision("executor", "refused", `the vault would refuse it (eth_call): ${describeRefusal(sim)}; not sent`, { oracleReportHash: rh });
        return;
      }
      const t = await ports.rebalance(args);
      tradeGas += t.costWei;
      record(t, "rebalance", plan.zeroForOne, price);
      decision(
        "executor",
        "rebalance",
        `${plan.zeroForOne ? "sold" : "bought"} qETH: ${QUSD(t.amountIn)} ${plan.zeroForOne ? "qETH" : "qUSD"} in, ${QUSD(t.amountOut)} ${plan.zeroForOne ? "qUSD" : "qETH"} out at ${formatE8(t.executionPrice)} (oracle ${formatE8(t.oraclePrice)}); ${QUSD(t.spentToday)} qUSD of today's cap used`,
        { txHash: t.txHash, url: t.url, oracleReportHash: rh },
      );
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      const plain = describeRefusal(reason.replace(/^refused: /, ""));
      const r = { type: "refusal" as const, at: now(), sessionId, reason, plain, source: "simulation" as const, probe: false };
      refusals.push(r);
      out(r);
      decision("executor", "refused", `not executed: ${plain}`, { oracleReportHash: rh });
    }
  };

  const record = (t: TradeResult, kind: "rebalance" | "cash-out", zeroForOne: boolean, price: PriceTick) => {
    const ev = {
      type: "trade" as const,
      at: now(),
      sessionId,
      kind,
      txHash: t.txHash,
      url: t.url,
      zeroForOne: kind === "cash-out" ? true : zeroForOne,
      amountIn: t.amountIn.toString(),
      amountOut: t.amountOut.toString(),
      oraclePrice: formatE8(t.oraclePrice),
      executionPrice: formatE8(t.executionPrice),
      spentTodayQusd: QUSD(t.spentToday),
      round: price.report.round.toString(),
      gasUsed: t.gasUsed.toString(),
      costQor: QOR(t.costWei),
    };
    trades.push(ev);
    out(ev);
    lastTradeSeq = seq;
  };

  const probe = async (price: PriceTick, v: VaultRead) => {
    probed = true;
    // Deliberately one qUSD over the per-trade cap, buying qETH with qUSD: the vault must refuse it.
    const args: ExecArgs = { pool: v.pool, zeroForOne: false, amountIn: v.maxTradeQuotePerTx + 10n ** 18n, minOut: 0n, report: price.report, signature: price.signature };
    const label = `deliberate over-cap probe: ${QUSD(args.amountIn)} qUSD against the ${QUSD(v.maxTradeQuotePerTx)} qUSD per-trade cap`;
    try {
      const sim = await ports.simulateRebalance(args);
      const simEv = { type: "refusal" as const, at: now(), sessionId, reason: sim ?? "WOULD EXECUTE", plain: sim ? describeRefusal(sim) : "the vault would have executed it", source: "simulation" as const, probe: true };
      refusals.push(simEv);
      out(simEv);
      if (!sim) {
        decision("executor", "hold", `${label}: the vault would NOT refuse it, so it was not sent`, { probe: true, withinMandate: false });
        return;
      }
      if (probeMode === "mine" && ports.mineRefusal) {
        const m = await ports.mineRefusal(args);
        probeGas += m.costWei;
        const ev = {
          type: "refusal" as const,
          at: now(),
          sessionId,
          reason: m.status === "reverted" ? sim : `mined with status ${m.status}`,
          plain: m.status === "reverted" ? `${describeRefusal(sim)} (refused on chain, transaction reverted)` : "unexpected: the transaction did not revert",
          source: "chain" as const,
          probe: true,
          txHash: m.txHash,
          url: m.url,
          gasUsed: m.gasUsed.toString(),
          costQor: QOR(m.costWei),
        };
        refusals.push(ev);
        out(ev);
        decision("executor", "refused", `${label}: the vault refused it on chain (${describeRefusal(sim)})`, { txHash: m.txHash, url: m.url, probe: true, oracleReportHash: reportHash(price.report) });
      } else {
        decision("executor", "refused", `${label}: the vault refuses it (${describeRefusal(sim)}, eth_call; not mined)`, { probe: true, oracleReportHash: reportHash(price.report) });
      }
    } catch (e) {
      fail("probe", e);
    }
  };

  // ---------------------------------------------------------------- the loop
  while (now() < deadline && !signal?.aborted) {
    const tickStart = now();
    seq++;
    if (!budget.canBuy(ports.priceWei, 2)) {
      stoppedBy = "data-budget";
      decision("watcher", "hold", `data budget exhausted: ${QOR(budget.spentWei)} of ${QOR(budget.budgetWei)} QOR spent on paid data; no more purchases, session ends (the agent enforces this budget: the vault records it but does not see x402 payments)`);
      break;
    }
    let price: PriceTick;
    let snap: SnapshotTick;
    try {
      [price, snap] = await Promise.all([ports.buyPrice(), ports.buySnapshot()]);
    } catch (e) {
      fail("watcher", e);
      await sleep(Math.max(0, tickStart + tickMs - now()), signal);
      continue;
    }
    budget.spentWei += price.costWei + snap.costWei;
    paid.push(price.receipt, snap.receipt);
    const dev = Number(((snap.spotE8 - price.priceE8) * 10_000n) / price.priceE8);
    oraclePrices.push(e8num(price.priceE8));
    out({
      type: "tick",
      at: now(),
      sessionId,
      seq,
      id: `${sessionId.slice(0, 10)}-${seq}`,
      pair: "ETH/USD",
      price: e8num(price.priceE8),
      signer: price.signer,
      verified: price.verified,
      costUqor: (price.costWei / 10n ** 12n).toString(),
      l2ReceiptId: price.receipt.txId,
      l2: { txId: price.receipt.txId, status: price.receipt.status, ...(price.receipt.batchIndex !== undefined ? { batchIndex: price.receipt.batchIndex } : {}) },
      poolPrice: e8num(snap.spotE8),
      deviationBps: dev,
      round: price.report.round.toString(),
      block: snap.block,
    });
    out({
      type: "snapshot",
      at: now(),
      sessionId,
      seq,
      block: snap.block,
      poolPrice: e8num(snap.spotE8),
      reserve0: snap.reserve0.toString(),
      reserve1: snap.reserve1.toString(),
      verified: snap.verified,
      costUqor: (snap.costWei / 10n ** 12n).toString(),
      l2ReceiptId: snap.receipt.txId,
      deviationBps: dev,
      ...(snap.depth1pct ? { depth1pctQeth: snap.depth1pct.sellQeth, depth1pctQusd: snap.depth1pct.sellQusd } : {}),
    });
    ticks.push({ seq, at: now(), oracle: formatE8(price.priceE8), pool: formatE8(snap.spotE8), deviationBps: dev, round: price.report.round.toString(), verified: price.verified && snap.verified, l2ReceiptId: price.receipt.txId });
    riskRows.push({ seq, at: now(), oracle: e8num(price.priceE8), pool: e8num(snap.spotE8), deviationBps: dev });

    if (!price.verified || !snap.verified) {
      decision("watcher", "hold", `a paid answer failed its ML-DSA-87 check (price ${price.verified ? "ok" : "BAD"}, snapshot ${snap.verified ? "ok" : "BAD"}); not acting on it`);
      await sleep(Math.max(0, tickStart + tickMs - now()), signal);
      continue;
    }

    try {
      vault = await ports.readVault();
    } catch (e) {
      fail("mandate", e);
    }
    const poolView = { reserve0: snap.reserve0, reserve1: snap.reserve1 };
    const plan = decide({
      oracleE8: price.priceE8,
      pool: poolView,
      mandate: { ...vault, isExecutor: true },
      vault: vault.balances,
      now: BigInt(Math.floor(now() / 1000)),
      thresholds: o.thresholds,
    });
    let risk: RiskResult | undefined;
    if (ports.risk && riskEvery > 0 && seq % riskEvery === 0) {
      try {
        risk = await ports.risk(riskRows.slice(-120));
      } catch (e) {
        risk = { ok: false, note: e instanceof Error ? e.message : String(e) };
      }
      riskRuns.push(risk);
    }
    const capInQeth = (vault.maxTradeQuotePerTx * 100_000_000n) / price.priceE8;
    out({
      type: "analysis",
      at: now(),
      sessionId,
      seq,
      oraclePrice: e8num(price.priceE8),
      poolPrice: e8num(snap.spotE8),
      deviationBps: dev,
      impactAtCapBps: { sellQeth: priceImpactBps(poolView, true, capInQeth), sellQusd: priceImpactBps(poolView, false, vault.maxTradeQuotePerTx) },
      volatilityBps: rollingVolatilityBps(oraclePrices),
      remainingDailyQusd: QUSD(vault.remainingToday),
      dataSpentQor: QOR(budget.spentWei),
      dataBudgetQor: QOR(budget.budgetWei),
      recommendation: plan.action,
      reason: plan.reason,
      ...(risk ? { risk } : {}),
    });

    const tradesLeft = trades.length < maxTrades;
    const cooled = seq - lastTradeSeq > cooldown;
    if (plan.action === "hold") {
      if (plan.reason !== lastHold.reason || seq - lastHold.seq >= holdEvery) {
        decision("analyst", "hold", plan.reason, { oracleReportHash: reportHash(price.report) });
        lastHold = { reason: plan.reason, seq };
      }
    } else if (!tradesLeft || !cooled) {
      const why = !tradesLeft ? `the session's limit of ${maxTrades} trades is reached` : `cooling down after the last trade (${cooldown} ticks)`;
      if (lastHold.reason !== why || seq - lastHold.seq >= holdEvery) {
        decision("analyst", "hold", `${plan.reason}; holding: ${why}`, { oracleReportHash: reportHash(price.report) });
        lastHold = { reason: why, seq };
      }
    } else {
      decision("analyst", plan.action, plan.reason, { oracleReportHash: reportHash(price.report) });
      await execute(plan, price, vault.pool);
    }

    if (probeMode !== "off" && !probed && (seq >= (o.probeAtTick ?? (trades.length > 0 ? seq : 6)))) await probe(price, vault);

    await refreshBatches();
    if (signal?.aborted) stoppedBy = "stop";
    await sleep(Math.max(0, tickStart + tickMs - now()), signal);
  }
  if (signal?.aborted) stoppedBy = "stop";

  // ---------------------------------------------------------------- settle and seal
  try {
    await ports.flush();
  } catch (e) {
    fail("l2-flush", e);
  }
  await refreshBatches();
  try {
    const statuses = await ports.receipts(paid.map((p) => p.txId));
    for (const p of paid) {
      const s = statuses.get(p.txId.toLowerCase());
      if (s) Object.assign(p, s);
    }
  } catch (e) {
    fail("l2", e);
  }

  const endedAt = now();
  const base = {
    sessionId,
    vault: vault.address,
    startedAt,
    endedAt,
    ticks: ticks.length,
    paidCalls: paid.length,
    dataSpentWei: budget.spentWei.toString(),
    dataBudgetWei: budget.budgetWei.toString(),
    dataBudgetExhausted: stoppedBy === "data-budget",
    trades: trades.length,
    refusals: refusals.length,
    decisions: decisions.length,
    l2Batches: [...batchesSeen.keys()].sort((a, b) => a - b),
    riskRuns: { ok: riskRuns.filter((r) => r.ok).length, attempted: riskRuns.length, ...(riskRuns.find((r) => r.backend)?.backend ? { backend: riskRuns.find((r) => r.backend)!.backend } : {}), ...(riskRuns.find((r) => !r.ok)?.note ? { note: riskRuns.find((r) => !r.ok)!.note } : {}) },
    stoppedBy,
  };
  const report: SessionReport = {
    kind: "qorax-guardian-session-report",
    version: 1,
    note: "qETH and qUSD are testnet test tokens with no value; the pool's other trades come from a simulated market bot. The oracle price (ETH/USD, median of Coinbase, Kraken and Bitstamp) is real.",
    summary: base,
    mandate: {
      vault: vault.address,
      owner: vault.owner,
      executor: vault.executor,
      mandateVersion: vault.mandateVersion.toString(),
      maxTradeQuotePerTx: QUSD(vault.maxTradeQuotePerTx),
      maxTradeQuotePerDay: QUSD(vault.maxTradeQuotePerDay),
      maxSlippageBps: vault.maxSlippageBps,
      cashOutBelowPrice: formatE8(vault.cashOutBelowPrice),
      dataBudgetQor: QOR(vault.dataBudgetWei),
      expiresAt: Number(vault.expiresAt),
    },
    ticks,
    l2: { receipts: paid, batches: [...batchesSeen.values()] },
    decisions,
    trades,
    refusals,
    risk: riskRuns,
    spend: { dataWei: budget.spentWei.toString(), tradeGasWei: tradeGas.toString(), probeGasWei: probeGas.toString() },
  };
  let sealed: SealResult | undefined;
  try {
    sealed = await ports.seal(report, `guardian-session-${sessionId.slice(2, 10)}.json`);
    for (const d of decisions) Object.assign(d, { tokenId: sealed.tokenId, registry: sealed.registry });
    out({ type: "sealed", at: now(), sessionId, ...sealed });
  } catch (e) {
    fail("reporter", e);
  }
  const summary: SessionSummary = { ...base, ...(sealed ? { sealed: { tokenId: sealed.tokenId, registry: sealed.registry, url: sealed.url } } : {}) };
  out({ type: "done", at: now(), sessionId, summary });
  return summary;
}

function blankSummary(sessionId: string, startedAt: number, endedAt: number, stoppedBy: SessionSummary["stoppedBy"], vault: Hex = "0x0000000000000000000000000000000000000000"): SessionSummary {
  return {
    sessionId,
    vault,
    startedAt,
    endedAt,
    ticks: 0,
    paidCalls: 0,
    dataSpentWei: "0",
    dataBudgetWei: "0",
    dataBudgetExhausted: false,
    trades: 0,
    refusals: 0,
    decisions: 0,
    l2Batches: [],
    riskRuns: { ok: 0, attempted: 0 },
    stoppedBy,
  };
}
