import { qorFromWei, type Status, type Task } from "../api.ts";
import { rdkParams, rdkRollups } from "../data/rdk.ts";
import { costPerCharge, weiToQorNumber } from "../data/guardianApi.ts";
import { oracleLatest } from "../data/onchain.ts";
import { batchTone } from "./L2.tsx";
import { sources, useLoadable, type Decision, type GuardianAgent, type L2Batch, type L2Receipt, type Mandate, type OracleTick, type Position } from "../data/sources.ts";
import { useSentinel, weiToQor } from "../sentinelApi.ts";
import { useOptionalWallet } from "../wallet/index.ts";
import {
  AddressChip,
  BlockHeight,
  ButtonLink,
  Countdown,
  EmptyState,
  GlassPanel,
  Icon,
  LiveFeed,
  PageHeader,
  Pill,
  PqBadge,
  Skeleton,
  Stat,
  TxLink,
  formatInt,
  rpc,
  shortHash,
  timeAgo,
  useChainHead,
  type FeedItem,
  type IconName,
} from "../ui/index.ts";

export const ORACLE_PAIR = "ETH/USD";
/** The wallet backend warns below this (GET /api/wallet/config lowGasWei, 0.5 QOR). */
const LOW_GAS_QOR = 0.5;

const ROLES: { role: GuardianAgent["role"]; icon: IconName; title: string; does: string; bound: string }[] = [
  { role: "watcher", icon: "oracle", title: "Watcher", does: "Buys ML-DSA-87-signed oracle ticks and pool snapshots per call over x402, paid on the L2.", bound: "data budget · L2 receipts" },
  { role: "analyst", icon: "bolt", title: "Analyst", does: "Computes deviation, depth and volatility, and the next move, in a sandbox with no network and no keys.", bound: "sandbox · no egress" },
  { role: "executor", icon: "vault", title: "Executor", does: "Rebalances through your vault, which checks a PQ-signed oracle report on chain first.", bound: "AgentVault caps · slippage" },
];

const num = (s: string | undefined | null) => (s === undefined || s === null || s === "" ? undefined : Number(s));
const fmt = (n: number | undefined, d = 2) => (n === undefined || Number.isNaN(n) ? undefined : n.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: Math.min(d, 2) }));
/** "1.248267 QOR" -> 1.248267 */
const qorOfStatus = (s: string | undefined) => (s ? Number.parseFloat(s) : undefined);
const reasonOf = (l: { state: string; reason?: string; error?: string }) => (l.state === "awaiting" ? l.reason : l.state === "error" ? l.error : "Reading…");

/**
 * Guardian: the overview. Vault value at the oracle price, the active mandate and its caps,
 * the agents and what they spent, the latest sealed decisions, the L2 and the Sentinel's
 * re-checks. Every figure comes from the backend or the chain; a source that is not
 * reachable says so.
 */
