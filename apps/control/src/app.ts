import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Settlement, TaskRecord, TaskStore } from "./store.ts";

/** What the console sends to start a task. */
export interface NewTaskInput {
  goal: string;
  capabilities: string[];
  budgetQor: string;
  perCallQor: string;
  hours: number;
  maxCalls: number;
  competitors?: string[];
}

export interface LimitsInput {
  perTxQor: string;
  dailyQor: string;
  hours: number;
}

/** One line of `pnpm agent run --json`. */
export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

/** The chain and process work behind the API; the tests replace it with fakes. */
export interface ControlOps {
  status(): Promise<unknown>;
  capabilityIds(): Promise<string[]>;
  newTaskId(): string;
  /** Owner window + deposit. */
  fund(task: TaskRecord): Promise<{ windowUrl: string; fundUrl: string }>;
  grant(task: TaskRecord): Promise<void>;
  /** Run the agent process; resolves when it exits cleanly, throws otherwise. */
  runAgent(task: TaskRecord, onEvent: (e: AgentEvent) => void): Promise<void>;
  close(task: TaskRecord): Promise<{ closeUrl: string }>;
  setLimits(input: LimitsInput): Promise<{ url: string }>;
  revokeLimits(): Promise<{ url: string }>;
  register(who: "owner" | "agent" | "gateway"): Promise<{ message: string; url?: string }>;
  /** Deliverables may only be served from inside this directory. */
  outDir: string;
}

const AMOUNT = /^\d+(\.\d{1,6})?$/;
const FILES: Record<string, string> = {
  "presentation.pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "report.md": "text/markdown; charset=utf-8",
};
const qorNum = (s: string) => Number(s);

export function validateTask(b: Partial<NewTaskInput>, known: string[]): string | undefined {
  if (typeof b.goal !== "string" || b.goal.trim().length < 10 || b.goal.length > 2000) return "Describe the goal in 10 to 2000 characters.";
  if (!Array.isArray(b.capabilities) || b.capabilities.length === 0) return "Pick at least one service.";
  const unknown = b.capabilities.filter((c) => !known.includes(c));
  if (unknown.length) return `Unknown services: ${unknown.join(", ")}`;
  if (typeof b.budgetQor !== "string" || !AMOUNT.test(b.budgetQor) || qorNum(b.budgetQor) <= 0 || qorNum(b.budgetQor) > 25) return "Budget must be between 0 and 25 QOR.";
  if (typeof b.perCallQor !== "string" || !AMOUNT.test(b.perCallQor) || qorNum(b.perCallQor) <= 0 || qorNum(b.perCallQor) > qorNum(b.budgetQor)) {
    return "The per-call cap must be above 0 and no more than the budget.";
  }
  if (typeof b.hours !== "number" || b.hours < 0.25 || b.hours > 24) return "Expiry must be between 15 minutes and 24 hours.";
  if (typeof b.maxCalls !== "number" || !Number.isInteger(b.maxCalls) || b.maxCalls < 1 || b.maxCalls > 50) return "Max calls must be 1 to 50.";
  if (b.competitors !== undefined && (!Array.isArray(b.competitors) || b.competitors.length > 5)) return "List at most 5 competitors.";
  return undefined;
}

export function validateLimits(b: Partial<LimitsInput>): string | undefined {
  if (typeof b.perTxQor !== "string" || !AMOUNT.test(b.perTxQor) || qorNum(b.perTxQor) <= 0) return "Per-payment limit must be above 0.";
  if (typeof b.dailyQor !== "string" || !AMOUNT.test(b.dailyQor) || qorNum(b.dailyQor) < qorNum(b.perTxQor)) return "Daily limit must be at least the per-payment limit.";
  if (typeof b.hours !== "number" || b.hours < 1 || b.hours > 720) return "Link duration must be 1 hour to 30 days.";
  return undefined;
}

