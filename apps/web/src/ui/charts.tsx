import { useEffect, useId, useRef, useState, type ReactNode } from "react";

/** Width of an element, kept current with a ResizeObserver (charts draw at real pixels, so text never stretches). */
function useWidth<T extends HTMLElement>(fallback = 600) {
  const ref = useRef<T>(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth || fallback);
    const ro = new ResizeObserver(([e]) => e && setW(Math.max(120, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [fallback]);
  return [ref, w] as const;
}

/* ------------------------------------------------------------------ Sparkline */

export function Sparkline({ values, width = 120, height = 32, tone, label }: { values: number[]; width?: number; height?: number; tone?: "ok" | "warn"; label: string }) {
  if (values.length < 2) return <svg className="spark" width={width} height={height} role="img" aria-label={`${label}: not enough data`} />;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const d = values
    .map((v, i) => `${i ? "L" : "M"}${((i / (values.length - 1)) * width).toFixed(1)} ${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`)
    .join(" ");
  return (
    <svg className={`spark${tone ? ` ${tone}` : ""}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${label}: ${values.length} points, last ${values[values.length - 1]}`}>
      <path className="line" d={d} />
    </svg>
  );
}

/* ------------------------------------------------------------------ PriceChart */

export interface PricePoint {
  /** ms epoch */
  t: number;
  price: number;
}

export interface ChartTrade {
  t: number;
  price: number;
  /** Inside the mandate's slippage band. */
  ok: boolean;
}

/**
 * The oracle price with the mandate's slippage band drawn around it: a trade may only
 * execute inside the ribbon. Executed trades show as dots (verdigris inside, ember outside).
 */
export function PriceChart({
  points,
  bandPct,
  trades = [],
  height = 220,
  label,
  unit = "",
  decimals = 2,
  empty,
  compare,
}: {
  points: PricePoint[];
  /** A second series drawn dashed over the same axes, e.g. the AMM pool's price against the oracle. */
  compare?: { label: string; points: PricePoint[] };
  /** Max slippage versus the oracle, in percent (0.5 = 50 bps). */
  bandPct?: number;
  trades?: ChartTrade[];
  height?: number;
  label: string;
  unit?: string;
  decimals?: number;
  empty?: ReactNode;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const gid = useId().replace(/:/g, "");
  if (points.length < 2) return <div ref={ref} className="chart-wrap">{empty}</div>;

  const pad = { l: 8, r: 58, t: 12, b: 22 };
  const w = width - pad.l - pad.r;
  const h = height - pad.t - pad.b;
  const band = (bandPct ?? 0) / 100;
  const cmp = compare?.points.filter((p) => p.t >= points[0]!.t && p.t <= points[points.length - 1]!.t) ?? [];
  const lo = Math.min(...points.map((p) => p.price * (1 - band)), ...trades.map((t) => t.price), ...cmp.map((p) => p.price));
  const hi = Math.max(...points.map((p) => p.price * (1 + band)), ...trades.map((t) => t.price), ...cmp.map((p) => p.price));
  const yPad = (hi - lo || hi || 1) * 0.08;
  const y0 = lo - yPad;
  const y1 = hi + yPad;
  const t0 = points[0]!.t;
  const t1 = points[points.length - 1]!.t;
  const x = (t: number) => pad.l + ((t - t0) / (t1 - t0 || 1)) * w;
  const y = (v: number) => pad.t + (1 - (v - y0) / (y1 - y0 || 1)) * h;
  const path = (f: (p: PricePoint) => number) => points.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)} ${y(f(p)).toFixed(1)}`).join(" ");
  const line = path((p) => p.price);
  const upper = path((p) => p.price * (1 + band));
  const lowerRev = points
    .slice()
    .reverse()
    .map((p) => `L${x(p.t).toFixed(1)} ${y(p.price * (1 - band)).toFixed(1)}`)
    .join(" ");
  const last = points[points.length - 1]!;
  const ticks = [0, 0.5, 1].map((k) => y0 + (y1 - y0) * k);
  const fmt = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  const time = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });

  return (
    <div ref={ref} className="chart-wrap">
      <svg className="chart" width={width} height={height} role="img" aria-label={`${label}: last ${fmt(last.price)} ${unit}${band ? `, band ±${bandPct}%` : ""}`}>
        <defs>
          <linearGradient id={`a${gid}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--blush)" stopOpacity="0.16" />
            <stop offset="100%" stopColor="var(--blush)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g className="grid">
          {ticks.map((v) => (
            <line key={v} x1={pad.l} x2={pad.l + w} y1={y(v)} y2={y(v)} />
          ))}
        </g>
        {ticks.map((v) => (
          <text key={v} x={pad.l + w + 8} y={y(v) + 3.5}>
            {fmt(v)}
          </text>
        ))}
        <text x={pad.l} y={height - 6}>
          {time(t0)}
        </text>
        <text x={pad.l + w} y={height - 6} textAnchor="end">
          {time(t1)}
        </text>
        {band > 0 && (
          <>
            <path className="band" d={`${upper} ${lowerRev} Z`} />
            <path className="band-edge" d={upper} />
            <path className="band-edge" d={path((p) => p.price * (1 - band))} />
          </>
        )}
        <path d={`${line} L${x(t1).toFixed(1)} ${pad.t + h} L${x(t0).toFixed(1)} ${pad.t + h} Z`} fill={`url(#a${gid})`} />
        <path className="line" d={line} />
        {cmp.length > 1 && (
          <path className="line-compare" d={cmp.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)} ${y(p.price).toFixed(1)}`).join(" ")}>
            <title>{compare!.label}</title>
          </path>
        )}
        {trades.map((t, i) => (
          <circle key={i} cx={x(t.t)} cy={y(t.price)} r={3.5} fill={t.ok ? "var(--verdigris)" : "var(--ember)"} stroke="var(--cellar)" strokeWidth="1.5" />
        ))}
        <circle className="last-halo" cx={x(last.t)} cy={y(last.price)} r={7} />
        <circle className="last" cx={x(last.t)} cy={y(last.price)} r={3} />
      </svg>
    </div>
  );
}