export function Guardian({ status, tasks }: { status: Status; tasks: Task[] }) {
  const g = sources.guardian();
  const head = useChainHead();
  const wallet = useOptionalWallet();
  const { report, loading: scanning, error: scanError } = useSentinel();
  const mandates = useLoadable<Mandate[]>(g.mandates, "No mandate source.", [], 15000);
  const positions = useLoadable<Position[]>(g.positions, "No position source.", [], 15000);
  const decisions = useLoadable<Decision[]>(g.decisions, "No decision source.", [], 10000);
  const agents = useLoadable<GuardianAgent[]>(g.agents, "No agent source.", [], 10000);
  const ticks = useLoadable<OracleTick[]>(g.oracleTicks ? () => g.oracleTicks!(ORACLE_PAIR, 1) : undefined, "No oracle source.", [], 15000);
  const l2 = sources.l2();
  const l2Batches = useLoadable<L2Batch[]>(l2 ? () => l2.batches() : undefined, "No L2 source.", [], 15000);
  const agentEvm = status.agent?.evm;
  const l2Receipts = useLoadable<L2Receipt[]>(l2?.receiptsOf && agentEvm ? () => l2.receiptsOf!(agentEvm) : undefined, "No L2 source.", [agentEvm], 15000);
  const rollups = useLoadable(() => Promise.all([rdkRollups(), rdkParams()]), "", []);

  // The oracle price: the runner's latest tick, else QoreOracle.latest(ETH/USD) read on chain.
  const oracleAddr = wallet?.config?.contracts.oracle;
  const chainOracle = useLoadable(oracleAddr ? () => oracleLatest(rpc, oracleAddr) : undefined, "No oracle address.", [oracleAddr], 30000);
  const lastTick = ticks.state === "ready" ? ticks.data.at(-1) : undefined;
  const oracle = lastTick ?? (chainOracle.state === "ready" ? { price: chainOracle.data.price } : undefined);
  const walletVaults = wallet?.balances?.vaults ?? [];
  const positionsValue = positions.state === "ready" && positions.data.length ? positions.data.reduce((s, p) => s + Number(p.valueQusd), 0) : undefined;
  // Without the runner's positions: the connected owner's vaults, qETH valued at the oracle price.
  const walletValue =
    walletVaults.length && oracle
      ? walletVaults.reduce((s, v) => s + weiToQorNumber(v.qUSD ?? "0") + weiToQorNumber(v.qETH ?? "0") * oracle.price, 0)
      : undefined;
  const value = positionsValue ?? walletValue;
  const active = mandates.state === "ready" ? mandates.data.find((m) => m.status === "active") : undefined;
  // Without the runner: the connected owner's vault, read on chain (remainingToday from the vault itself).
  const vaultMandate = walletVaults.find((v) => v.mandate && v.mandate.expiresAt * 1000 > Date.now());
  const vm = vaultMandate?.mandate;
  const capMax = active ? num(active.maxPerDay) : vm ? weiToQorNumber(vm.maxTradeQuotePerDay) : undefined;
  const capUsed = active ? num(active.spentToday) : vm && vaultMandate?.remainingToday ? capMax! - weiToQorNumber(vaultMandate.remainingToday) : undefined;
  const agentSpendUqor = agents.state === "ready" ? agents.data.reduce((s, a) => s + Number(a.spentUqor ?? 0), 0) : undefined;
  const settled = report?.escrow.charges ?? [];
  const settledQor = settled.reduce((s, c) => s + weiToQor(c.amountWei), 0);
  const lastTeam = tasks.find((t) => t.team)?.team;
  const gas = qorOfStatus(status.agent?.balance);
  const lowGas = gas !== undefined && gas < LOW_GAS_QOR;
  const cost = l2Batches.state === "ready" ? costPerCharge(l2Batches.data) : undefined;
  const nextFinal = l2Batches.state === "ready" ? l2Batches.data.filter((b) => b.status === "pending" && b.finalTime).sort((a, b) => a.finalTime! - b.finalTime!)[0] : undefined;

  return (
    <>
      <PageHeader
        eyebrow="Guard · Overview"
        title="Guardian"
        meta={
          <>
            <AddressChip address={status.owner.evm} label="owner" explorer={status.network.explorer} />
            <PqBadge state={status.owner.pqcKey === "registered" ? "verified" : "unknown"} text={status.owner.pqcKey === "registered" ? "key registered on chain" : "key not registered"} />
          </>
        }
      >
        Post-quantum agents watch your pool's liquidity and oracle price, and act only inside the mandate you signed. Every decision is sealed and minted to you.
      </PageHeader>

      {lowGas && (
        <p className="banner warn" role="status">
          The agent's gas is low: <strong className="mono">{gas!.toFixed(3)} QOR</strong> on <AddressChip address={status.agent!.evm} plain /> (below {LOW_GAS_QOR} QOR). It pays its own gas and EVM window
          fees; fund it from <a href="#/wallet">Wallet</a> before its next trade fails.
        </p>
      )}

      <GlassPanel className="ledger" aria-label="Position summary">
        <div className="stats-row">
          <Stat
            hero
            label="Vault value"
            value={fmt(value)}
            unit="qUSD"
            awaitingText={wallet?.address ? (walletVaults.length ? "oracle price" : "no vault yet") : "connect a wallet"}
            foot={oracle ? <span>at the oracle's {fmt(oracle.price)}{lastTick ? "" : " (on chain)"} · test tokens</span> : undefined}
          />
          <Stat
            label="Caps used today"
            value={capUsed !== undefined && capMax !== undefined ? `${fmt(capUsed, 0)} / ${fmt(capMax, 0)}` : active || vm ? undefined : mandates.state === "ready" || walletVaults.length ? "no mandate" : undefined}
            unit={active || vm ? "qUSD" : undefined}
            awaitingText="mandates"
            foot={
              active || vm ? (
                <span>
                  ±{((active?.maxSlippageBps ?? vm!.maxSlippageBps) / 100).toFixed(2)}% · until{" "}
                  {new Date((active?.expiresAt ?? vm!.expiresAt) * 1000).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}
                </span>
              ) : undefined
            }
          />
          <Stat
            label="Agents' spend"
            value={agentSpendUqor !== undefined ? fmt(agentSpendUqor / 1e6, 4) : undefined}
            unit="QOR"
            awaitingText="agents"
            foot={agents.state === "ready" ? <span>{agents.data.filter((a) => a.status !== "idle" && a.status !== "paused").length} of {agents.data.length} active</span> : undefined}
          />
          <Stat
            label="Agent's L2 receipts"
            value={l2Receipts.state === "ready" ? formatInt(l2Receipts.data.length) : undefined}
            awaitingText="L2"
            foot={
              cost?.perChargeQor !== undefined ? (
                <span>≤ {cost.perChargeQor.toFixed(4)} QOR per charge on L1</span>
              ) : l2Batches.state === "ready" ? (
                <span>{l2Batches.data.length} batches</span>
              ) : undefined
            }
          />
          <Stat
            label="Receipts re-verified"
            value={report ? `${report.escrow.signatures.verified}/${report.escrow.signatures.checked}` : undefined}
            awaitingText={scanError ? "sentinel offline" : "scanning"}
            foot={report ? <span>Sentinel · {settledQor.toFixed(2)} QOR via pqcVerify</span> : undefined}
          />
          <Stat
            label="Agent gas"
            value={gas !== undefined ? gas.toFixed(3) : undefined}
            unit="QOR"
            awaitingText="no agent"
            foot={<span>{lowGas ? <span className="badmark">low · fund it</span> : head.block ? <>L1 #{formatInt(head.block)}</> : status.network.chainId}</span>}
          />
        </div>
      </GlassPanel>

      <div className="board guardian-board">
        <GlassPanel
          className="a-mand"
          eyebrow="Mandates & positions"
          title="What your agents may do"
          actions={
            <ButtonLink variant="primary" size="sm" href="#/mandate" icon="plus">
              New mandate
            </ButtonLink>
          }
        >
          {mandates.state === "ready" && mandates.data.length > 0 ? (
            <ul className="mandates">
              {mandates.data.map((m) => {
                const used = num(m.spentToday);
                const max = num(m.maxPerDay);
                return (
                  <li key={m.id}>
                    <div className="row">
                      <strong className="mono">{shortHash(m.id, 6)}</strong>
                      <Pill tone={m.status === "active" ? "ok" : m.status === "paused" ? "warn" : "neutral"} dot>
                        {m.status}
                      </Pill>
                    </div>
                    <span className="muted">
                      ≤ {m.maxPerTx} qUSD/trade · ≤ {m.maxPerDay} qUSD/day · ±{(m.maxSlippageBps / 100).toFixed(2)}% · data {m.dataSpentQor}/{m.dataBudgetQor} QOR
                      {m.cashOut.kind === "price-below" ? ` · cash out below ${m.cashOut.price}` : ""}
                    </span>
                    {used !== undefined && max ? (
                      <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={max} aria-valuenow={used} aria-label="Daily cap used">
                        <span style={{ width: `${Math.min(100, (used / max) * 100)}%` }} />
                      </div>
                    ) : null}
                    <span className="chain-facts">
                      <AddressChip address={m.vault} label="vault" />
                      <TxLink hash={m.txHash} label="signed" />
                      {m.createdBlock ? <BlockHeight value={m.createdBlock} /> : null}
                      {m.status === "active" && <Countdown until={m.expiresAt} doneLabel="expired" />}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : walletVaults.some((v) => v.mandate) ? (
            <ul className="mandates">
              {walletVaults
                .filter((v) => v.mandate)
                .map((v) => (
                  <li key={v.address}>
                    <div className="row">
                      <strong>Your vault</strong>
                      <Pill tone={v.mandate!.expiresAt * 1000 > Date.now() ? "ok" : "neutral"} dot>
                        {v.mandate!.expiresAt * 1000 > Date.now() ? "active" : "expired"}
                      </Pill>
                    </div>
                    <span className="muted">
                      ≤ {fmt(weiToQorNumber(v.mandate!.maxTradeQuotePerTx), 0)} qUSD/trade · ≤ {fmt(weiToQorNumber(v.mandate!.maxTradeQuotePerDay), 0)} qUSD/day · ±
                      {(v.mandate!.maxSlippageBps / 100).toFixed(2)}% · data {fmt(weiToQorNumber(v.mandate!.dataBudgetWei), 3)} QOR
                      {v.remainingToday ? ` · ${fmt(weiToQorNumber(v.remainingToday), 0)} qUSD left today` : ""}
                    </span>
                    {v.remainingToday && (
                      <div
                        className="bar"
                        role="progressbar"
                        aria-label="Daily cap used"
                        aria-valuemin={0}
                        aria-valuemax={weiToQorNumber(v.mandate!.maxTradeQuotePerDay)}
                        aria-valuenow={weiToQorNumber(v.mandate!.maxTradeQuotePerDay) - weiToQorNumber(v.remainingToday)}
                      >
                        <span style={{ width: `${Math.min(100, (1 - weiToQorNumber(v.remainingToday) / weiToQorNumber(v.mandate!.maxTradeQuotePerDay)) * 100)}%` }} />
                      </div>
                    )}
                    <ul className="kv vault-holdings">
                      <li>
                        <span>qETH</span>
                        <span className="mono">
                          {fmt(weiToQorNumber(v.qETH ?? "0"), 4)}
                          {oracle ? <span className="muted"> · {fmt(weiToQorNumber(v.qETH ?? "0") * oracle.price)} qUSD</span> : null}
                        </span>
                      </li>
                      <li>
                        <span>qUSD</span>
                        <span className="mono">{fmt(weiToQorNumber(v.qUSD ?? "0"))}</span>
                      </li>
                      <li>
                        <span>Cash out below</span>
                        <span className="mono">{v.mandate!.cashOutBelowPrice && v.mandate!.cashOutBelowPrice !== "0" ? `${fmt(Number(v.mandate!.cashOutBelowPrice) / 1e8)} USD` : "off"}</span>
                      </li>
                    </ul>
                    <span className="chain-facts">
                      <AddressChip address={v.address} label="vault" />
                      <AddressChip address={v.mandate!.executor} label="executor" />
                      <Countdown until={v.mandate!.expiresAt} doneLabel="expired" />
                    </span>
                  </li>
                ))}
            </ul>
          ) : (
            <EmptyState
              title={mandates.state === "ready" ? "No mandate yet" : "No mandate to show"}
              action={
                <ButtonLink href="#/mandate" icon="mandate">
                  Sign one
                </ButtonLink>
              }
            >
              {mandates.state === "ready" ? "A mandate names the pool, trade caps, slippage versus the oracle, a cash-out price and a data budget." : reasonOf(mandates)}{" "}
              {!wallet?.address && "Connect a wallet to see your own vault."}
            </EmptyState>
          )}
          {positions.state === "ready" && positions.data.length > 0 && (
            <>
              <h3>Positions</h3>
              <ul className="kv">
                {positions.data.map((p) => (
                  <li key={`${p.mandateId}-${p.pool.address}`}>
                    <span>
                      {p.pool.label} <AddressChip address={p.pool.address} plain identicon={false} />
                    </span>
                    <span className="mono">
                      {p.amount0} {p.pool.token0.symbol} · {p.amount1} {p.pool.token1.symbol} · {fmt(Number(p.valueQusd))} qUSD
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </GlassPanel>

        <GlassPanel className="a-decide" eyebrow="Decisions" title="Latest decisions" description="Each decision is signed by the agent's ML-DSA-87 key; sealed sessions are minted to you as an ERC-721.">
          {decisions.state === "ready" && decisions.data.length > 0 ? (
            <LiveFeed
              label="Latest decisions"
              items={decisions.data
                .slice()
                .sort((a, b) => b.at - a.at)
                .slice(0, 30)
                .map(
                  (d): FeedItem => ({
                    id: d.id,
                    at: d.at,
                    kind: d.action,
                    tone: d.action === "refused" || !d.withinMandate ? "bad" : d.action === "hold" ? "neutral" : "ok",
                    title: (
                      <>
                        <strong>{d.agent}</strong> · {d.summary}
                      </>
                    ),
                    meta: (
                      <>
                        {d.tokenId && <Pill tone="accent">ERC-721 #{d.tokenId}</Pill>}
                        {d.txHash && <TxLink hash={d.txHash} />}
                        {d.oracleReportHash && <span className="hash">report {shortHash(d.oracleReportHash, 4)}</span>}
                      </>
                    ),
                  }),
                )}
            />
          ) : (
            <EmptyState title="No decision yet" compact action={<ButtonLink href="#/live" icon="live">Start watching</ButtonLink>}>
              {decisions.state === "ready" ? "Start a watch session on Live; the watcher, analyst and executor log every decision here." : reasonOf(decisions)}
            </EmptyState>
          )}
        </GlassPanel>

        <GlassPanel
          className="a-settle"
          eyebrow="L1 activity · Sentinel"
          title="Settlements re-checked"
          description={
            <>
              TaskEscrow Charged events read from the chain by Qore Sentinel; each gateway receipt's ML-DSA-87 signature is re-verified off chain.
              {report && (
                <>
                  {" "}
                  Blocks <span className="mono">{formatInt(report.scanned.fromBlock)}–{formatInt(report.scanned.toBlock)}</span>.
                </>
              )}
            </>
          }
        >
          {report ? (
            <LiveFeed
              label="Escrow settlements"
              items={settled
                .slice()
                .sort((a, b) => Number(b.block) - Number(a.block))
                .slice(0, 12)
                .map(
                  (c): FeedItem => ({
                    id: c.tx + c.receiptId,
                    kind: "settled",
                    tone: c.signature === "failed" ? "bad" : "ok",
                    stamp: <BlockHeight value={c.block} label="" explorer={false} />,
                    title: (
                      <>
                        <strong className="mono">{weiToQor(c.amountWei)} QOR</strong> paid to <AddressChip address={c.provider} plain />
                      </>
                    ),
                    meta: (
                      <>
                        <PqBadge state={c.signature === "verified" ? "verified" : c.signature === "failed" ? "failed" : "unknown"} text={c.signature === "verified" ? "✓ receipt re-verified" : c.signature === "failed" ? "✗ signature failed" : "not re-checked"} />
                        <TxLink hash={c.tx} />
                      </>
                    ),
                  }),
                )}
              empty={<EmptyState title="No settlement on chain yet" compact />}
            />
          ) : scanError ? (
            <p className="banner bad">Sentinel unavailable: {scanError}</p>
          ) : (
            <Skeleton lines={5} height={14} />
          )}
          {scanning && report && <p className="muted">Rescanning…</p>}
        </GlassPanel>

        <GlassPanel className="a-agents" eyebrow="Agents" title="The guardian team">
          <ul className="roster">
            {ROLES.map((r) => {
              const a = agents.state === "ready" ? agents.data.find((x) => x.role === r.role) : undefined;
              return (
                <li key={r.role}>
                  <span className="roster-icon">
                    <Icon name={r.icon} />
                  </span>
                  <div>
                    <div className="row">
                      <strong>{r.title}</strong>
                      {a ? (
                        <Pill tone={a.status === "failed" ? "bad" : a.status === "paused" || a.status === "idle" ? "neutral" : "ok"} pulse={a.status === "watching" || a.status === "executing" || a.status === "computing"}>
                          {a.status}
                        </Pill>
                      ) : (
                        <Pill>{agents.state === "ready" ? "not running" : agents.state === "loading" ? "reading" : "no status"}</Pill>
                      )}
                    </div>
                    <p className="muted">{r.does}</p>
                    <span className="roster-bound">bounded by {r.bound}</span>
                    {a && (
                      <span className="chain-facts roster-facts">
                        {a.address && <AddressChip address={a.address} />}
                        {a.callsToday !== undefined && <span className="mono muted">{formatInt(a.callsToday)} calls today</span>}
                        {a.spentUqor !== undefined && <span className="mono muted">{(Number(a.spentUqor) / 1e6).toFixed(4)} QOR spent</span>}
                        {a.lastActionAt && <span className="muted">{timeAgo(a.lastActionAt)}</span>}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {agents.state !== "ready" && <p className="muted">{reasonOf(agents)}</p>}
          {lastTeam && (
            <p className="team-note-line">
              <Icon name="live" /> Your last task team ran {lastTeam.agents.length} agents · {lastTeam.agents.reduce((s, a) => s + qorFromWei(a.settledWei), 0).toFixed(2)} QOR settled
            </p>
          )}
        </GlassPanel>

        <GlassPanel className="a-l2" eyebrow="L2 activity" title="QoreAgent L2" actions={<ButtonLink size="sm" href="#/l2">Explorer</ButtonLink>}>
          {l2Batches.state === "ready" ? (
            <>
              <ul className="kv">
                {l2Batches.data.slice(0, 6).map((b) => (
                  <li key={b.index}>
                    <span>
                      batch <span className="mono">#{b.index}</span>
                      {b.payments
                        ? ` · ${b.payments} payment${b.payments === 1 ? "" : "s"}`
                        : b.vouchers !== undefined
                          ? ` · ${b.vouchers} cumulative voucher${b.vouchers === 1 ? "" : "s"}`
                          : ` · ${b.txCount} op${b.txCount === 1 ? "" : "s"}`}
                    </span>
                    <span className="chain-facts">
                      {b.status === "pending" && b.finalTime ? <Countdown until={b.finalTime} doneLabel="final" /> : null}
                      <Pill tone={batchTone(b.status)}>{b.status}</Pill>
                      {b.l1Tx && <TxLink hash={b.l1Tx} {...(b.l1TxUrl ? { href: b.l1TxUrl } : {})} label="L1" />}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="muted l2-foot">
                {l2Receipts.state === "ready" ? `${formatInt(l2Receipts.data.length)} receipts paid by the agent` : "Agent receipts: reading"}
                {nextFinal?.finalTime ? (
                  <>
                    {" "}
                    · next final in <Countdown until={nextFinal.finalTime} />
                  </>
                ) : null}
                {cost?.perChargeQor !== undefined ? ` · ≤ ${cost.perChargeQor.toFixed(4)} QOR per charge vs 0.029 on L1 escrow` : ""}
              </p>
            </>
          ) : (
            <EmptyState title="QoreAgent L2 not reachable" compact>
              {reasonOf(l2Batches)} Oracle ticks are paid there as micro-payments and settle on L1 in batches.
            </EmptyState>
          )}
          {rollups.state === "ready" && (
            <div className="network-l2">
              <span className="stat-label">On QoreChain x/rdk now</span>
              <p>
                <strong className="mono">{rollups.data[0].filter((r) => r.status === "active").length}</strong> active rollups ·{" "}
                <strong className="mono">{rollups.data[1].defaultChallengeWindowSec}</strong> s challenge window ·{" "}
                <strong className="mono">{formatInt(rollups.data[1].minStakeQor)}</strong> QOR stake to register
              </p>
            </div>
          )}
        </GlassPanel>

        <GlassPanel className="a-escrow" eyebrow="Escrow" title="Budgets on chain">
          {report ? (
            <ul className="kv fill">
              {report.escrow.tasks
                .slice()
                .reverse()
                .slice(0, 40)
                .map((t) => (
                  <li key={t.taskId}>
                    <span className="mono">
                      <TxLink hash={t.openedTx} label={shortHash(t.taskId, 4)} />
                    </span>
                    <span className="mono">
                      {weiToQor(t.spentWei)}/{weiToQor(t.budgetWei)} QOR{" "}
                      {t.closed ? <Pill>closed</Pill> : t.expired ? <Pill tone="warn">expired</Pill> : <Pill tone="ok">open</Pill>}
                    </span>
                  </li>
                ))}
            </ul>
          ) : (
            <Skeleton lines={4} height={14} />
          )}
        </GlassPanel>
      </div>
    </>
  );
}
