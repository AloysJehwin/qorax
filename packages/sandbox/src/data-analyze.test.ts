import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ANALYZE_PY } from "./analyze-py.ts";
import {
  ALLOWED_IMPORTS,
  createDataAnalyzeCapability,
  DATA_ANALYZE_MANIFEST,
  DataAnalyzeError,
  prepareJob,
  validateSandboxAnalysis,
} from "./data-analyze.ts";
import { DockerBackend, dockerAvailable } from "./docker.ts";
import { SandboxRuntime } from "./runtime.ts";
import type { BackendRunResult, SandboxBackend } from "./types.ts";

const CSV = [
  "region,product,revenue,units,customer_email",
  "EU,A,100,1,ann@example.com",
  "EU,B,250.5,3,bob@example.com",
  "US,A,300,2,cy@example.com",
  "US,B,50,1,dee@example.com",
  "APAC,A,75,1,eve@example.com",
  "APAC,C,20,4,fay@example.com",
  "EU,C,10,2,gus@example.com",
].join("\n");

test("manifest: id, version, price 0.25 QOR, no destinations, isolated profile", () => {
  assert.equal(DATA_ANALYZE_MANIFEST.id, "data.analyze");
  assert.equal(DATA_ANALYZE_MANIFEST.version, "1.0.0");
  assert.equal(DATA_ANALYZE_MANIFEST.priceUqor, "250000");
  assert.deepEqual(DATA_ANALYZE_MANIFEST.allowedDestinations, []);
  assert.deepEqual(DATA_ANALYZE_MANIFEST.destinations, []);
  assert.equal(DATA_ANALYZE_MANIFEST.runtimeProfile, "isolated-no-network");
});

test("the host's import allowlist matches the sandbox's", () => {
  const m = /ALLOWED_IMPORTS = \{([^}]*)\}/.exec(ANALYZE_PY);
  const py = [...m![1]!.matchAll(/"([\w.]+)"/g)].map((x) => x[1]).sort();
  assert.deepEqual(py, [...ALLOWED_IMPORTS].sort());
});

test("input checks: format by content, one of spec or code, bounded sizes", () => {
  const csv = prepareJob({ file: { name: "s.csv", text: CSV } });
  assert.equal(csv.format, "csv");
  assert.equal(csv.mode, "spec");
  assert.deepEqual(csv.job, { format: "csv", file: "data.csv", spec: {}, mode: "spec" });
  // A zip signature means XLSX whatever the name says.
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]).toString("base64");
  assert.equal(prepareJob({ file: { name: "x.csv", base64: zip } }).format, "xlsx");

  const refused = (input: unknown, re: RegExp) => assert.throws(() => prepareJob(input), (e: unknown) => e instanceof DataAnalyzeError && re.test((e as Error).message));
  refused({ file: { name: "a.bin", base64: Buffer.from([0xff, 0xfe, 0x00, 0x01]).toString("base64") } }, /neither an XLSX workbook nor UTF-8/);
  refused({ file: { name: "a.csv", text: "" } }, /empty/);
  refused({ file: { name: "a.csv", text: "a\n1", base64: "YQ==" } }, /exactly one/);
  refused({ file: { name: "a.csv", text: "a\n1" }, spec: {}, code: "result = 1" }, /either spec or code/);
  refused({ file: { name: "a.csv", text: "a\n1" }, url: "https://evil.example" }, /unknown field/);
  refused({ file: { name: "a.csv", text: "a\n1" }, spec: { metrics: [{ column: "a", op: "exec" }] } }, /op must be one of/);
  refused({ file: { name: "a.csv", text: "a\n1" }, spec: { groupBy: ["a", "b", "c", "d"] } }, /at most 3/);
  refused({ file: { name: "a.csv", text: "a\n1" }, spec: { chart: { type: "bar" } } }, /needs spec.metrics/);
  refused({ file: { name: "a.csv", text: "a\n1" }, sheet: "S1" }, /XLSX files only/);
  refused({ file: { name: "a.csv", text: "x".repeat(5 * 1024 * 1024 + 1) } }, /larger than/);
  // Imports outside the allowlist are refused before any sandbox starts.
  refused({ file: { name: "a.csv", text: "a\n1" }, code: "import os\nresult = os.environ" }, /import of "os" is not allowed/);
  refused({ file: { name: "a.csv", text: "a\n1" }, code: "from subprocess import run" }, /"subprocess" is not allowed/);
  refused({ file: { name: "a.csv", text: "a\n1" }, code: "import pandas, socket" }, /"socket" is not allowed/);
});

const goodAnalysis = () => ({
  ok: true,
  mode: "spec",
  format: "csv",
  sheet: null,
  rowCount: 2,
  columnCount: 1,
  truncatedRows: false,
  columns: [{ name: "a", dtype: "int64", nonNull: 2, nulls: 0, distinct: 2 }],
  sample: { columns: ["a"], rows: [[1], [2]] },
  summary: { a: { count: 2, mean: 1.5, std: 0.7, min: 1, p25: 1.25, median: 1.5, p75: 1.75, max: 2 } },
  tables: [],
  charts: [],
  result: null,
  withheldRawRows: 0,
  notes: [],
});

