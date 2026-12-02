import { useEffect, useMemo, useState } from "react";
import { oracleLatest, poolSpot } from "../data/onchain.ts";
import { AgentGraph } from "../AgentGraph.tsx";
import { api, qorFromWei, type Status, type Task } from "../api.ts";
import { analysisFromEvent, decisionFromEvent, pickNum, pickStr, tickFromEvent, txOf, weiToQorNumber, type GuardianEvent } from "../data/guardianApi.ts";
import { guardian } from "../data/register.ts";
import { session, useGuardianSession } from "../data/session.ts";
import { sources, useLoadable, type L2Batch, type L2Receipt, type Mandate, type OracleTick } from "../data/sources.ts";
import { Deliverables } from "../Deliverable.tsx";
import { base64ToBlob, hostedTasks, saveFile } from "../hostedTasks.ts";
import { useOptionalWallet } from "../wallet/index.ts";
import {
  AddressChip,
  BlockHeight,
  Button,
  ButtonLink,
  Countdown,
  EmptyState,
  Field,
  GlassPanel,
  Hash,
  LiveFeed,
  PageHeader,
  Pill,
  PqBadge,
  PriceChart,
  Stat,
  Tabs,
  TxLink,
  formatInt,
  rpc,
  shortHash,
  timeAgo,
  useChainHead,
  useRecentBlocks,
  type ChartTrade,
  type FeedItem,
} from "../ui/index.ts";
import { ORACLE_PAIR } from "./Guardian.tsx";

const RECEIPT_STAGES = ["sequenced", "posted", "final"] as const;

/** On-chain reads (QoreOracle.latest, QoreAMM.spotPrice) every 8 s while Live is open; kept across screen changes. */
interface ChainPoint {
  t: number;
  oracle: number;
  pool?: number;
  /** When the oracle price was pushed (unix s). */
  pushedAt: number;
}
let chainSeries: ChainPoint[] = [];
function useChainSeries(oracle?: string, pool?: string): ChainPoint[] {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!oracle) return;
    let live = true;
    const read = async () => {
      try {
        const [o, p] = await Promise.all([oracleLatest(rpc, oracle), pool ? poolSpot(rpc, pool).catch(() => undefined) : Promise.resolve(undefined)]);
        if (!live) return;
        chainSeries = [...chainSeries, { t: Date.now(), oracle: o.price, pushedAt: o.timestamp, ...(p !== undefined ? { pool: p } : {}) }].slice(-360);
        tick((n) => n + 1);
      } catch {
        // the public RPC is rate-limited at times; the next read catches up
      }
    };
    void read();
    const id = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void read();
    }, 8000);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [oracle, pool]);
  return chainSeries;
}

/**
 * Live: start a watch session and follow it. The runner streams every oracle tick it buys
 * (each one an x402 micro-payment on the QoreAgent L2, with its receipt), the analyst's
 * numbers, the decisions, trades and refusals, the L2 batches that settle the ticks, and
 * the sealed report at the end. Below: today's agent runs (Mission Control).
 */
