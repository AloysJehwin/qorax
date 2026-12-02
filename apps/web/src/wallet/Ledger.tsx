import { useCallback, useEffect, useMemo, useState } from "react";
import { formatUnits18, sameAddress, shortAddr } from "./address.ts";
import { useOptionalWallet } from "./WalletProvider.tsx";
import { walletApi, type ChargeKind, type Ledger as LedgerData, type Sums } from "./walletApi.ts";
import "./wallet.css";

const KINDS: { kind: ChargeKind; label: string; color: string }[] = [
  { kind: "l2-payment", label: "L2 micro-payments", color: "var(--qw-k1)" },
  { kind: "escrow-charge", label: "TaskEscrow charges", color: "var(--qw-k2)" },
  { kind: "x402-payment", label: "x402 payments (L1)", color: "var(--qw-k3)" },
  { kind: "vault-trade", label: "Vault trades (cost vs oracle)", color: "var(--qw-k4)" },
  { kind: "window-fee", label: "EVM window fees", color: "var(--qw-k5)" },
  { kind: "gas-fee", label: "Gas fees", color: "var(--qw-k6)" },
];
const kindOf = (k: string) => KINDS.find((x) => x.kind === k);

type GroupBy = "byKind" | "byAgent" | "byCapability" | "byProvider";
const GROUPS: [GroupBy, string][] = [
  ["byKind", "Kind"],
  ["byAgent", "Agent"],
  ["byCapability", "Capability"],
  ["byProvider", "Provider"],
];

