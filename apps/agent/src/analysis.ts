/**
 * The analysis agent's side of data.analyze: the program it runs in the sandbox and the
 * sanitized summary it hands on.
 *
 * The program is code mode (blueprint 6.4): one fixed, reviewed Python program that runs
 * inside the gateway's isolated runtime (no network, no secrets, import allowlist), works
 * out which columns hold revenue, price, units, time and categories, and returns only
 * aggregates: tables, up to three PNG charts and a few headline numbers. Raw rows never
 * leave the sandbox except the capability's own five-row sample, which only the analysis
 * agent receives. forPresentation() drops that sample before anything goes further.
 */
import { createHash } from "node:crypto";

export interface Spreadsheet {
  name: string;
  bytes: Uint8Array;
}

export const MAX_SPREADSHEET_BYTES = 1024 * 1024;

/** Reject what data.analyze could not read anyway, before any money is spent. */
export function checkSpreadsheet(s: Spreadsheet): string | undefined {
  if (!/^[\w .()-]{1,80}\.(csv|xlsx)$/i.test(s.name)) return "The spreadsheet must be a .csv or .xlsx file with a plain name.";
  if (s.bytes.length === 0) return "The spreadsheet is empty.";
  if (s.bytes.length > MAX_SPREADSHEET_BYTES) return `The spreadsheet is larger than ${MAX_SPREADSHEET_BYTES / 1024} KB.`;
  const zip = s.bytes[0] === 0x50 && s.bytes[1] === 0x4b && s.bytes[2] === 0x03 && s.bytes[3] === 0x04;
  if (/\.xlsx$/i.test(s.name)) return zip ? undefined : "That .xlsx file is not a valid workbook.";
  if (zip) return "That file is a workbook: name it .xlsx.";
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(s.bytes);
    if (text.includes("\u0000")) return "That .csv file is not text.";
  } catch {
    return "That .csv file is not UTF-8 text.";
  }
  return undefined;
}

const PROGRAM = (hints: Record<string, string>) => `
import re

HINTS = ${JSON.stringify(hints)}
cols = [str(c) for c in df.columns]
d = df.copy()
d.columns = cols

def numeric_cols():
    out = []
    for c in cols:
        s = pd.to_numeric(d[c], errors="coerce")
        if len(d) and s.notna().sum() >= max(1, int(len(d) * 0.8)):
            out.append(c)
    return out

def pick(cands, pattern):
    for c in cands:
        if re.search(pattern, c.lower()):
            return c
    return None

nums = numeric_cols()
timec = pick([c for c in cols if c not in nums], HINTS["time"]) or pick(cols, HINTS["time"])
nums = [c for c in nums if c != timec]
value = pick(nums, HINTS["value"])
if value is None and nums:
    value = max(nums, key=lambda c: float(pd.to_numeric(d[c], errors="coerce").abs().sum()))
price = pick([c for c in nums if c != value], HINTS["price"])
units = pick([c for c in nums if c not in (value, price)], HINTS["units"])
for c in [value, price, units]:
    if c is not None:
        d[c] = pd.to_numeric(d[c], errors="coerce")

cats = []
for c in cols:
    if c in nums or c == timec:
        continue
    n = int(d[c].nunique(dropna=True))
    if 2 <= n <= 12:
        cats.append(c)
def rank(c):
    if re.search(HINTS["category"], c.lower()):
        return 0
    if re.search(HINTS["segment"], c.lower()):
        return 1
    return 2
cats = sorted(cats, key=rank)

tables = {}
headlines = []
price_points = []
BLUE = "#2F6FED"

if value is not None:
    headlines.append("%d rows analysed; total %s: %s" % (len(d), value, format(round(float(d[value].sum()), 2), ",")))

if value is not None and timec is not None:
    t = d.groupby(timec, dropna=True)[value].sum().reset_index().sort_values(timec)
    tables["%s by %s" % (value, timec)] = t
    fig, ax = plt.subplots(figsize=(8, 3.6))
    ax.plot(t[timec].astype(str), t[value], marker="o", color=BLUE)
    ax.set_title("%s by %s" % (value, timec))
    ax.set_xlabel(timec)
    ax.set_ylabel(value)
    ax.tick_params(axis="x", labelrotation=30)
    ax.grid(axis="y", alpha=0.3)
    fig.tight_layout()
    save_chart(fig, "%s by %s" % (value, timec))
    if len(t) >= 2 and float(t[value].iloc[0]) != 0:
        first = float(t[value].iloc[0])
        last = float(t[value].iloc[-1])
        headlines.append("%s went from %s in %s to %s in %s (%+.0f%%)" % (value, format(round(first), ","), t[timec].iloc[0], format(round(last), ","), t[timec].iloc[-1], (last / first - 1) * 100))

for i, c in enumerate(cats[:2]):
    if value is None:
        break
    g = d.groupby(c, dropna=True)
    t = g[value].sum().to_frame()
    if units is not None:
        t[units] = g[units].sum()
    if price is not None:
        t["avg_" + price] = g[price].mean().round(2)
    t["share_pct"] = (t[value] / t[value].sum() * 100).round(1)
    t = t.sort_values(value, ascending=False).reset_index()
    t[value] = t[value].round(2)
    tables["%s by %s" % (value, c)] = t
    top = t.iloc[0]
    headlines.append("Largest %s by %s: %s (%.1f%% of the total)" % (c, value, top[c], float(top["share_pct"])))
    if i == 0:
        fig, ax = plt.subplots(figsize=(8, 3.6))
        ax.bar(t[c].astype(str), t[value], color=BLUE)
        ax.set_title("%s by %s" % (value, c))
        ax.set_ylabel(value)
        ax.grid(axis="y", alpha=0.3)
        fig.tight_layout()
        save_chart(fig, "%s by %s" % (value, c))

if price is not None and cats:
    c = cats[0]
    p = d.groupby(c, dropna=True)[price].mean().round(2).sort_values()
    for k, v in p.items():
        price_points.append({"name": str(k), "avgPrice": float(v)})
    fig, ax = plt.subplots(figsize=(8, 3.6))
    ax.bar([str(k) for k in p.index], list(p.values), color="#1B2430")
    ax.set_title("Average %s by %s" % (price, c))
    ax.set_ylabel(price)
    ax.grid(axis="y", alpha=0.3)
    fig.tight_layout()
    save_chart(fig, "Average %s by %s" % (price, c))
    headlines.append("Average %s by %s: %s" % (price, c, ", ".join(["%s %.2f" % (pp["name"], pp["avgPrice"]) for pp in price_points])))

result = {
    "headlines": headlines[:8],
    "columns": {"value": value, "price": price, "units": units, "time": timec, "categories": cats[:2]},
    "category": cats[0] if cats else None,
    "pricePoints": price_points[:12],
}
`;