export function Live({ status, tasks, selected, hosted, onSelect, onChange }: { status: Status; tasks: Task[]; selected?: string; hosted: boolean; onSelect: (id: string) => void; onChange: () => void }) {
  const head = useChainHead();
  const s = useGuardianSession();
  const w = useOptionalWallet();
  const g = sources.guardian();
  const l2 = sources.l2();
  const explorer = status.network.explorer;
  const [minutes, setMinutes] = useState(10);
  const [tickSeconds, setTickSeconds] = useState(15);
  const running = s.status === "running" || s.status === "starting" || s.status === "stopping";

  // History when no session is streaming: the runner's latest ticks and decisions.
  const history = useLoadable<OracleTick[]>(g.oracleTicks ? () => g.oracleTicks!(ORACLE_PAIR, 200) : undefined, "No oracle source.", [], running ? undefined : 10000);
  const mandates = useLoadable<Mandate[]>(g.mandates, "No mandate source.", [], 30000);
  const agentEvm = status.agent?.evm;
  // Receipt status and batch finality, polled while this screen is open.
  const receipts = useLoadable<L2Receipt[]>(l2?.receiptsOf && agentEvm ? () => l2.receiptsOf!(agentEvm) : undefined, "No L2 source.", [agentEvm], 5000);
  const batches = useLoadable<L2Batch[]>(l2 ? () => l2.batches() : undefined, "No L2 source.", [], 10000);

  const sessionTicks = useMemo(() => s.events.filter((e) => e.type === "tick").map(tickFromEvent).filter((t): t is OracleTick => Boolean(t)), [s.events]);
  const ticks = sessionTicks.length ? sessionTicks : history.state === "ready" ? history.data : [];
  const receiptById = useMemo(() => new Map((receipts.state === "ready" ? receipts.data : []).map((r) => [r.id.toLowerCase(), r])), [receipts]);
  const batchByIndex = useMemo(() => new Map((batches.state === "ready" ? batches.data : []).map((b) => [b.index, b])), [batches]);

  const chain = useChainSeries(w?.config?.contracts.oracle, w?.config?.contracts.pool);
  const walletVault = w?.balances?.vaults?.find((v) => v.mandate);
  const active = mandates.state === "ready" ? mandates.data.find((m) => m.status === "active") : undefined;
  const slippageBps = active?.maxSlippageBps ?? walletVault?.mandate?.maxSlippageBps;
  const budgetQor = active ? Number(active.dataBudgetQor) : walletVault?.mandate ? weiToQorNumber(walletVault.mandate.dataBudgetWei) : undefined;
  const vaultAddr = active?.vault ?? walletVault?.address;

  const start = () => void session.start(guardian, { ...(vaultAddr ? { vault: vaultAddr } : {}), minutes, tickSeconds });
  const stop = () => void session.stop(guardian);

  return (
    <>
      <PageHeader
        eyebrow="Guard · Live"
        title="Live"
        meta={
          <>
            <SessionPill status={s.status} />
            {head.block && <BlockHeight value={head.block} label="L1 head" />}
          </>
        }
      >
        What the watcher buys, what the analyst sees, what the executor does, and what lands on the L2 and on L1, as it happens.
      </PageHeader>

      <GlassPanel className="ledger session-bar" aria-label="Watch session">
        <div className="session-controls">
          <div className="session-fields">
            <Field label="Watch for" unit="min" className="inline-field">
              <input type="number" min={1} max={120} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} disabled={running} />
            </Field>
            <Field label="One tick every" unit="s" className="inline-field">
              <input type="number" min={2} max={600} value={tickSeconds} onChange={(e) => setTickSeconds(Number(e.target.value))} disabled={running} />
            </Field>
            {vaultAddr ? <AddressChip address={vaultAddr} label="vault" explorer={explorer} /> : <span className="muted">No vault with a mandate yet: the session watches without trading.</span>}
          </div>
          <div className="row">
            {running ? (
              <Button variant="danger" onClick={stop} loading={s.status === "stopping"} icon="close">
                {s.status === "stopping" ? "Stopping…" : "Stop"}
              </Button>
            ) : (
              <Button variant="primary" onClick={start} icon="live">
                Start watching
              </Button>
            )}
            {s.status === "done" || s.status === "failed" ? (
              <Button variant="ghost" size="sm" onClick={() => session.clear()}>
                Clear
              </Button>
            ) : null}
          </div>
        </div>
        {hosted && !running && <p className="muted session-note">On the hosted demo a session needs the access code (banner above); the agents sign with their own keys on the server.</p>}
        {s.error && <p className={`banner ${s.missing ? "warn" : "bad"}`}>{s.missing ? `${s.error} The Guardian runner answers POST /api/guardian/sessions once it is deployed here.` : s.error}</p>}
      </GlassPanel>

      <div className="board live-board">
        <OraclePanel
          ticks={ticks}
          chain={chain}
          events={s.events}
          slippageBps={slippageBps}
          source={sessionTicks.length ? "session" : history.state === "ready" && history.data.length ? "history" : history.state === "awaiting" ? history.reason : history.state === "error" ? history.error : "reading"}
        />
        <TickStream ticks={ticks} receiptById={receiptById} batchByIndex={batchByIndex} explorer={explorer} />
        <AnalysisPanel
          events={s.events}
          ticks={ticks}
          chain={chain}
          receipts={receipts.state === "ready" ? receipts.data : undefined}
          budgetQor={budgetQor}
          active={active}
          slippageBps={slippageBps}
          capLeftOnChain={walletVault?.remainingToday ? weiToQorNumber(walletVault.remainingToday) : undefined}
          sessionTicks={sessionTicks}
        />
        <DecisionsPanel events={s.events} explorer={explorer} status={s.status} />
        <Mission tasks={tasks} selected={selected} hosted={hosted} onSelect={onSelect} onChange={onChange} />
      </div>
    </>
  );
}

