import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createControl, validateTask, type ControlOps } from "./app.ts";
import { TaskStore, type TaskRecord } from "./store.ts";

const ORIGIN = "http://localhost:5173";
const CSV = "plan,revenue_usd\nStarter,100\nTeam,200\n";
const task = {
  goal: "Research my competitors Acme and Globex, analyse my sales and make a deck",
  capabilities: ["research.competitors", "docs.outline", "data.analyze"],
  budgetQor: "3",
  perCallQor: "1",
  hours: 1,
  maxCalls: 10,
  spreadsheet: { name: "sales.csv", base64: Buffer.from(CSV).toString("base64") },
};
const known = ["research.competitors", "docs.outline", "data.analyze", "model.claude"];

function setup() {
  const seen: { sheet?: { name: string; bytes: Uint8Array }; task?: TaskRecord } = {};
  const ops: ControlOps = {
    outDir: "/nonexistent",
    newTaskId: () => `0x${"7".repeat(64)}`,
    status: async () => ({}),
    capabilityIds: async () => known,
    fund: async () => ({ windowUrl: "w", fundUrl: "f", policyGrant: `0x${"ab".repeat(32)}`, grantUrl: "https://explorer.test/tx/grant" }),
    grant: async () => {},
    runAgent: async (t, on, sheet) => {
      seen.task = t;
      seen.sheet = sheet;
      on({ type: "team", team: { mode: "scripted", agents: [{ role: "lead" }, { role: "analysis" }], blocked: [{ role: "lead", refusedBy: "PolicyManager" }] } });
      on({ type: "settled", role: "analysis", capability: "data.analyze", amountWei: "250000000000000000", txHash: "0x1", url: "u", gasUsed: "1" });
    },
    close: async () => ({ closeUrl: "c" }),
    setLimits: async () => ({ url: "l" }),
    revokeLimits: async () => ({ url: "r" }),
    register: async () => ({ message: "ok" }),
  };
  const store = new TaskStore();
  const app = createControl(ops, store, { allowedOrigins: [ORIGIN] });
  const post = (path: string, body: unknown) => app.request(path, { method: "POST", body: JSON.stringify(body), headers: { origin: ORIGIN, "content-type": "application/json" } });
  return { app, post, store, seen };
}

describe("control API: team runs and the spreadsheet", () => {
  it("hands the spreadsheet only to the agent run, keeps metadata only, and records the team and its grant", async () => {
    const { post, store, seen } = setup();
    const res = await post("/api/tasks", task);
    assert.equal(res.status, 202, await res.clone().text());
    await new Promise((r) => setTimeout(r, 20));
    const t = store.list()[0]!;
    assert.equal(Buffer.from(seen.sheet!.bytes).toString(), CSV);
    assert.deepEqual(Object.keys(t.spreadsheet!).sort(), ["bytes", "name", "sha256"]);
    assert.ok(!JSON.stringify(t).includes("Starter"), "the task record never holds the contents");
    assert.equal(t.policyGrant, `0x${"ab".repeat(32)}`);
    assert.ok(t.steps.some((s) => s.kind === "policy-grant" && s.url === "https://explorer.test/tx/grant"));
    assert.equal((t.team?.agents as unknown[]).length, 2);
    assert.equal(t.settlements[0]!.role, "analysis");
    assert.ok(t.steps.some((s) => /analysis agent's data\.analyze paid/.test(s.message)));
  });

  it("refuses bad uploads before any money moves", () => {
    const v = (s: unknown, caps = task.capabilities) => validateTask({ ...task, capabilities: caps, spreadsheet: s as never }, known);
    assert.equal(v(task.spreadsheet), undefined);
    assert.match(v({ name: "sales.exe", base64: task.spreadsheet.base64 }) ?? "", /\.csv or \.xlsx/);
    assert.match(v({ name: "sales.csv", base64: "not base64!" }) ?? "", /malformed/);
    assert.match(v({ name: "sales.csv", base64: Buffer.alloc(1_200_000).toString("base64") }) ?? "", /larger than/);
    assert.match(v({ name: "sales.xlsx", base64: task.spreadsheet.base64 }) ?? "", /not a valid workbook/);
    assert.match(v(task.spreadsheet, ["research.competitors"]) ?? "", /Tick the spreadsheet analysis service/);
  });
});