test("the sandbox's result.json is validated strictly", () => {
  assert.equal(validateSandboxAnalysis(goodAnalysis()).rowCount, 2);
  const refused = (patch: (a: ReturnType<typeof goodAnalysis>) => unknown, re: RegExp) =>
    assert.throws(() => validateSandboxAnalysis(patch(goodAnalysis())), (e: unknown) => e instanceof DataAnalyzeError && re.test((e as Error).message));
  refused((a) => ({ ...a, exfil: "x" }), /unknown field/);
  refused((a) => ({ ...a, sample: { columns: ["a"], rows: Array.from({ length: 6 }, () => [1]) } }), /more than 5 rows/);
  refused((a) => ({ ...a, tables: [{ name: "t", columns: ["a"], rows: Array.from({ length: 51 }, () => [1]) }] }), /more than 50 rows/);
  refused((a) => ({ ...a, tables: [{ name: "t", columns: ["a"], rows: [[{ nested: true }]] }] }), /plain values/);
  refused((a) => ({ ...a, tables: [{ name: "t", columns: ["a"], rows: [["x".repeat(201)]] }] }), /plain values/);
  refused((a) => ({ ...a, charts: [{ name: "c", file: "../../etc/passwd" }] }), /charts\[0\] malformed/);
  refused((a) => ({ ...a, summary: { a: { ...a.summary.a, mean: "NaN" } } }), /not a number/);
  refused((a) => ({ ...a, result: { leak: "y" } }), /spec mode has no result/);
  refused((a) => ({ ...a, rowCount: -1 }), /not a count/);
  refused(() => ({ ok: false, error: "column 'x' not found" }), /column 'x' not found/);
});

/** A backend that returns whatever the test says the sandbox wrote. */
function cannedRuntime(outputs: Record<string, Uint8Array>, extra: Partial<BackendRunResult> = {}) {
  const backend: SandboxBackend = {
    name: "docker",
    describe: () => "canned",
    run: async () => ({ stdout: "", stderr: "", exitCode: 0, outputs, durationMs: 1, timedOut: false, stdoutTruncated: false, stderrTruncated: false, ...extra }),
  };
  return new SandboxRuntime(backend);
}
const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

test("charts must be real PNGs named in the result; failures come back as clear errors", async () => {
  const withChart = { ...goodAnalysis(), charts: [{ name: "c", file: "chart-1.png" }] };
  const notPng = cannedRuntime({ "result.json": json(withChart), "chart-1.png": new TextEncoder().encode("<svg onload=alert(1)>") });
  await assert.rejects(createDataAnalyzeCapability(notPng).invoke({ file: { name: "a.csv", text: "a\n1\n2" } }), /not a PNG/);
  const missing = cannedRuntime({ "result.json": json(withChart) });
  await assert.rejects(createDataAnalyzeCapability(missing).invoke({ file: { name: "a.csv", text: "a\n1\n2" } }), /missing chart/);

  const timedOut = cannedRuntime({}, { timedOut: true, exitCode: 137 });
  await assert.rejects(createDataAnalyzeCapability(timedOut).invoke({ file: { name: "a.csv", text: "a\n1" } }), /did not finish/);
  const oom = cannedRuntime({}, { exitCode: 137 });
  await assert.rejects(createDataAnalyzeCapability(oom).invoke({ file: { name: "a.csv", text: "a\n1" } }), /ran out of memory/);
  const mismatch = cannedRuntime({ "result.json": json({ ...goodAnalysis(), mode: "code" }) });
  await assert.rejects(createDataAnalyzeCapability(mismatch).invoke({ file: { name: "a.csv", text: "a\n1" } }), /does not match the job/);
});

const docker = await dockerAvailable();
const skip = docker.ok ? false : `Docker unavailable: ${docker.reason}`;