function SessionPill({ status }: { status: ReturnType<typeof useGuardianSession>["status"] }) {
  if (status === "running") return <Pill tone="accent" pulse>watching</Pill>;
  if (status === "starting") return <Pill tone="warn" pulse>starting</Pill>;
  if (status === "stopping") return <Pill tone="warn">stopping</Pill>;
  if (status === "failed") return <Pill tone="bad">stopped</Pill>;
  if (status === "done") return <Pill tone="ok">session ended</Pill>;
  return <Pill>idle</Pill>;
}

/* ------------------------------------------------------------------ price */

function OraclePanel({ ticks, chain, events, slippageBps, source }: { ticks: OracleTick[]; chain: ChainPoint[]; events: GuardianEvent[]; slippageBps?: number; source: string }) {
  // Without ticks from the runner: what the chain says, read from this page every 8 s.
  const onChain = ticks.length === 0 && chain.length > 0;
  const points = onChain ? chain.map((c) => ({ t: c.t, price: c.oracle })) : ticks.map((t) => ({ t: t.at, price: t.price }));
  // Pool price: on each tick when the runner sends it, else from pool snapshots.
  const pool = onChain
    ? chain.filter((c) => c.pool !== undefined).map((c) => ({ t: c.t, price: c.pool! }))
    : [
        ...ticks.filter((t) => t.poolPrice !== undefined).map((t) => ({ t: t.at, price: t.poolPrice! })),
        ...events.filter((e) => e.type === "snapshot").flatMap((e) => {
          const p = pickNum((e.snapshot ?? e) as Record<string, unknown>, "poolPrice", "price", "spotPrice");
          return p !== undefined ? [{ t: e.at, price: p }] : [];
        }),
      ].sort((a, b) => a.t - b.t);
  if (onChain) source = "chain";
  const trades: ChartTrade[] = events
    .filter((e) => e.type === "trade")
    .flatMap((e) => {
      const p = pickNum((e.trade ?? e) as Record<string, unknown>, "price", "executionPrice", "fillPrice");
      return p !== undefined ? [{ t: e.at, price: p, ok: e.withinMandate !== false }] : [];
    });
  const last = ticks.at(-1);
  const lastChain = chain.at(-1);
  const lastPrice = onChain ? lastChain?.oracle : last?.price;
  const lastPool = pool.at(-1);
  const dev = (onChain ? undefined : last?.deviationBps) ?? (lastPrice && lastPool ? ((lastPool.price - lastPrice) / lastPrice) * 10_000 : undefined);
  const band = slippageBps !== undefined ? slippageBps / 100 : undefined;
  return (
    <GlassPanel
      eyebrow={`PQ oracle · ${ORACLE_PAIR}${source === "history" ? " · latest ticks" : source === "session" ? " · this session" : source === "chain" ? " · on chain" : ""}`}
      title={
        lastPrice !== undefined ? (
          <span className="price-hero">
            {lastPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            <span className="unit"> USD</span>
          </span>
        ) : (
          "Oracle price"
        )
      }
      description={
        <>
          <span className="legend legend-oracle">{onChain ? "QoreOracle.latest (verified on chain)" : "oracle tick (ML-DSA-87 signed)"}</span>{" "}
          <span className="legend legend-pool">{onChain ? "QoreAMM.spotPrice" : "pool price"}</span>
          {band !== undefined ? <span className="legend legend-band">your ±{band.toFixed(2)}% band</span> : <span className="muted"> · no mandate band yet</span>}
          {dev !== undefined && <span className={`legend-dev${Math.abs(dev) > (slippageBps ?? Infinity) ? " out" : ""}`}> · pool vs oracle {dev >= 0 ? "+" : ""}{dev.toFixed(1)} bps</span>}
          {onChain && lastChain && <span className="muted"> · read every 8 s, last pushed {timeAgo(lastChain.pushedAt * 1000)}</span>}
        </>
      }
      actions={last && !onChain ? <PqBadge state={last.verified ? "verified" : "failed"} /> : onChain ? <PqBadge state="verified" text="pqcVerify on push" /> : undefined}
      className="oracle-panel a-oracle"
    >
      <PriceChart
        points={points}
        bandPct={band}
        trades={trades}
        compare={{ label: "AMM pool price", points: pool }}
        label={`${ORACLE_PAIR} oracle price`}
        unit="USD"
        height={260}
        empty={
          <EmptyState title="No oracle ticks yet" compact>
            {source === "chain"
              ? "Reading QoreOracle and the pool on chain; the line starts with the second read."
              : source === "history" || source === "session" || source === "reading"
                ? "Start watching: the watcher buys a signed tick every few seconds."
                : source}{" "}
            The chart draws the signed price, the pool's price and your mandate's band.
          </EmptyState>
        }
      />
    </GlassPanel>
  );
}

/* ------------------------------------------------------------------ ticks and their L2 receipts */

function TickStream({ ticks, receiptById, batchByIndex, explorer }: { ticks: OracleTick[]; receiptById: Map<string, L2Receipt>; batchByIndex: Map<number, L2Batch>; explorer: string }) {
  const [tab, setTab] = useState<"ticks" | "blocks">("ticks");
  const items: FeedItem[] = ticks
    .slice(-60)
    .reverse()
    .map((t) => {
      const txId = t.l2?.txId ?? t.l2ReceiptId;
      const live = txId ? receiptById.get(txId.toLowerCase()) : undefined;
      const bi = live?.batchIndex ?? t.l2?.batchIndex;
      const batch = bi !== undefined ? batchByIndex.get(bi) : undefined;
      // A posted receipt is final once its batch is (the batch list is read from L1).
      const raw = (live?.status ?? t.l2?.status) as string | undefined;
      const st = raw === "posted" && batch?.status === "final" ? "final" : raw === "posted" && batch?.status === "rejected" ? "challenged" : raw;
      return {
        id: t.id,
        at: t.at,
        kind: st ?? "tick",
        tone: !t.verified ? "bad" : st === "final" ? "ok" : st === "challenged" ? "bad" : st === "posted" ? "accent" : "neutral",
        title: (
          <>
            {t.pair} <strong className="mono">{t.price.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}</strong>
            {t.costUqor && <span className="muted mono"> · {(Number(t.costUqor) / 1e6).toFixed(4)} QOR</span>}
          </>
        ),
        meta: (
          <>
            <PqBadge state={t.verified ? "verified" : "failed"} text={t.verified ? "✓ signed tick" : "✗ tick signature"} />
            {txId ? (
              <>
                <span className="l2-receipt" title={txId}>
                  L2 <Hash value={txId} chars={4} />
                </span>
                <ReceiptStages status={st} />
                {bi !== undefined && (
                  <span className="mono muted">
                    batch{" "}
                    {batch?.l1Tx ? <TxLink hash={batch.l1Tx} href={batch.l1TxUrl ?? `${explorer}/tx/${batch.l1Tx}`} label={`#${bi}`} /> : `#${bi}`}
                  </span>
                )}
                {st === "posted" && batch?.finalTime ? (
                  <span className="muted">
                    final in <Countdown until={batch.finalTime} doneLabel="now" />
                  </span>
                ) : null}
              </>
            ) : (
              <span className="muted">no L2 receipt</span>
            )}
          </>
        ),
      };
    });
  return (
    <GlassPanel
      eyebrow="Streams"
      title={tab === "ticks" ? "Ticks and their L2 receipts" : "L1 blocks"}
      actions={<Tabs label="Stream" value={tab} onChange={setTab} items={[{ id: "ticks", label: "Ticks" }, { id: "blocks", label: "Blocks" }]} />}
      className="stream-panel a-stream"
    >
      {tab === "ticks" ? (
        <LiveFeed
          items={items}
          label="Oracle ticks"
          empty={
            <EmptyState title="No ticks yet" compact>
              Each tick is an x402 call paid on the QoreAgent L2: the sequencer's receipt comes back at once (sequenced), the next batch puts it on L1 (posted), and the challenge window makes it final.
            </EmptyState>
          }
        />
      ) : (
        <BlockFeed />
      )}
    </GlassPanel>
  );
}

function ReceiptStages({ status }: { status?: string }) {
  const at = status ? RECEIPT_STAGES.indexOf(status as (typeof RECEIPT_STAGES)[number]) : -1;
  if (status === "challenged") return <Pill tone="bad">challenged</Pill>;
  return (
    <span className="receipt-stages" aria-label={`receipt ${status ?? "unknown"}`}>
      {RECEIPT_STAGES.map((s, i) => (
        <span key={s} className={i <= at ? "on" : ""}>
          {s}
        </span>
      ))}
    </span>
  );
}

/** Real, read-only: the latest EVM blocks on Diana, one header read per new head. */
function BlockFeed() {
  const blocks = useRecentBlocks();
  const items: FeedItem[] = blocks.slice(0, 16).map((b) => ({
    id: String(b.number),
    at: b.timestamp * 1000,
    kind: b.txCount ? `${b.txCount} tx` : "block",
    tone: b.txCount ? "accent" : "neutral",
    title: <BlockHeight value={b.number} label="" />,
    meta: (
      <>
        <Hash value={b.hash} chars={6} />
        <span>gas {formatInt(b.gasUsed)}</span>
      </>
    ),
  }));
  return (
    <LiveFeed
      items={items}
      label="Latest QoreChain blocks"
      empty={
        <EmptyState title="Waiting for the next block" compact>
          Read from the public EVM RPC with eth_getBlockByNumber.
        </EmptyState>
      }
    />
  );
}

/* ------------------------------------------------------------------ analysis and spend */

function AnalysisPanel({
  events,
  ticks,
  chain,
  receipts,
  budgetQor,
  active,
  slippageBps,
  capLeftOnChain,
  sessionTicks,
}: {
  events: GuardianEvent[];
  ticks: OracleTick[];
  chain: ChainPoint[];
  receipts?: L2Receipt[];
  budgetQor?: number;
  active?: Mandate;
  slippageBps?: number;
  capLeftOnChain?: number;
  sessionTicks: OracleTick[];
}) {
  const lastAnalysis = [...events].reverse().find((e) => e.type === "analysis");
  const a = lastAnalysis ? analysisFromEvent(lastAnalysis) : undefined;
  const last = ticks.at(-1);
  const lc = chain.at(-1);
  const chainDev = lc?.pool !== undefined ? ((lc.pool - lc.oracle) / lc.oracle) * 10_000 : undefined;
  const deviation = a?.deviationBps ?? last?.deviationBps ?? chainDev;
  // Spend: this session's ticks; without a session, what the agent's receipts on the L2 add up to.
  const sessionSpend = sessionTicks.reduce((s, t) => s + Number(t.costUqor ?? 0), 0) / 1e6;
  const receiptSpend = receipts ? receipts.reduce((s, r) => s + Number(r.amountUqor), 0) / 1e6 : undefined;
  const spent = sessionTicks.length ? sessionSpend : receiptSpend;
  const capLeft = a?.remainingCapQusd ?? (active ? Number(active.maxPerDay) - Number(active.spentToday || 0) : capLeftOnChain);
  const pct = spent !== undefined && budgetQor ? Math.min(100, (spent / budgetQor) * 100) : undefined;
  return (
    <GlassPanel eyebrow="Analyst" title="What the analyst sees" className="a-analysis" description={a?.recommendation ? <>Latest read: {a.recommendation}</> : "Computed in the sandbox from the signed tick and the pool snapshot; it has no network and no keys."}>
      <div className="stats-row compact analysis-stats">
        <Stat
          label="Pool vs oracle"
          value={deviation !== undefined ? `${deviation >= 0 ? "+" : ""}${deviation.toFixed(1)}` : undefined}
          unit="bps"
          awaitingText="no price yet"
          foot={slippageBps !== undefined ? <span className={deviation !== undefined && Math.abs(deviation) > slippageBps ? "badmark" : undefined}>band ±{slippageBps} bps</span> : undefined}
        />
        <Stat label="Pool depth" value={a?.depthQusd !== undefined ? formatInt(Math.round(a.depthQusd)) : undefined} unit="qUSD" awaitingText="no snapshot yet" />
        <Stat label="Volatility" value={a?.volatilityBps !== undefined ? a.volatilityBps.toFixed(1) : undefined} unit="bps" awaitingText="no analysis yet" />
        <Stat label="Cap left today" value={capLeft !== undefined && !Number.isNaN(capLeft) ? formatInt(Math.round(capLeft)) : undefined} unit="qUSD" awaitingText="no mandate" />
      </div>
      <div className="budget l2-spend">
        <div className="row">
          <span>
            <strong className="mono">{spent !== undefined ? spent.toFixed(4) : "—"}</strong> QOR spent on the L2{" "}
            {budgetQor !== undefined ? (
              <>
                of a <span className="mono">{budgetQor}</span> QOR data budget
              </>
            ) : (
              <span className="muted">(no data budget signed yet)</span>
            )}
          </span>
          <span className="muted">{sessionTicks.length ? `${sessionTicks.length} ticks this session` : receipts ? `${formatInt(receipts.length)} receipts of the agent` : ""}</span>
        </div>
        <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? 0} aria-label="Data budget spent">
          <span style={{ width: `${pct ?? 0}%` }} />
        </div>
      </div>
    </GlassPanel>
  );
}

