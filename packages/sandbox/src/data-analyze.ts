/**
 * Capability data.analyze: analyse a spreadsheet (CSV or XLSX) inside the sandbox and
 * return schema-checked JSON (column profile, summary statistics, tables) plus optional
 * PNG charts. Raw rows never come back beyond a five-row sample.
 *
 * Two modes:
 *   - spec: columns, groupBy, metrics, sort, limit, chart. No caller code runs.
 *   - code: analyst Python, checked against an import allowlist before it runs, given
 *     `df`, `pd`, `np`, `plt` and `save_chart(fig, name)`; it sets `result` (JSON) and/or
 *     `tables` ({name: DataFrame}).
 *
 * Everything runs in the isolated runtime: no network, no secrets, a fresh environment
 * per call. This module only prepares the job and validates what comes back.
 */
import { createHash } from "node:crypto";
import { ANALYZE_PY } from "./analyze-py.ts";
import type { SandboxRuntime } from "./runtime.ts";
import type { SandboxBackendName } from "./types.ts";

export const DATA_ANALYZE_MANIFEST = {
  id: "data.analyze",
  version: "1.0.0",
  title: "Spreadsheet analysis (sandboxed Python)",
  description:
    "Profiles a CSV or XLSX file and computes grouped metrics and charts, or runs analyst Python limited to an import allowlist, in an isolated sandbox with no network. Returns statistics and tables, never the raw rows beyond a 5-row sample.",
  /** 0.25 QOR (1 QOR = 1,000,000 uqor). */
  priceUqor: "250000",
  /** Hosts the capability may reach: none. Kept under both names the gateway may use. */
  destinations: [] as string[],
  allowedDestinations: [] as string[],
  runtimeProfile: "isolated-no-network",
} as const;

export const MAX_SPREADSHEET_BYTES = 5 * 1024 * 1024;
export const MAX_ANALYST_CODE_BYTES = 20_000;
const MAX_RESULT_JSON_BYTES = 512 * 1024;
const MAX_CHART_BYTES = 512 * 1024;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Must match ALLOWED_IMPORTS in analyze-py.ts (a test checks they agree). */
export const ALLOWED_IMPORTS = [
  "math", "statistics", "datetime", "decimal", "fractions", "collections", "itertools",
  "functools", "operator", "re", "json", "string", "textwrap", "typing", "dataclasses",
  "calendar", "random", "bisect", "heapq", "numpy", "pandas", "matplotlib",
];

export type MetricOp = "sum" | "mean" | "median" | "min" | "max" | "count" | "std" | "nunique";
const METRIC_OPS: MetricOp[] = ["sum", "mean", "median", "min", "max", "count", "std", "nunique"];

export interface AnalysisSpec {
  columns?: string[];
  groupBy?: string[];
  metrics?: { column: string; op: MetricOp; as?: string }[];
  sort?: { by: string; descending?: boolean };
  limit?: number;
  chart?: { type?: "bar" | "line"; x?: string; y?: string; title?: string };
}

export interface DataAnalyzeInput {
  /** The spreadsheet: base64 bytes (CSV or XLSX), or CSV text. */
  file: { name: string; base64?: string; text?: string };
  sheet?: string;
  delimiter?: "," | ";" | "\t" | "|";
  /** Exactly one of spec or code; neither means "profile only". */
  spec?: AnalysisSpec;
  code?: string;
}

export type Cell = string | number | boolean | null;
export interface AnalysisTable {
  name: string;
  columns: string[];
  rows: Cell[][];
}
export interface ColumnProfile {
  name: string;
  dtype: string;
  nonNull: number;
  nulls: number;
  distinct: number | null;
}
export type SummaryStats = Record<"count" | "mean" | "std" | "min" | "p25" | "median" | "p75" | "max", number | null>;

export interface DataAnalyzeResult {
  capability: "data.analyze";
  version: string;
  mode: "spec" | "code";
  input: { name: string; format: "csv" | "xlsx"; bytes: number; sha256: string; sheet: string | null };
  rowCount: number;
  columnCount: number;
  truncatedRows: boolean;
  columns: ColumnProfile[];
  /** At most 5 rows: the only raw rows that leave the sandbox. */
  sample: { columns: string[]; rows: Cell[][] };
  summary: Record<string, SummaryStats>;
  tables: AnalysisTable[];
  charts: { name: string; mediaType: "image/png"; bytes: number; base64: string }[];
  /** Code mode: the analyst's `result`, JSON, at most 32 KB. */
  result: unknown;
  /** Output rows dropped because they repeated input rows. */
  withheldRawRows: number;
  notes: string[];
  sandbox: { backend: SandboxBackendName; isolation: string; durationMs: number };
}

