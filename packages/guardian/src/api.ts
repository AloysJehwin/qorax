/**
 * The Guardian API, shared by the local control API (mounted at /api/guardian) and the hosted
 * function (basePath /api, mounted at /guardian). Reads answer in the console's shapes
 * (apps/web/src/data/sources.ts); POST /sessions streams a session as NDJSON GuardianEvents.
 *
 *   GET  /pools                       PoolRef[]
 *   GET  /mandates                    Mandate[]        (the owner's vaults, from the chain)
 *   GET  /positions                   Position[]       (vault balances at the oracle price)
 *   GET  /ticks?pair=ETH%2FUSD&limit=200   OracleTick[] (newest last)
 *   GET  /decisions?limit=100         Decision[]       (newest first)
 *   GET  /agents                      GuardianAgent[]
 *   GET  /sessions                    SessionSummary[] (newest first)
 *   GET  /proposals/:token            a mandate proposal from MCP propose_mandate, for the console to review
 *   POST /sessions {vault?, minutes, tickSeconds}   NDJSON stream of GuardianEvent
 *   POST /sessions/stop               stop the running session (local)
 */
import { Hono } from "hono";
import { stream } from "hono/streaming";
import type { Address } from "viem";
import { GuardianHistory } from "./history.ts";
import { openMandateProposal } from "./proposal.ts";
import { runSession, type GuardianPorts, type SessionOptions } from "./runner.ts";
import type { GuardianEvent, Hex, SessionRequest } from "./types.ts";
import type { GuardianViews } from "./views.ts";

export interface GuardianApiDeps {
  mode: "local" | "hosted";
  views: GuardianViews;
  history: GuardianHistory;
  agentEvm?: Hex;
  /** Session ports for a vault (live.ts): the session runs in this process (hosted). */
  ports?(vault?: Address): Promise<GuardianPorts>;
  /**
   * Or run the session in its own process (local: the guardian CLI, which holds the agent's
   * key; the control API never does) and relay its events.
   */
  spawn?(req: SessionRequest & { sessionId: string }, emit: (e: GuardianEvent) => void, signal: AbortSignal): Promise<void>;
  /** Longest session one request may run, minutes (hosted: about 4, maxDuration is 300 s). */
  maxMinutes: number;
  /** Options every session gets (probe, risk cadence, trade limits). */
  sessionDefaults?: Partial<SessionOptions>;
  /** Mandate proposals (MCP): the HMAC key. */
  proposalKey?: Uint8Array;
  /** Called once a session's stream is done (hosted: post the L2 batch before the function ends). */
  afterSession?: () => Promise<void>;
}

export function validateSession(b: Partial<SessionRequest>, maxMinutes: number): string | undefined {
  if (b.vault !== undefined && (typeof b.vault !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(b.vault))) return "vault must be a 0x address";
  if (typeof b.minutes !== "number" || !(b.minutes > 0) || b.minutes > maxMinutes) return `minutes must be above 0 and at most ${maxMinutes}`;
  if (typeof b.tickSeconds !== "number" || b.tickSeconds < 3 || b.tickSeconds > 120) return "tickSeconds must be 3 to 120";
  return undefined;
}

const limitOf = (v: string | undefined, d: number, max: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : d;
};

