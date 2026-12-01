/**
 * The Studio's HTTP API, mounted at /api/factory by the local control API and by the hosted
 * function. Writes are POST with JSON; the host app's own guards apply (127.0.0.1 and
 * JSON-only locally, the access code online).
 */
import { Hono, type Context } from "hono";
import { FactoryError, type FactoryService, type ProposalRef } from "./service.ts";
import type { TaskRecordLike } from "./workflow.ts";

export interface FactoryRouteOptions {
  getService: () => Promise<FactoryService>;
  mode: "local" | "hosted";
  /** A completed task by id (the local control API's task store). */
  taskById?: (id: string) => TaskRecordLike | undefined;
  /** Try a published tool through the gateway (local only). */
  trial?: (ref: string, input: unknown) => Promise<unknown>;
}

type Body = Record<string, unknown>;
const ref = (b: Body): ProposalRef => ({
  ...(typeof b.id === "string" ? { id: b.id } : {}),
  ...(typeof b.token === "string" ? { token: b.token } : {}),
});

function fail(c: Context, e: unknown) {
  if (e instanceof FactoryError) return c.json({ ok: false, reason: e.message }, e.status);
  const err = e as Error & { checks?: unknown };
  return c.json({ ok: false, reason: err?.message ?? String(e), ...(err?.checks ? { checks: err.checks } : {}) }, 500);
}

const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export function factoryRoutes(o: FactoryRouteOptions) {
  const app = new Hono();
  const body = async (c: Context): Promise<Body> => ((await c.req.json().catch(() => ({}))) as Body) ?? {};
  const run = (fn: (c: Context) => Promise<Response>) => async (c: Context) => {
    try {
      return await fn(c);
    } catch (e) {
      return fail(c, e);
    }
  };

  app.get("/status", run(async (c) => c.json({ ok: true, mode: o.mode, trial: Boolean(o.trial), ...(await (await o.getService()).info()) })));

  app.get("/proposals", run(async (c) => {
    const s = await o.getService();
    return c.json({ ok: true, stateless: s.stateless, proposals: await s.list() });
  }));

  app.get("/proposals/:id", run(async (c) => {
    const s = await o.getService();
    const r = await s.get({ id: c.req.param("id") });
    return c.json({ ok: true, record: r });
  }));

  app.post("/search", run(async (c) => {
    const b = await body(c);
    return c.json({ ok: true, ...(await (await o.getService()).search(String(b.need ?? ""))) });
  }));

  app.post("/propose", run(async (c) => {
    const b = await body(c);
    const v = await (await o.getService()).proposeTool(String(b.need ?? ""), { force: b.force === true });
    return c.json({ ok: true, ...v });
  }));

  app.post("/revise", run(async (c) => {
    const b = await body(c);
    if (typeof b.code !== "string") throw new FactoryError("send the edited code");
    return c.json({ ok: true, ...(await (await o.getService()).revise(ref(b), { code: b.code })) });
  }));

  app.post("/skill", run(async (c) => {
    const b = await body(c);
    let task: TaskRecordLike | undefined;
    if (typeof b.taskId === "string" && o.taskById) task = o.taskById(b.taskId);
    else if (b.task && typeof b.task === "object") task = b.task as TaskRecordLike;
    if (!task) throw new FactoryError(o.taskById ? "no such task" : "send the completed task record", 404);
    const v = await (await o.getService()).proposeSkill(task, {
      ...(typeof b.capabilityId === "string" && b.capabilityId ? { capabilityId: b.capabilityId } : {}),
      ...(typeof b.title === "string" && b.title ? { title: b.title } : {}),
    });
    return c.json({ ok: true, ...v });
  }));

  app.post("/approve", run(async (c) => {
    const b = await body(c);
    return c.json({ ok: true, ...(await (await o.getService()).approve(ref(b), typeof b.note === "string" ? b.note : undefined)) });
  }));

  app.post("/reject", run(async (c) => {
    const b = await body(c);
    return c.json({ ok: true, ...(await (await o.getService()).reject(ref(b), typeof b.note === "string" ? b.note : undefined)) });
  }));

  app.post("/publish", run(async (c) => {
    const b = await body(c);
    const steps: string[] = [];
    const v = await (await o.getService()).publish(ref(b), (s) => steps.push(s));
    return c.json({ ok: true, steps, ...v });
  }));

  app.get("/published", run(async (c) => c.json({ ok: true, capabilities: await (await o.getService()).published() })));

  app.post("/revoke", run(async (c) => {
    const b = await body(c);
    if (typeof b.capabilityId !== "string" || typeof b.version !== "string" || !VERSION.test(b.version)) throw new FactoryError("give capabilityId and version");
    return c.json({ ok: true, ...(await (await o.getService()).revoke(b.capabilityId, b.version, String(b.reason ?? ""))) });
  }));

  app.post("/rollback", run(async (c) => {
    const b = await body(c);
    if (typeof b.capabilityId !== "string" || typeof b.version !== "string" || !VERSION.test(b.version)) throw new FactoryError("give capabilityId and version");
    return c.json({ ok: true, ...(await (await o.getService()).rollback(b.capabilityId, b.version)) });
  }));

  app.post("/try", run(async (c) => {
    if (!o.trial) throw new FactoryError("trying a capability needs the local gateway (run Qorax locally)", 404);
    const b = await body(c);
    if (typeof b.capability !== "string") throw new FactoryError("give the capability (gen.<name> or gen.<name>@<version>)");
    return c.json({ ok: true, result: await o.trial(b.capability, b.input ?? {}) });
  }));

  return app;
}