/** The input or the analysis was refused; the message is safe to show to the agent. */
export class DataAnalyzeError extends Error {
  override name = "DataAnalyzeError";
}

// ---------- input checks (host side, before any sandbox is started) ----------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function bad(msg: string): never {
  throw new DataAnalyzeError(msg);
}
const str = (v: unknown, what: string, max = 200): string =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : bad(`${what} must be a string of 1 to ${max} characters`);
const strList = (v: unknown, what: string, maxItems: number): string[] =>
  Array.isArray(v) && v.length <= maxItems ? v.map((x, i) => str(x, `${what}[${i}]`)) : bad(`${what} must be a list of at most ${maxItems} names`);
const onlyKeys = (o: Record<string, unknown>, keys: string[], what: string) => {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length) bad(`${what}: unknown field(s) ${extra.join(", ")}`);
};

function checkSpec(v: unknown): AnalysisSpec {
  if (!isObj(v)) return bad("spec must be an object");
  onlyKeys(v, ["columns", "groupBy", "metrics", "sort", "limit", "chart"], "spec");
  const spec: AnalysisSpec = {};
  if (v.columns !== undefined) spec.columns = strList(v.columns, "spec.columns", 50);
  if (v.groupBy !== undefined) spec.groupBy = strList(v.groupBy, "spec.groupBy", 3);
  if (v.metrics !== undefined) {
    if (!Array.isArray(v.metrics) || v.metrics.length > 10) bad("spec.metrics must be a list of at most 10 metrics");
    spec.metrics = (v.metrics as unknown[]).map((m, i) => {
      if (!isObj(m)) return bad(`spec.metrics[${i}] must be an object`);
      onlyKeys(m, ["column", "op", "as"], `spec.metrics[${i}]`);
      if (!METRIC_OPS.includes(m.op as MetricOp)) bad(`spec.metrics[${i}].op must be one of ${METRIC_OPS.join(", ")}`);
      return { column: str(m.column, `spec.metrics[${i}].column`), op: m.op as MetricOp, ...(m.as !== undefined ? { as: str(m.as, `spec.metrics[${i}].as`, 80) } : {}) };
    });
  }
  if (v.sort !== undefined) {
    if (!isObj(v.sort)) bad("spec.sort must be an object");
    const s = v.sort as Record<string, unknown>;
    onlyKeys(s, ["by", "descending"], "spec.sort");
    if (s.descending !== undefined && typeof s.descending !== "boolean") bad("spec.sort.descending must be a boolean");
    spec.sort = { by: str(s.by, "spec.sort.by"), ...(s.descending !== undefined ? { descending: s.descending as boolean } : {}) };
  }
  if (v.limit !== undefined) {
    if (!Number.isInteger(v.limit) || (v.limit as number) < 1 || (v.limit as number) > 50) bad("spec.limit must be an integer from 1 to 50");
    spec.limit = v.limit as number;
  }
  if (v.chart !== undefined) {
    if (!isObj(v.chart)) bad("spec.chart must be an object");
    const c = v.chart as Record<string, unknown>;
    onlyKeys(c, ["type", "x", "y", "title"], "spec.chart");
    if (c.type !== undefined && c.type !== "bar" && c.type !== "line") bad('spec.chart.type must be "bar" or "line"');
    if (!spec.metrics?.length) bad("spec.chart needs spec.metrics");
    spec.chart = {
      ...(c.type !== undefined ? { type: c.type as "bar" | "line" } : {}),
      ...(c.x !== undefined ? { x: str(c.x, "spec.chart.x") } : {}),
      ...(c.y !== undefined ? { y: str(c.y, "spec.chart.y") } : {}),
      ...(c.title !== undefined ? { title: str(c.title, "spec.chart.title", 100) } : {}),
    };
  }
  return spec;
}

/** Quick host-side refusal of imports outside the allowlist (the sandbox checks again with Python's own parser). */
export function precheckAnalystCode(code: string): void {
  if (Buffer.byteLength(code, "utf8") > MAX_ANALYST_CODE_BYTES) bad(`code is larger than ${MAX_ANALYST_CODE_BYTES} bytes`);
  for (const line of code.split("\n")) {
    const from = /^\s*from\s+([\w.]+)\s+import\b/.exec(line);
    const imp = /^\s*import\s+(.+)$/.exec(line);
    const mods = from ? [from[1]!] : imp ? imp[1]!.split(",").map((m) => m.trim().split(/\s+/)[0]!) : [];
    for (const m of mods) {
      if (!ALLOWED_IMPORTS.includes(m.split(".")[0]!)) bad(`import of "${m}" is not allowed; allowed: ${ALLOWED_IMPORTS.join(", ")}`);
    }
  }
}