export function guardianRoutes(getDeps: () => Promise<GuardianApiDeps>) {
  const app = new Hono();
  let running: { id: string; ctrl: AbortController } | undefined;

  app.get("/pools", async (c) => c.json((await getDeps()).views.pools()));
  app.get("/mandates", async (c) => c.json(await (await getDeps()).views.mandates()));
  app.get("/positions", async (c) => c.json(await (await getDeps()).views.positions()));

  app.get("/ticks", async (c) => {
    const d = await getDeps();
    const pair = c.req.query("pair") ?? "ETH/USD";
    const limit = limitOf(c.req.query("limit"), 200, 2000);
    const local = d.history.ticks(limit, pair);
    if (d.mode === "local" || local.length >= limit) return c.json(local);
    // Hosted: this instance's ticks, then the reports pushed to QoreOracle (verified on chain).
    const chain = await d.views.chainTicks(limit).catch(() => []);
    const seen = new Set(local.map((t) => t.round).filter(Boolean));
    const merged = [...chain.filter((t) => !t.round || !seen.has(t.round)), ...local].sort((a, b) => a.at - b.at);
    return c.json(merged.slice(-limit));
  });

  app.get("/decisions", async (c) => {
    const d = await getDeps();
    const limit = limitOf(c.req.query("limit"), 100, 1000);
    const local = d.history.decisions(1000);
    // Trades the vault recorded on chain that this history does not hold (hosted, or older runs).
    const chain = await d.views.chainDecisions().catch(() => []);
    const have = new Set(local.flatMap((x) => (x.txHash ? [x.txHash.toLowerCase()] : [])));
    const merged = [...local, ...chain.filter((x) => !x.txHash || !have.has(x.txHash.toLowerCase()))].sort((a, b) => b.at - a.at);
    return c.json(merged.slice(0, limit));
  });

  app.get("/agents", async (c) => {
    const d = await getDeps();
    return c.json(d.history.agents(d.agentEvm));
  });

  app.get("/sessions", async (c) => c.json((await getDeps()).history.sessions()));

  app.get("/proposals/:token", async (c) => {
    const d = await getDeps();
    if (!d.proposalKey) return c.json({ ok: false, reason: "mandate proposals are not enabled here" }, 404);
    const r = openMandateProposal(d.proposalKey, c.req.param("token"));
    return r.ok ? c.json({ ok: true, proposal: r.proposal, note: "Review it, then sign setMandate with your own wallet. Nothing was set on chain." }) : c.json({ ok: false, reason: r.reason }, 400);
  });

  app.post("/sessions", async (c) => {
    const d = await getDeps();
    const body = (await c.req.json().catch(() => ({}))) as Partial<SessionRequest>;
    const problem = validateSession(body, d.maxMinutes);
    if (problem) return c.json({ ok: false, reason: problem }, 400);
    if (running) return c.json({ ok: false, reason: `a session is already running (${running.id}); stop it first` }, 409);
    if (!d.spawn && !d.ports) return c.json({ ok: false, reason: "sessions are not enabled here" }, 501);
    const ports = d.spawn ? undefined : await d.ports!(body.vault as Address | undefined);
    const vault = body.vault ?? (await d.views.vaults())[0];
    const ctrl = new AbortController();
    const sessionId = `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    running = { id: sessionId, ctrl };
    c.header("content-type", "application/x-ndjson; charset=utf-8");
    c.header("cache-control", "no-store");
    return stream(c, async (s) => {
      s.onAbort(() => ctrl.abort());
      const writes: Promise<unknown>[] = [];
      const emit = (e: GuardianEvent) => {
        d.history.record(e);
        writes.push(s.writeln(JSON.stringify(e)).catch(() => undefined));
      };
      try {
        if (d.spawn) await d.spawn({ ...(body as SessionRequest), sessionId }, emit, ctrl.signal);
        else await runSession(
          ports!,
          {
            ...d.sessionDefaults,
            sessionId,
            minutes: body.minutes!,
            tickSeconds: body.tickSeconds!,
            dataSpentWei: vault ? d.history.dataSpentWei(vault, await d.views.mandateSince(vault)) : 0n,
          },
          emit,
          ctrl.signal,
        );
      } finally {
        running = undefined;
        d.history.flushNow();
        try {
          await d.afterSession?.();
        } catch {
          // the runner already flushed; this is a second chance
        }
        await Promise.all(writes);
      }
    });
  });

  app.post("/sessions/stop", async (c) => {
    const d = await getDeps();
    if (d.mode === "hosted") return c.json({ ok: false, reason: "a hosted session ends with its request: close the stream to stop it" }, 409);
    if (!running) return c.json({ ok: false, reason: "no session is running" }, 404);
    running.ctrl.abort();
    return c.json({ ok: true, sessionId: running.id, note: "stopping: the watcher stops buying, then the L2 batch is posted and the report sealed" });
  });

  return app;
}