export function createControl(ops: ControlOps, store: TaskStore, opts: { allowedOrigins: string[] }) {
  const app = new Hono();
  app.use("/api/*", cors({ origin: opts.allowedOrigins, allowMethods: ["GET", "POST"], allowHeaders: ["content-type"] }));
  // JSON-only writes: a cross-site form post cannot reach the owner's wallet.
  app.use("/api/*", async (c, next) => {
    if (c.req.method === "POST" && !(c.req.header("content-type") ?? "").includes("application/json")) {
      return c.json({ ok: false, reason: "send JSON" }, 415);
    }
    await next();
  });

  const onAgentEvent = (id: string, e: AgentEvent) => {
    const t = store.get(id);
    if (!t) return;
    const s = (k: string) => (typeof e[k] === "string" ? (e[k] as string) : undefined);
    switch (e.type) {
      case "window":
        store.step(id, "agent-window", "Agent opened its own scoped window (TaskEscrow only)", s("url"));
        break;
      case "event":
        // The planner's own "done" duplicates the deliverables step recorded below.
        if (s("kind") !== "done") store.step(id, s("kind") ?? "event", s("message") ?? "");
        break;
      case "settling":
        store.step(id, "settling", `Settling ${String(e.count)} receipts on chain (pqcVerify)`);
        break;
      case "settled":
      case "refused": {
        const settlement: Settlement = {
          capability: s("capability") ?? "?",
          amountWei: s("amountWei") ?? "0",
          ...(e.type === "settled" ? { txHash: s("txHash"), url: s("url"), gasUsed: s("gasUsed") } : { reason: s("reason") }),
        };
        store.update(id, { settlements: [...t.settlements, settlement] });
        store.step(
          id,
          e.type,
          e.type === "settled" ? `${settlement.capability} paid from escrow, receipt verified on chain` : `${settlement.capability} refused: ${settlement.reason}`,
          settlement.url,
        );
        break;
      }
      case "done":
        store.update(id, {
          deliverables: { dir: s("dir") ?? "", mode: s("mode") ?? "", deckTitle: s("deckTitle") ?? "", slides: Number(e.slides ?? 0) },
        });
        store.step(id, "done", `Deck "${s("deckTitle")}" ready`);
        break;
    }
  };

  async function pipeline(id: string): Promise<void> {
    const task = () => store.get(id)!;
    try {
      store.step(id, "funding", "Opening your escrow-only window and depositing the budget");
      const f = await ops.fund(task());
      store.step(id, "owner-window", "Your window opened: TaskEscrow only, capped at the budget plus fees", f.windowUrl);
      store.update(id, { fundUrl: f.fundUrl, status: "granting" });
      store.step(id, "funded", `${task().budgetQor} QOR deposited in TaskEscrow`, f.fundUrl);

      await ops.grant(task());
      store.step(id, "grant", `Signed ML-DSA-87 grant sent to the gateway: ${task().capabilities.join(", ")}, max ${task().maxCalls} calls`);

      store.update(id, { status: "running" });
      store.step(id, "running", "Agent started (separate process, its own keys only)");
      await ops.runAgent(task(), (e) => onAgentEvent(id, e));
      store.update(id, { status: "done" });
    } catch (e) {
      store.update(id, { status: "failed", error: e instanceof Error ? e.message : String(e) });
      store.step(id, "failed", e instanceof Error ? e.message : String(e));
    }
  }

  app.get("/api/status", async (c) => c.json(await ops.status()));

  app.get("/api/tasks", (c) => c.json({ tasks: store.list() }));

  app.get("/api/tasks/:id", (c) => {
    const t = store.get(c.req.param("id"));
    return t ? c.json(t) : c.json({ ok: false, reason: "no such task" }, 404);
  });

  app.post("/api/tasks", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<NewTaskInput>;
    const problem = validateTask(body, await ops.capabilityIds());
    if (problem) return c.json({ ok: false, reason: problem }, 400);
    if (store.active()) return c.json({ ok: false, reason: "Another task is still running. Wait for it to finish." }, 409);
    const b = body as NewTaskInput;
    const id = ops.newTaskId();
    store.put({
      id,
      goal: b.goal.trim(),
      capabilities: b.capabilities,
      budgetQor: b.budgetQor,
      perCallQor: b.perCallQor,
      hours: b.hours,
      maxCalls: b.maxCalls,
      ...(b.competitors?.length ? { competitors: b.competitors.map(String) } : {}),
      createdAt: new Date().toISOString(),
      expiresAt: Math.floor(Date.now() / 1000) + Math.round(b.hours * 3600),
      status: "funding",
      steps: [],
      settlements: [],
    });
    void pipeline(id);
    return c.json({ ok: true, id }, 202);
  });

  app.post("/api/tasks/:id/close", async (c) => {
    const t = store.get(c.req.param("id"));
    if (!t) return c.json({ ok: false, reason: "no such task" }, 404);
    if (t.status === "closed") return c.json({ ok: false, reason: "already closed" }, 409);
    if (t.status === "funding" || t.status === "granting" || t.status === "running") return c.json({ ok: false, reason: "wait for the run to finish" }, 409);
    if (!t.fundUrl) return c.json({ ok: false, reason: "this task was never funded" }, 409);
    try {
      const r = await ops.close(t);
      store.update(t.id, { status: "closed", closeUrl: r.closeUrl });
      store.step(t.id, "closed", "Task closed: unused budget refunded to you", r.closeUrl);
      return c.json({ ok: true, url: r.closeUrl });
    } catch (e) {
      return c.json({ ok: false, reason: e instanceof Error ? e.message : String(e) }, 502);
    }
  });

  app.get("/api/tasks/:id/files/:name", (c) => {
    const t = store.get(c.req.param("id"));
    const name = c.req.param("name");
    const type = FILES[name];
    if (!t?.deliverables?.dir || !type) return c.json({ ok: false, reason: "no such file" }, 404);
    const path = resolve(t.deliverables.dir, name);
    const rel = relative(resolve(ops.outDir), path);
    if (rel.startsWith("..") || isAbsolute(rel) || !existsSync(path)) return c.json({ ok: false, reason: "no such file" }, 404);
    return c.body(readFileSync(path), 200, {
      "content-type": type,
      "content-disposition": `attachment; filename="qorax-${t.id.slice(2, 10)}-${name}"`,
    });
  });

  app.post("/api/agent/limits", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<LimitsInput>;
    const problem = validateLimits(body);
    if (problem) return c.json({ ok: false, reason: problem }, 400);
    try {
      return c.json({ ok: true, ...(await ops.setLimits(body as LimitsInput)) });
    } catch (e) {
      return c.json({ ok: false, reason: e instanceof Error ? e.message : String(e) }, 502);
    }
  });

  app.post("/api/agent/revoke", async (c) => {
    try {
      return c.json({ ok: true, ...(await ops.revokeLimits()) });
    } catch (e) {
      return c.json({ ok: false, reason: e instanceof Error ? e.message : String(e) }, 502);
    }
  });

  app.post("/api/setup/register", async (c) => {
    const { who } = (await c.req.json().catch(() => ({}))) as { who?: string };
    if (who !== "owner" && who !== "agent" && who !== "gateway") return c.json({ ok: false, reason: "who must be owner, agent or gateway" }, 400);
    try {
      return c.json({ ok: true, ...(await ops.register(who)) });
    } catch (e) {
      return c.json({ ok: false, reason: e instanceof Error ? e.message : String(e) }, 502);
    }
  });

  return app;
}