interface PreparedJob {
  mode: "spec" | "code";
  format: "csv" | "xlsx";
  bytes: Uint8Array;
  name: string;
  job: Record<string, unknown>;
}

export function prepareJob(input: unknown): PreparedJob {
  if (!isObj(input)) return bad("input must be an object");
  onlyKeys(input, ["file", "sheet", "delimiter", "spec", "code"], "input");
  if (!isObj(input.file)) return bad("input.file must be { name, base64 } or { name, text }");
  onlyKeys(input.file, ["name", "base64", "text"], "input.file");
  const name = str(input.file.name, "input.file.name", 100);
  let bytes: Uint8Array;
  if (typeof input.file.base64 === "string" && input.file.text === undefined) {
    if (input.file.base64.length > Math.ceil((MAX_SPREADSHEET_BYTES * 4) / 3) + 4) bad(`the spreadsheet is larger than ${MAX_SPREADSHEET_BYTES} bytes`);
    if (!/^[A-Za-z0-9+/=\s]*$/.test(input.file.base64)) bad("input.file.base64 is not base64");
    bytes = new Uint8Array(Buffer.from(input.file.base64, "base64"));
  } else if (typeof input.file.text === "string" && input.file.base64 === undefined) {
    bytes = new Uint8Array(Buffer.from(input.file.text, "utf8"));
  } else {
    return bad("input.file needs exactly one of base64 or text");
  }
  if (bytes.byteLength === 0) bad("the spreadsheet is empty");
  if (bytes.byteLength > MAX_SPREADSHEET_BYTES) bad(`the spreadsheet is larger than ${MAX_SPREADSHEET_BYTES} bytes`);

  // Decide by content, not by name: XLSX is a zip; CSV must be UTF-8 text.
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  let format: "csv" | "xlsx";
  if (isZip) format = "xlsx";
  else {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return bad("the file is neither an XLSX workbook nor UTF-8 CSV text");
    }
    if (bytes.includes(0)) bad("the file is neither an XLSX workbook nor UTF-8 CSV text");
    format = "csv";
  }

  const hasSpec = input.spec !== undefined;
  const hasCode = input.code !== undefined;
  if (hasSpec && hasCode) bad("give either spec or code, not both");
  const job: Record<string, unknown> = { format, file: format === "csv" ? "data.csv" : "data.xlsx" };
  if (input.sheet !== undefined) {
    if (format !== "xlsx") bad("sheet applies to XLSX files only");
    job.sheet = str(input.sheet, "input.sheet", 100);
  }
  if (input.delimiter !== undefined) {
    if (format !== "csv" || ![",", ";", "\t", "|"].includes(input.delimiter as string)) bad('delimiter must be one of , ; | or tab, for CSV only');
    job.delimiter = input.delimiter;
  }
  let mode: "spec" | "code" = "spec";
  if (hasCode) {
    if (typeof input.code !== "string" || !input.code.trim()) bad("code must be a non-empty string");
    precheckAnalystCode(input.code as string);
    mode = "code";
    job.code = input.code;
  } else {
    job.spec = hasSpec ? checkSpec(input.spec) : {};
  }
  job.mode = mode;
  return { mode, format, bytes, name, job };
}

// ---------- output validation (the sandbox's result.json is untrusted) ----------

const MAX_CELL = 200;
function cellOk(v: unknown): v is Cell {
  if (v === null || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  return typeof v === "string" && v.length <= MAX_CELL;
}
const int = (v: unknown, what: string): number => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : bad(`sandbox result: ${what} is not a count`));
const rows = (v: unknown, what: string, maxRows: number, width: number): Cell[][] => {
  if (!Array.isArray(v) || v.length > maxRows) bad(`sandbox result: ${what} has more than ${maxRows} rows`);
  return (v as unknown[]).map((r, i) => {
    if (!Array.isArray(r) || r.length > width || !r.every(cellOk)) bad(`sandbox result: ${what}[${i}] is not a row of plain values`);
    return r as Cell[];
  });
};
const names = (v: unknown, what: string, max: number): string[] => {
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === "string" && x.length <= MAX_CELL)) bad(`sandbox result: ${what} is malformed`);
  return v as string[];
};
const STAT_KEYS = ["count", "mean", "std", "min", "p25", "median", "p75", "max"] as const;