/** Column-name hints for the program (regular expressions over lowercase column names). */
export const ANALYSIS_HINTS = {
  value: "revenue|sales|amount|mrr|arr|income|total|bookings",
  price: "price|rate|arpu|per_seat|per seat|per_user",
  units: "seat|unit|qty|quantity|users|licen|customers|accounts",
  time: "month|date|period|week|quarter|year|day",
  category: "plan|tier|product|package|edition|sku",
  segment: "region|segment|channel|market|country|team",
};

export const ANALYST_PROGRAM = PROGRAM(ANALYSIS_HINTS);

/** The data.analyze input the analysis agent sends: the file plus the fixed program. */
export function analysisRequest(sheet: Spreadsheet): Record<string, unknown> {
  return { file: { name: sheet.name, base64: Buffer.from(sheet.bytes).toString("base64") }, code: ANALYST_PROGRAM };
}

export type Cell = string | number | boolean | null;

/** What the presentation agent receives: aggregates only, never the raw rows. */
export interface AnalysisForDeck {
  source: { name: string; format: string; rows: number; columns: number; sha256: string };
  headlines: string[];
  tables: { name: string; columns: string[]; rows: Cell[][] }[];
  charts: { name: string; base64: string }[];
  /** Average price by the main category (e.g. plan), for the comparison with competitors. */
  pricePoints: { name: string; avgPrice: number }[];
  category?: string;
  priceColumn?: string;
  valueColumn?: string;
  notes: string[];
  withheldRawRows: number;
  sandbox: { backend: string; isolation: string; durationMs: number };
}

const str = (v: unknown, max = 200): string => (typeof v === "string" ? v.slice(0, max) : "");
const isCell = (v: unknown): v is Cell => v === null || ["string", "number", "boolean"].includes(typeof v);

/**
 * Keep only aggregates from a data.analyze result: tables, charts, headline numbers and
 * provenance. The five-row `sample` (raw rows) and the column profile are dropped here,
 * so the presentation agent never receives any input row.
 */
export function forPresentation(raw: unknown): AnalysisForDeck {
  const r = (raw ?? {}) as Record<string, unknown>;
  const input = (r.input ?? {}) as Record<string, unknown>;
  const result = (r.result ?? {}) as Record<string, unknown>;
  const columns = (result.columns ?? {}) as Record<string, unknown>;
  const tables = Array.isArray(r.tables) ? r.tables : [];
  const charts = Array.isArray(r.charts) ? r.charts : [];
  const sandbox = (r.sandbox ?? {}) as Record<string, unknown>;
  return {
    source: { name: str(input.name, 120), format: str(input.format, 8), rows: Number(r.rowCount ?? 0), columns: Number(r.columnCount ?? 0), sha256: str(input.sha256, 80) },
    headlines: (Array.isArray(result.headlines) ? result.headlines : []).map((h) => str(h, 240)).filter(Boolean).slice(0, 8),
    tables: tables.slice(0, 6).map((t) => {
      const x = t as Record<string, unknown>;
      return {
        name: str(x.name, 80),
        columns: (Array.isArray(x.columns) ? x.columns : []).map((c) => str(c, 60)).slice(0, 8),
        rows: (Array.isArray(x.rows) ? x.rows : []).slice(0, 20).map((row) => (Array.isArray(row) ? row.slice(0, 8).map((v) => (isCell(v) ? v : null)) : [])),
      };
    }),
    charts: charts
      .slice(0, 3)
      .map((c) => c as Record<string, unknown>)
      .filter((c) => c.mediaType === "image/png" && typeof c.base64 === "string")
      .map((c) => ({ name: str(c.name, 80), base64: c.base64 as string })),
    pricePoints: (Array.isArray(result.pricePoints) ? result.pricePoints : [])
      .map((p) => p as Record<string, unknown>)
      .filter((p) => typeof p.avgPrice === "number" && Number.isFinite(p.avgPrice))
      .map((p) => ({ name: str(p.name, 60), avgPrice: p.avgPrice as number }))
      .slice(0, 12),
    ...(typeof result.category === "string" ? { category: result.category } : {}),
    ...(typeof columns.price === "string" ? { priceColumn: columns.price } : {}),
    ...(typeof columns.value === "string" ? { valueColumn: columns.value } : {}),
    notes: (Array.isArray(r.notes) ? r.notes : []).map((n) => str(n, 200)).slice(0, 10),
    withheldRawRows: Number(r.withheldRawRows ?? 0),
    sandbox: { backend: str(sandbox.backend, 20), isolation: str(sandbox.isolation, 200), durationMs: Number(sandbox.durationMs ?? 0) },
  };
}

export const sha256Hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
