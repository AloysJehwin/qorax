import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createControl, type ControlOps } from "./app.ts";
import { TaskStore } from "./store.ts";

const ORIGIN = "http://localhost:5173";
const goodTask = {
  goal: "Research my competitors Acme and Globex and make a deck",
  capabilities: ["research.competitors", "docs.outline"],
  budgetQor: "3",
  perCallQor: "1",
  hours: 1,
  maxCalls: 10,
};

function setup(overrides: Partial<ControlOps> = {}) {
  const outDir = mkdtempSync(join(tmpdir(), "qorax-out-"));
  const deckDir = join(outDir, "0xabc");
  mkdirSync(deckDir);
  writeFileSync(join(deckDir, "report.md"), "# report");
  const calls: string[] = [];
  let n = 0;
  const ops: ControlOps = {
    outDir,
    newTaskId: () => `0x${String(++n).padStart(64, "0")}`,
    status: async () => ({ ok: true }),
    capabilityIds: async () => ["research.competitors", "docs.outline", "model.claude"],
    fund: async () => (calls.push("fund"), { windowUrl: "w", fundUrl: "f" }),
    grant: async () => void calls.push("grant"),
    runAgent: async (_t, on) => {
      calls.push("run");
      on({ type: "event", kind: "tool", message: "research.competitors served" });
      on({ type: "settled", capability: "research.competitors", amountWei: "500000000000000000", txHash: "0x1", url: "u1", gasUsed: "257821" });
      on({ type: "refused", capability: "docs.outline", amountWei: "250000000000000000", reason: "ReceiptAlreadySettled" });
      on({ type: "done", mode: "scripted", deckTitle: "Pricing", slides: 2, dir: deckDir });
    },
    close: async () => (calls.push("close"), { closeUrl: "c" }),
    setLimits: async () => ({ url: "l" }),
    revokeLimits: async () => ({ url: "r" }),
    register: async () => ({ message: "ok" }),
    ...overrides,
  };
  const app = createControl(ops, new TaskStore(), { allowedOrigins: [ORIGIN] });
  const post = (path: string, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
    app.request(path, { method: "POST", body: JSON.stringify(body), headers: { origin: ORIGIN, ...headers } });
  const get = (path: string) => app.request(path, { headers: { origin: ORIGIN } });
  const settle = () => new Promise((r) => setTimeout(r, 20));
  return { app, post, get, settle, calls };
}

describe("control API", () => {
  it("funds, grants, runs the agent and records settlements and deliverables", async () => {
    const { post, get, settle, calls } = setup();
    const res = await post("/api/tasks", goodTask);
    assert.equal(res.status, 202);
    const { id } = (await res.json()) as { id: string };
    await settle();
    const t = (await (await get(`/api/tasks/${id}`)).json()) as {
      status: string;
      settlements: { txHash?: string; reason?: string }[];
      deliverables: { slides: number };
      steps: { kind: string }[];
    };
    assert.deepEqual(calls, ["fund", "grant", "run"]);
    assert.equal(t.status, "done");
    assert.equal(t.settlements[0]!.txHash, "0x1");
    assert.equal(t.settlements[1]!.reason, "ReceiptAlreadySettled");
    assert.equal(t.deliverables.slides, 2);
    assert.ok(t.steps.some((s) => s.kind === "grant"));
  });

  it("rejects bad input with a readable reason", async () => {
    const { post } = setup();
    for (const bad of [
      { ...goodTask, goal: "short" },
      { ...goodTask, capabilities: [] },
      { ...goodTask, capabilities: ["web.anything"] },
      { ...goodTask, budgetQor: "100" },
      { ...goodTask, perCallQor: "5" },
      { ...goodTask, hours: 48 },
      { ...goodTask, maxCalls: 0 },
    ]) {
      const res = await post("/api/tasks", bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.ok(((await res.json()) as { reason: string }).reason.length > 5);
    }
  });

  it("runs one task at a time", async () => {
    let release!: () => void;
    const { post } = setup({ runAgent: () => new Promise<void>((r) => (release = r)) });
    assert.equal((await post("/api/tasks", goodTask)).status, 202);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal((await post("/api/tasks", goodTask)).status, 409);
    release();
  });

  it("marks a failed run and refuses to refund a task that was never funded", async () => {
    const { post, get, settle } = setup({ fund: async () => Promise.reject(new Error("the chain refused your window")) });
    const { id } = (await (await post("/api/tasks", goodTask)).json()) as { id: string };
    await settle();
    const t = (await (await get(`/api/tasks/${id}`)).json()) as { status: string; error: string };
    assert.equal(t.status, "failed");
    assert.match(t.error, /refused your window/);
    assert.equal((await post(`/api/tasks/${id}/close`, {})).status, 409);
  });

  it("closes a finished task once", async () => {
    const { post, settle, calls } = setup();
    const { id } = (await (await post("/api/tasks", goodTask)).json()) as { id: string };
    await settle();
    assert.equal((await post(`/api/tasks/${id}/close`, {})).status, 200);
    assert.equal((await post(`/api/tasks/${id}/close`, {})).status, 409);
    assert.equal(calls.filter((c) => c === "close").length, 1);
  });

  it("serves only the two deliverables, from inside the output directory", async () => {
    const { post, get, settle } = setup();
    const { id } = (await (await post("/api/tasks", goodTask)).json()) as { id: string };
    await settle();
    const ok = await get(`/api/tasks/${id}/files/report.md`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "# report");
    assert.equal((await get(`/api/tasks/${id}/files/..%2F..%2Fetc%2Fpasswd`)).status, 404);
    assert.equal((await get(`/api/tasks/${id}/files/presentation.pptx`)).status, 404, "not written in this test");
  });

  it("accepts writes only as JSON and answers only allowed origins", async () => {
    const { app, post } = setup();
    assert.equal((await post("/api/tasks", goodTask, { "content-type": "text/plain" })).status, 415);
    const foreign = await app.request("/api/status", { headers: { origin: "https://evil.example" } });
    assert.equal(foreign.headers.get("access-control-allow-origin"), null);
    const mine = await app.request("/api/status", { headers: { origin: ORIGIN } });
    assert.equal(mine.headers.get("access-control-allow-origin"), ORIGIN);
  });
});