interface SandboxAnalysis {
  ok: true;
  mode: "spec" | "code";
  format: "csv" | "xlsx";
  sheet: string | null;
  rowCount: number;
  columnCount: number;
  truncatedRows: boolean;
  columns: ColumnProfile[];
  sample: { columns: string[]; rows: Cell[][] };
  summary: Record<string, SummaryStats>;
  tables: AnalysisTable[];
  charts: { name: string; file: string }[];
  result: unknown;
  withheldRawRows: number;
  notes: string[];
}

/** Strict check of result.json: known fields only, bounded sizes, plain values. */
export function validateSandboxAnalysis(raw: unknown): SandboxAnalysis {
  if (!isObj(raw)) return bad("sandbox result is not an object");
  if (raw.ok === false) return bad(typeof raw.error === "string" ? raw.error.slice(0, 500) : "analysis failed");
  onlyKeys(raw, ["ok", "mode", "format", "sheet", "rowCount", "columnCount", "truncatedRows", "columns", "sample", "summary", "tables", "charts", "result", "withheldRawRows", "notes"], "sandbox result");
  if (raw.ok !== true) bad("sandbox result: ok must be true");
  if (raw.mode !== "spec" && raw.mode !== "code") bad("sandbox result: bad mode");
  if (raw.format !== "csv" && raw.format !== "xlsx") bad("sandbox result: bad format");
  if (raw.sheet !== null && !(typeof raw.sheet === "string" && raw.sheet.length <= 100)) bad("sandbox result: bad sheet");
  if (typeof raw.truncatedRows !== "boolean") bad("sandbox result: bad truncatedRows");

  if (!Array.isArray(raw.columns) || raw.columns.length > 200) bad("sandbox result: columns malformed");
  const columns = (raw.columns as unknown[]).map((c, i): ColumnProfile => {
    if (!isObj(c)) return bad(`sandbox result: columns[${i}] malformed`);
    onlyKeys(c, ["name", "dtype", "nonNull", "nulls", "distinct"], `sandbox result columns[${i}]`);
    if (typeof c.name !== "string" || c.name.length > MAX_CELL || typeof c.dtype !== "string" || c.dtype.length > 40) bad(`sandbox result: columns[${i}] malformed`);
    return {
      name: c.name as string,
      dtype: c.dtype as string,
      nonNull: int(c.nonNull, `columns[${i}].nonNull`),
      nulls: int(c.nulls, `columns[${i}].nulls`),
      distinct: c.distinct === null ? null : int(c.distinct, `columns[${i}].distinct`),
    };
  });

  if (!isObj(raw.sample)) return bad("sandbox result: sample malformed");
  onlyKeys(raw.sample, ["columns", "rows"], "sandbox result sample");
  const sampleCols = names(raw.sample.columns, "sample.columns", 50);
  const sample = { columns: sampleCols, rows: rows(raw.sample.rows, "sample.rows", 5, sampleCols.length) };

  if (!isObj(raw.summary) || Object.keys(raw.summary).length > 50) return bad("sandbox result: summary malformed");
  const summary: Record<string, SummaryStats> = {};
  for (const [col, s] of Object.entries(raw.summary)) {
    if (col.length > MAX_CELL || !isObj(s)) bad("sandbox result: summary malformed");
    onlyKeys(s as Record<string, unknown>, [...STAT_KEYS], `sandbox result summary.${col}`);
    const stats = {} as SummaryStats;
    for (const k of STAT_KEYS) {
      const v = (s as Record<string, unknown>)[k];
      if (!(v === null || (typeof v === "number" && Number.isFinite(v)))) bad(`sandbox result: summary.${col}.${k} is not a number`);
      stats[k] = v as number | null;
    }
    summary[col] = stats;
  }

  if (!Array.isArray(raw.tables) || raw.tables.length > 10) return bad("sandbox result: more than 10 tables");
  const tables = (raw.tables as unknown[]).map((t, i): AnalysisTable => {
    if (!isObj(t)) return bad(`sandbox result: tables[${i}] malformed`);
    onlyKeys(t, ["name", "columns", "rows"], `sandbox result tables[${i}]`);
    if (typeof t.name !== "string" || t.name.length > 80) bad(`sandbox result: tables[${i}].name malformed`);
    const cols = names(t.columns, `tables[${i}].columns`, 50);
    return { name: t.name as string, columns: cols, rows: rows(t.rows, `tables[${i}].rows`, 50, cols.length) };
  });

  if (!Array.isArray(raw.charts) || raw.charts.length > 3) return bad("sandbox result: more than 3 charts");
  const charts = (raw.charts as unknown[]).map((c, i) => {
    if (!isObj(c)) return bad(`sandbox result: charts[${i}] malformed`);
    onlyKeys(c, ["name", "file"], `sandbox result charts[${i}]`);
    if (typeof c.name !== "string" || c.name.length > 80 || typeof c.file !== "string" || !/^chart-[1-3]\.png$/.test(c.file)) {
      bad(`sandbox result: charts[${i}] malformed`);
    }
    return { name: c.name as string, file: c.file as string };
  });

  if (raw.mode === "spec" && raw.result !== null) bad("sandbox result: spec mode has no result");
  if (JSON.stringify(raw.result ?? null).length > 32 * 1024) bad("sandbox result: result larger than 32 KB");
  const notes = names(raw.notes, "notes", 20);

  return {
    ok: true,
    mode: raw.mode as "spec" | "code",
    format: raw.format as "csv" | "xlsx",
    sheet: (raw.sheet as string | null) ?? null,
    rowCount: int(raw.rowCount, "rowCount"),
    columnCount: int(raw.columnCount, "columnCount"),
    truncatedRows: raw.truncatedRows as boolean,
    columns,
    sample,
    summary,
    tables,
    charts,
    result: raw.result ?? null,
    withheldRawRows: int(raw.withheldRawRows, "withheldRawRows"),
    notes,
  };
}

