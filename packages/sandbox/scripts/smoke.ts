/** Ad-hoc check: one data.analyze call through whatever backend is available. */
import { createDataAnalyzeCapability, createSandboxRuntime } from "../src/index.ts";

const csv = ["region,product,revenue,units", "EU,A,100,1", "EU,B,250.5,3", "US,A,300,2", "US,B,50,1", "APAC,A,75,1", "APAC,C,20,4"].join("\n");
const runtime = await createSandboxRuntime();
const cap = createDataAnalyzeCapability(runtime);
const r = await cap.invoke({
  file: { name: "sales.csv", text: csv },
  spec: { groupBy: ["region"], metrics: [{ column: "revenue", op: "sum" }, { column: "units", op: "mean" }], chart: { type: "bar" } },
});
console.log(JSON.stringify({ ...r, charts: r.charts.map((c) => ({ ...c, base64: `${c.base64.slice(0, 16)}...` })) }, null, 2));