/* ------------------------------------------------------------------ decisions, trades, refusals, the seal */

function DecisionsPanel({ events, explorer, status }: { events: GuardianEvent[]; explorer: string; status: string }) {
  const sealed = [...events].reverse().find((e) => e.type === "sealed");
  const items: FeedItem[] = events
    .filter((e) => ["decision", "trade", "refusal", "l2batch", "sealed", "error"].includes(e.type))
    .slice()
    .reverse()
    .map((e, i) => {
      const id = `${e.type}-${e.at}-${i}`;
      if (e.type === "decision") {
        const d = decisionFromEvent(e);
        return {
          id,
          at: d.at,
          kind: d.action,
          tone: d.action === "refused" || !d.withinMandate ? "bad" : d.action === "hold" ? "neutral" : "ok",
          title: (
            <>
              <strong>{d.agent}</strong> · {d.summary}
            </>
          ),
          meta: d.txHash || d.oracleReportHash ? (
            <>
              {d.txHash && <TxLink hash={d.txHash} href={`${explorer}/tx/${d.txHash}`} />}
              {d.oracleReportHash && <span className="hash">report {shortHash(d.oracleReportHash, 4)}</span>}
            </>
          ) : undefined,
        };
      }
      if (e.type === "trade") {
        const t = (e.trade ?? e) as Record<string, unknown>;
        const tx = txOf(t, explorer);
        return {
          id,
          at: e.at,
          kind: "trade",
          tone: "ok",
          title: <>{pickStr(t, "summary", "description") ?? `Rebalanced ${pickStr(t, "amountIn", "amount") ?? ""} ${pickStr(t, "tokenIn", "token") ?? ""}`.trim()}</>,
          meta: tx.hash ? <TxLink hash={tx.hash} {...(tx.url ? { href: tx.url } : {})} label="vault trade" /> : undefined,
        };
      }
      if (e.type === "refusal") {
        const r = (e.refusal ?? e) as Record<string, unknown>;
        const by = pickStr(r, "by", "refusedBy", "contract");
        const tx = txOf(r, explorer);
        return {
          id,
          at: e.at,
          kind: "refused",
          tone: "bad",
          title: <>Refused: {pickStr(r, "reason", "message", "summary") ?? "outside the mandate"}</>,
          meta: by || tx.hash ? (
            <>
              {by && <span className="muted">by {by}</span>}
              {tx.hash && <TxLink hash={tx.hash} {...(tx.url ? { href: tx.url } : {})} />}
            </>
          ) : undefined,
        };
      }
      if (e.type === "l2batch") {
        const b = (e.batch ?? e) as Record<string, unknown>;
        const tx = txOf(b, explorer);
        const idx = pickNum(b, "index", "batchIndex");
        const pays = pickNum(b, "payments");
        return {
          id,
          at: e.at,
          kind: "L2 batch",
          tone: "accent",
          title: (
            <>
              Batch <span className="mono">#{idx ?? "?"}</span> posted to L1{pays !== undefined ? ` · settles ${pays} payments` : ""}
            </>
          ),
          meta: tx.hash ? <TxLink hash={tx.hash} {...(tx.url ? { href: tx.url } : {})} label="submitBatch" /> : undefined,
        };
      }
      if (e.type === "sealed") {
        const sl = (e.report ?? e.sealed ?? e) as Record<string, unknown>;
        const tx = txOf(sl, explorer);
        const token = pickStr(sl, "tokenId");
        return {
          id,
          at: e.at,
          kind: "sealed",
          tone: "accent",
          title: <>Session report sealed{token ? <> and minted to you as ERC-721 <strong className="mono">#{token}</strong></> : ""}</>,
          meta: tx.hash ? <TxLink hash={tx.hash} {...(tx.url ? { href: tx.url } : {})} label="mint" /> : undefined,
        };
      }
      return { id, at: e.at, kind: "error", tone: "bad", title: <>{pickStr(e, "error", "message", "reason") ?? "error"}</> };
    });
  const sealedToken = sealed ? pickStr((sealed.report ?? sealed.sealed ?? sealed) as Record<string, unknown>, "tokenId") : undefined;
  return (
    <GlassPanel eyebrow="Decisions" title="Decisions, trades and refusals" className="a-decisions" actions={sealedToken ? <Pill tone="accent">sealed · ERC-721 #{sealedToken}</Pill> : undefined}>
      <LiveFeed
        items={items}
        label="Session decisions"
        announce={status === "running"}
        empty={
          <EmptyState title="Nothing decided yet" compact>
            The executor trades only inside your mandate; anything else is refused, and the refusal is shown here in plain words. At the end the session report is sealed and minted to you.
          </EmptyState>
        }
      />
    </GlassPanel>
  );
}

/* ------------------------------------------------------------------ Mission Control (task runs) */

const STAGES: { label: string; done: (t: Task) => boolean }[] = [
  { label: "Funded", done: (t) => Boolean(t.fundUrl) },
  { label: "Granted", done: (t) => t.steps.some((s) => s.kind === "grant") },
  { label: "Agents working", done: (t) => t.steps.some((s) => s.kind === "tool" || s.kind === "model" || s.kind === "settling") },
  { label: "Paid on chain", done: (t) => t.settlements.some((s) => s.txHash) },
  { label: "Sealed & minted", done: (t) => Boolean(t.deliverables) },
];

function Mission({ tasks, selected, hosted, onSelect, onChange }: { tasks: Task[]; selected?: string; hosted: boolean; onSelect: (id: string) => void; onChange: () => void }) {
  const task = tasks.find((t) => t.id === selected);
  if (tasks.length === 0) return null;
  return (
    <>
      <GlassPanel eyebrow="Mission control" title="Task runs" className="list a-runs">
        <ul>
          {tasks.map((t) => (
            <li key={t.id}>
              <button className={t.id === selected ? "task on" : "task"} onClick={() => onSelect(t.id)} aria-current={t.id === selected}>
                <span className="task-top">
                  <span className={`badge ${t.status}`}>{t.status}</span>
                  <span className="hash">{t.id.slice(0, 10)}…</span>
                </span>
                <span className="goal">{t.goal}</span>
                <span className="muted">{new Date(t.createdAt).toLocaleString()}</span>
              </button>
            </li>
          ))}
        </ul>
      </GlassPanel>
      {task ? <TaskDetail task={task} hosted={hosted} onChange={onChange} /> : <GlassPanel className="a-detail">Select a run.</GlassPanel>}
    </>
  );
}

function TaskDetail({ task, hosted, onChange }: { task: Task; hosted: boolean; onChange: () => void }) {
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string>();
  const spent = task.settlements.filter((s) => s.txHash).reduce((sum, s) => sum + qorFromWei(s.amountWei), 0);
  const budget = Number(task.budgetQor);
  const canClose = Boolean(task.fundUrl) && (task.status === "done" || task.status === "failed");
  const files = hosted ? hostedTasks.files(task.id) : undefined;
  const name = (f: string) => `qorax-${task.id.slice(2, 10)}-${f}`;

  async function close() {
    setClosing(true);
    setError(undefined);
    try {
      const r = await api.closeTask(task.id);
      if (hosted) hostedTasks.closed(task.id, r.url);
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setClosing(false);
    }
  }

  const decisions: FeedItem[] = task.steps
    .slice()
    .reverse()
    .map((s, i) => ({
      id: `${s.at}-${task.steps.length - i}`,
      at: s.at,
      kind: s.kind,
      tone: /blocked|failed|refused|error/.test(s.kind) ? "bad" : /fallback|redacted/.test(s.kind) ? "warn" : /settled|done|grant|funded|receipt/.test(s.kind) ? "ok" : "neutral",
      title: s.message,
      meta: s.url ? <TxLink href={s.url} label="transaction" /> : undefined,
    }));

  return (
    <GlassPanel
      className="detail a-detail"
      eyebrow={
        <>
          Run <Hash value={task.id} chars={6} copy />
        </>
      }
      title={task.deliverables?.deckTitle ?? "Agent run"}
      actions={<span className={`badge ${task.status}`}>{task.status}</span>}
    >
      <p className="goaltext">{task.goal}</p>
      <ol className="stages" aria-label="Progress">
        {STAGES.map((s, i) => (
          <li key={s.label} className={s.done(task) ? "done" : ""}>
            <span className="stage-n">{String(i + 1).padStart(2, "0")}</span>
            {s.label}
          </li>
        ))}
      </ol>
      <div className="budget">
        <div className="row">
          <span>
            <strong className="mono">{spent.toFixed(2)}</strong> of <span className="mono">{budget}</span> QOR settled
          </span>
          <span className="muted">max {task.perCallQor} QOR per call</span>
        </div>
        <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={budget} aria-valuenow={spent} aria-label="Budget settled">
          <span style={{ width: `${Math.min(100, (spent / budget) * 100)}%` }} />
        </div>
        <div className="chain-facts">
          {task.fundUrl && <TxLink href={task.fundUrl} label="budget deposit" />}
          {task.grantUrl && <TxLink href={task.grantUrl} label="PolicyManager grant" />}
          {task.policyGrant && <Hash value={task.policyGrant} chars={4} />}
          {task.settlements
            .filter((s) => s.url)
            .map((s, i) => (
              <TxLink key={i} href={s.url} label={`${s.capability} settled`} />
            ))}
        </div>
      </div>
      {task.deliverables && (
        <div className="downloads">
          {hosted ? (
            files ? (
              <>
                <Button variant="primary" onClick={() => saveFile(name("presentation.pptx"), base64ToBlob(files.pptxBase64, "application/vnd.openxmlformats-officedocument.presentationml.presentation"))}>
                  Download presentation
                </Button>
                <Button onClick={() => saveFile(name("report.md"), new Blob([files.report], { type: "text/markdown" }))}>Download report</Button>
              </>
            ) : task.anchored?.length ? null : (
              <span className="muted">The files were delivered to the browser that ran this task.</span>
            )
          ) : (
            <>
              <ButtonLink variant="primary" href={api.fileUrl(task.id, "presentation.pptx")}>
                Download presentation
              </ButtonLink>
              <ButtonLink href={api.fileUrl(task.id, "report.md")}>Download report</ButtonLink>
            </>
          )}
        </div>
      )}
      {task.anchored?.length ? <Deliverables tokens={task.anchored} hosted={hosted} /> : null}
      {task.team ? <AgentGraph team={task.team} /> : null}
      {task.error && <p className="banner bad">{task.error}</p>}
      {error && <p className="banner bad">{error}</p>}
      <h3>Decisions and transactions</h3>
      <LiveFeed items={decisions} label="Run activity" announce={task.status === "running"} />
      <div className="row actions">
        <AddressChip address={task.id} label="task" explorer={false} />
        {task.status === "closed" ? (
          <TxLink href={task.closeUrl} label="refunded" />
        ) : (
          <Button onClick={close} disabled={!canClose} loading={closing}>
            {closing ? "Refunding…" : "Close and refund the rest"}
          </Button>
        )}
      </div>
    </GlassPanel>
  );
}