export interface DataAnalyzeOptions {
  timeoutMs?: number;
  memoryMb?: number;
}

export interface DataAnalyzeCapability {
  manifest: typeof DATA_ANALYZE_MANIFEST;
  invoke(input: unknown, opts?: { signal?: AbortSignal }): Promise<DataAnalyzeResult>;
}

/** The data.analyze capability, bound to an isolated runtime (see createSandboxRuntime). */
export function createDataAnalyzeCapability(runtime: SandboxRuntime, opts: DataAnalyzeOptions = {}): DataAnalyzeCapability {
  return {
    manifest: DATA_ANALYZE_MANIFEST,
    async invoke(input, invokeOpts = {}) {
      const p = prepareJob(input);
      const run = await runtime.run({
        language: "python",
        code: ANALYZE_PY,
        files: { "job.json": new TextEncoder().encode(JSON.stringify(p.job)), [p.job.file as string]: p.bytes },
        timeoutMs: opts.timeoutMs ?? 60_000,
        memoryMb: opts.memoryMb ?? 1024,
        cpus: 1,
        network: "none",
        signal: invokeOpts.signal,
      });

      const resultFile = run.outputs["result.json"];
      if (!resultFile) {
        if (run.timedOut) bad(`the analysis did not finish within ${Math.round((opts.timeoutMs ?? 60_000) / 1000)} s`);
        if (run.exitCode === 137) bad("the analysis was stopped: it ran out of memory");
        const last = run.stderr.trim().split("\n").slice(-1)[0] ?? "";
        bad(`the analysis failed (exit ${run.exitCode})${last ? `: ${last.slice(0, 300)}` : ""}`);
      }
      if (resultFile!.byteLength > MAX_RESULT_JSON_BYTES) bad("sandbox result is too large");
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(resultFile));
      } catch {
        return bad("sandbox result is not JSON");
      }
      const a = validateSandboxAnalysis(parsed);
      if (a.mode !== p.mode || a.format !== p.format) bad("sandbox result does not match the job");

      const charts = a.charts.map((c) => {
        const png = run.outputs[c.file];
        if (!png) return bad(`sandbox result names a missing chart ${c.file}`);
        if (png.byteLength > MAX_CHART_BYTES) bad(`chart ${c.file} is larger than ${MAX_CHART_BYTES} bytes`);
        if (!PNG_MAGIC.every((b, i) => png[i] === b)) bad(`chart ${c.file} is not a PNG`);
        return { name: c.name, mediaType: "image/png" as const, bytes: png.byteLength, base64: Buffer.from(png).toString("base64") };
      });

      return {
        capability: "data.analyze",
        version: DATA_ANALYZE_MANIFEST.version,
        mode: a.mode,
        input: { name: p.name, format: p.format, bytes: p.bytes.byteLength, sha256: createHash("sha256").update(p.bytes).digest("hex"), sheet: a.sheet },
        rowCount: a.rowCount,
        columnCount: a.columnCount,
        truncatedRows: a.truncatedRows,
        columns: a.columns,
        sample: a.sample,
        summary: a.summary,
        tables: a.tables,
        charts,
        result: a.result,
        withheldRawRows: a.withheldRawRows,
        notes: a.notes,
        sandbox: { backend: run.backend, isolation: run.isolation, durationMs: run.durationMs },
      };
    },
  };
}