/** Every charge the address's money paid, from the chain and the rollup's sequencer. */
export function Ledger({ address }: { address: string }) {
  const w = useOptionalWallet();
  const [data, setData] = useState<LedgerData>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [group, setGroup] = useState<GroupBy>("byKind");
  const [only, setOnly] = useState<ChargeKind | null>(null);

  const load = useCallback(
    async (fresh = false) => {
      setLoading(true);
      setError(undefined);
      try {
        setData(await walletApi.ledger(address, fresh));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [address],
  );
  useEffect(() => void load(), [load]);

  const explorer = w?.config?.network.explorer ?? "https://explore.qore.network";
  const label = useCallback(
    (a: string | undefined) => {
      if (!a) return "-";
      if (sameAddress(a, address)) return "you";
      if (a === "network") return "network (fees)";
      if (a === "you (no agent)") return "you, directly";
      if (data?.agents.some((x) => sameAddress(x, a))) return `agent ${shortAddr(a)}`;
      return /^0x[0-9a-fA-F]{40}$/.test(a) ? shortAddr(a) : a;
    },
    [address, data],
  );

  const entries = useMemo(() => (data?.entries ?? []).filter((e) => !only || e.kind === only), [data, only]);

  return (
    <section className="qw-card qw-ledger" aria-label="Charges ledger">
      <div className="qw-card-head">
        <h2>Charges ledger</h2>
        <div className="qw-row">
          {data && (
            <span className="qw-dim qw-small">
              {data.entries.length} charges · block {Number(data.block).toLocaleString("en-US")} · {data.cache.hit ? `cached ${Math.round(data.cache.ageMs / 1000)}s` : "fresh"} · {data.rpc.calls} reads
              {data.rpc.rateLimited ? `, ${data.rpc.rateLimited} rate-limited` : ""}
            </span>
          )}
          <button type="button" className="qw-btn qw-btn-ghost qw-btn-small" onClick={() => void load(true)} disabled={loading}>
            {loading ? "Reading the chain…" : "Refresh"}
          </button>
        </div>
      </div>
      <p className="qw-dim qw-small">
        Read from the chain, not from what an agent reports: TaskEscrow events, the transaction index (fees and x402 transfers), vault events and
        the rollup's receipts. Vault trade costs are in qUSD, everything else in QOR.
      </p>
      {error && <p className="qw-note qw-note-bad">The ledger could not be read: {error}</p>}
      {!data && !error && <p className="qw-dim">Reading the chain…</p>}
      {data && (
        <>
          <div className="qw-tiles">
            {Object.entries(data.totals).length === 0 && <div className="qw-tile"><span className="qw-tile-label">Total</span><span className="qw-tile-value">0</span></div>}
            {Object.entries(data.totals).map(([asset, v]) => (
              <div className="qw-tile" key={asset}>
                <span className="qw-tile-label">Total paid ({asset})</span>
                <span className="qw-tile-value qw-mono">{formatUnits18(v, 6)}</span>
              </div>
            ))}
            {KINDS.map((k) => {
              const s = data.byKind[k.kind];
              const qor = s?.QOR ?? s?.qUSD;
              return (
                <button key={k.kind} type="button" className={`qw-tile qw-tile-btn${only === k.kind ? " qw-on" : ""}`} onClick={() => setOnly((o) => (o === k.kind ? null : k.kind))} aria-pressed={only === k.kind}>
                  <span className="qw-tile-label">
                    <i className="qw-swatch" style={{ background: k.color }} /> {k.label}
                  </span>
                  <span className="qw-tile-value qw-mono">{qor ? formatUnits18(qor.amountWei, 6) : "0"}</span>
                  <span className="qw-tile-hint">{qor ? `${qor.count} charge${qor.count === 1 ? "" : "s"}` : "none"}</span>
                </button>
              );
            })}
          </div>

          <Timeline data={data} />

          <div className="qw-tabs" role="tablist" aria-label="Group charges by">
            {GROUPS.map(([g, name]) => (
              <button key={g} role="tab" aria-selected={group === g} className={`qw-tab${group === g ? " qw-on" : ""}`} onClick={() => setGroup(g)}>
                {name}
              </button>
            ))}
          </div>
          <Bars sums={data[group]} label={group === "byKind" ? (k) => kindOf(k)?.label ?? k : label} />

          <div className="qw-scroll">
            <table className="qw-table qw-entries">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Kind</th>
                  <th className="qw-num">Amount</th>
                  <th>Agent</th>
                  <th>Capability</th>
                  <th>Paid to</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {entries.slice(0, 200).map((e) => (
                  <tr key={e.id}>
                    <td className="qw-mono qw-small">{e.at ? new Date(e.at).toLocaleString() : `block ${e.block ?? "?"}`}</td>
                    <td>
                      <i className="qw-swatch" style={{ background: kindOf(e.kind)?.color }} /> {kindOf(e.kind)?.label ?? e.kind}
                    </td>
                    <td className="qw-num qw-mono">
                      {formatUnits18(e.amountWei, 6)} {e.asset}
                    </td>
                    <td>{e.agent ? label(e.agent) : "you"}</td>
                    <td className="qw-mono qw-small">{e.capability ?? "-"}</td>
                    <td>{label(e.provider)}</td>
                    <td className="qw-small">
                      {e.url ? (
                        <a href={e.url} target="_blank" rel="noreferrer" title={e.note}>
                          {e.source.replace(/ \(.*\)$/, "")} ↗
                        </a>
                      ) : (
                        <span title={e.note}>{e.source}</span>
                      )}
                      {e.note && <div className="qw-dim">{e.note}</div>}
                    </td>
                  </tr>
                ))}
                {entries.length === 0 && (
                  <tr>
                    <td colSpan={7} className="qw-dim">
                      No charges{only ? " of this kind" : ""} found for {shortAddr(address)}.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {data.notes.length > 0 && (
            <details className="qw-notes">
              <summary>What this ledger could not read ({data.notes.length})</summary>
              <ul>
                {data.notes.map((n) => (
                  <li key={n} className="qw-small">
                    {n}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <p className="qw-dim qw-small">
            Account on the explorer:{" "}
            <a href={`${explorer}/address/${address}`} target="_blank" rel="noreferrer">
              {shortAddr(address, 8)} ↗
            </a>
          </p>
        </>
      )}
    </section>
  );
}

function Bars({ sums, label }: { sums: Sums; label: (k: string) => string }) {
  const rows = Object.entries(sums)
    .flatMap(([k, byAsset]) => Object.entries(byAsset).map(([asset, v]) => ({ k, asset, wei: BigInt(v.amountWei), count: v.count })))
    .sort((a, b) => (b.wei > a.wei ? 1 : b.wei < a.wei ? -1 : 0));
  const max = new Map<string, bigint>();
  for (const r of rows) if (r.wei > (max.get(r.asset) ?? 0n)) max.set(r.asset, r.wei);
  if (rows.length === 0) return <p className="qw-dim">Nothing to group yet.</p>;
  return (
    <ul className="qw-bars">
      {rows.map((r) => {
        const m = max.get(r.asset) ?? 1n;
        const pct = m > 0n ? Number((r.wei * 1000n) / m) / 10 : 0;
        return (
          <li key={`${r.k}|${r.asset}`}>
            <span className="qw-bar-label" title={r.k}>
              {label(r.k)}
            </span>
            <span className="qw-bar-track" aria-hidden>
              <span className="qw-bar-fill" style={{ width: `${Math.max(pct, 1)}%` }} />
            </span>
            <span className="qw-mono qw-num">
              {formatUnits18(r.wei, 6)} {r.asset}
            </span>
            <span className="qw-dim qw-small">×{r.count}</span>
          </li>
        );
      })}
    </ul>
  );
}

function Timeline({ data }: { data: LedgerData }) {
  const buckets = data.timeline.slice(-48);
  if (buckets.length === 0) return null;
  const totals = buckets.map((b) => Object.values(b.byKind).reduce((s, v) => s + BigInt(v ?? "0"), 0n));
  const max = totals.reduce((m, t) => (t > m ? t : m), 1n);
  const W = 640;
  const H = 120;
  const bw = W / buckets.length;
  return (
    <figure className="qw-timeline">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`QOR paid per ${data.timelineUnit}`} preserveAspectRatio="none">
        {buckets.map((b, i) => {
          let y = H;
          return (
            <g key={b.t}>
              <title>
                {new Date(b.t).toLocaleString()}: {formatUnits18(totals[i]!, 6)} QOR
              </title>
              {KINDS.map((k) => {
                const v = BigInt(b.byKind[k.kind] ?? "0");
                if (v === 0n) return null;
                const h = Math.max(1, Number((v * BigInt(H - 4)) / max));
                y -= h;
                return <rect key={k.kind} x={i * bw + 1} y={y} width={Math.max(1, bw - 2)} height={h} fill={k.color} rx={1} />;
              })}
            </g>
          );
        })}
      </svg>
      <figcaption className="qw-dim qw-small">
        QOR paid per {data.timelineUnit}, {new Date(buckets[0]!.t).toLocaleString()} to {new Date(buckets[buckets.length - 1]!.t).toLocaleString()} (UTC buckets); peak{" "}
        {formatUnits18(max, 4)} QOR.
      </figcaption>
    </figure>
  );
}