describe("data.analyze in the Docker sandbox", { skip }, () => {
  const rt = new SandboxRuntime(new DockerBackend(), { maxConcurrentRuns: 3 });
  const cap = createDataAnalyzeCapability(rt, { timeoutMs: 60_000, memoryMb: 512 });

  test("spec mode on CSV: profile, grouped metrics, bar chart, 5-row sample", async () => {
    const r = await cap.invoke({
      file: { name: "sales.csv", text: CSV },
      spec: { groupBy: ["region"], metrics: [{ column: "revenue", op: "sum" }, { column: "units", op: "mean", as: "avg_units" }], chart: { type: "bar", title: "Revenue by region" } },
    });
    assert.equal(r.rowCount, 7);
    assert.equal(r.columnCount, 5);
    assert.equal(r.sample.rows.length, 5);
    assert.equal(r.summary.revenue!.max, 300);
    const t = r.tables[0]!;
    assert.deepEqual(t.columns, ["region", "sum_revenue", "avg_units"]);
    assert.deepEqual(t.rows[0], ["EU", 360.5, 2]);
    assert.equal(r.charts.length, 1);
    assert.equal(r.charts[0]!.mediaType, "image/png");
    assert.ok(Buffer.from(r.charts[0]!.base64, "base64").subarray(1, 4).toString() === "PNG");
    assert.equal(r.sandbox.backend, "docker");
    assert.match(r.input.sha256, /^[0-9a-f]{64}$/);
  });

  test("XLSX: picks the named sheet", async () => {
    // Make a real workbook inside the sandbox itself (no extra host dependency).
    const make = await rt.run({
      language: "python",
      network: "none",
      code: `
import openpyxl
wb = openpyxl.Workbook()
ws = wb.active; ws.title = "Notes"; ws.append(["ignore me"])
s = wb.create_sheet("Sales")
s.append(["month", "revenue"])
for m, v in [("Jan", 10), ("Feb", 30), ("Mar", 20)]:
    s.append([m, v])
wb.save("/out/book.xlsx")
`,
    });
    const book = make.outputs["book.xlsx"]!;
    const r = await cap.invoke({ file: { name: "book.xlsx", base64: Buffer.from(book).toString("base64") }, sheet: "Sales", spec: { metrics: [{ column: "revenue", op: "sum" }] } });
    assert.equal(r.input.format, "xlsx");
    assert.equal(r.input.sheet, "Sales");
    assert.equal(r.rowCount, 3);
    assert.deepEqual(r.tables[0]!.rows, [[60]]);
    await assert.rejects(cap.invoke({ file: { name: "book.xlsx", base64: Buffer.from(book).toString("base64") }, sheet: "Nope" }), /sheet 'Nope' not found/);
  });

  test("code mode: allowlisted analyst code, its result and tables come back", async () => {
    const r = await cap.invoke({
      file: { name: "sales.csv", text: CSV },
      code: `
import numpy as np
by = df.groupby("product")["revenue"].sum().sort_values(ascending=False)
result = {"top_product": by.index[0], "share": round(float(by.iloc[0] / by.sum()), 3), "p90_revenue": float(np.percentile(df["revenue"], 90))}
tables = {"revenue by product": by}
fig, ax = plt.subplots()
ax.pie(by.values, labels=by.index)
save_chart(fig, "share")
`,
    });
    assert.equal(r.mode, "code");
    assert.deepEqual((r.result as { top_product: string }).top_product, "A");
    assert.equal(r.tables[0]!.name, "revenue by product");
    assert.equal(r.charts.length, 1);
  });

  test("code mode: escapes are refused inside the sandbox too", async () => {
    const attempts: [string, RegExp][] = [
      ["result = __import__('os').environ", /name '__import__' is not allowed/],
      ["result = open('/etc/passwd').read()", /name 'open' is not allowed/],
      ["result = df.__class__.__mro__", /attribute '__(class|mro)__' is not allowed/],
      // Not caught by the host's line-based precheck; Python's own parser in the sandbox catches it.
      ["x = 1; import os", /import of 'os' is not allowed/],
      ["import pandas as pd; import socket", /import of 'socket' is not allowed/],
      ["df.to_csv('/out/raw.csv')", /attribute 'to_csv' is not allowed/],
      ["result = pd.read_csv('/in/data.csv')", /attribute 'read_csv' is not allowed/],
      ["import importlib", /import of "importlib" is not allowed/],
      ["x = eval('1')", /name 'eval' is not allowed/],
    ];
    for (const [code, re] of attempts) {
      await assert.rejects(cap.invoke({ file: { name: "s.csv", text: CSV }, code }), re, code);
    }
  });

  test("raw rows never come back beyond the 5-row sample", async () => {
    const r = await cap.invoke({
      file: { name: "sales.csv", text: CSV },
      code: `
tables = {"everything": df, "emails": df[["customer_email", "region"]]}
result = {"rows": df.to_dict("records"), "lists": df.values.tolist(), "count": len(df)}
`,
    });
    const all = JSON.stringify(r.tables) + JSON.stringify(r.result);
    for (const email of ["ann@", "bob@", "cy@", "dee@", "eve@", "fay@", "gus@"]) assert.ok(!all.includes(email), `${email} leaked`);
    assert.ok(r.withheldRawRows >= 14 + 14);
    assert.equal((r.result as { count: number }).count, 7);
    assert.equal(r.sample.rows.length, 5);
  });

  test("bad columns and malformed files fail cleanly", async () => {
    await assert.rejects(cap.invoke({ file: { name: "s.csv", text: CSV }, spec: { groupBy: ["nope"] } }), /column 'nope' not found/);
    await assert.rejects(cap.invoke({ file: { name: "s.xlsx", base64: Buffer.from("PK\u0003\u0004garbage").toString("base64") } }), /could not read the spreadsheet/);
  });
});
