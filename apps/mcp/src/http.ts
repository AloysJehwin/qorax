/**
 * HTTP routes for Qore Connect, mounted by the hosted function and the local control API:
 *
 *   POST /mcp                  MCP over Streamable HTTP, stateless (a fresh server per request);
 *                              Authorization: Bearer <code> when the backend has one.
 *   GET  /proposals/inspect    the console reads a proposal's permission card (?proposal=<token>)
 *   POST /proposals/approve    the console's Approve button: the owner's ML-DSA-87 signature
 *   GET  /proposals/approval-request   the text the owner's own wallet signs (QoreX signArbitrary)
 *   POST /proposals/approve-signed     that wallet signature; verified against the owner's key on chain
 *
 * /proposals/approve is a normal console write: the host app's own guards apply (the hosted
 * access code, JSON only). It is deliberately not an MCP tool.
 */
import { timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono, type Context } from "hono";
import { ConnectError, type Connect } from "./connect.ts";
import { createQoraxMcpServer } from "./server.ts";
import { registerWorkflowPrompts } from "./workflow-prompts.ts";

export interface ConnectRouteOptions {
  /** Bearer codes /mcp accepts; empty or undefined means no bearer is required (local only). */
  bearerCodes?: () => Promise<string[]> | string[];
  /** Accepted Host header names for /mcp (DNS-rebinding guard for the local API). */
  allowedHosts?: string[];
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const rpcError = (c: Context, status: 401 | 403 | 405, message: string, headers: Record<string, string> = {}) =>
  c.json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }, status, headers);

export function connectRoutes(getConnect: () => Promise<Connect>, o: ConnectRouteOptions = {}) {
  const app = new Hono();

  app.all("/mcp", async (c) => {
    if (o.allowedHosts) {
      const host = (c.req.header("host") ?? "").replace(/:\d+$/, "");
      if (!o.allowedHosts.includes(host)) return rpcError(c, 403, "host not allowed");
    }
    const codes = ((await o.bearerCodes?.()) ?? []).filter(Boolean);
    if (codes.length) {
      const given = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim() ?? "";
      if (!codes.some((code) => same(given, code))) return rpcError(c, 401, "a valid bearer token is required", { "www-authenticate": 'Bearer realm="qorax"' });
    }
    if (c.req.method !== "POST") return rpcError(c, 405, "this MCP endpoint is stateless: POST only", { allow: "POST" });
    const server = createQoraxMcpServer(await getConnect());
    await registerWorkflowPrompts(server);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });

  app.get("/proposals/inspect", async (c) => {
    try {
      const connect = await getConnect();
      const r = await connect.inspectProposal(c.req.query("proposal"));
      return c.json({
        ok: true,
        /** With a store, request_authorization hands the reference to the assistant; without, the owner pastes it. */
        stateful: connect.hasStore,
        taskId: r.proposal.taskId,
        proposalHash: r.hash,
        approveBy: r.proposal.approveBy,
        expired: r.expired,
        alreadyUsed: r.alreadyUsed,
        ...(r.problem ? { problem: r.problem } : {}),
        card: r.card,
        goal: r.proposal.goal,
        competitors: r.proposal.inputs.competitors ?? [],
      });
    } catch (e) {
      return c.json({ ok: false, reason: e instanceof Error ? e.message : String(e) }, e instanceof ConnectError ? 400 : 500);
    }
  });

  // Browser approval with the owner's own wallet (QoreX signArbitrary): the text to sign, then the signature.
  app.get("/proposals/approval-request", async (c) => {
    try {
      return c.json({ ok: true, ...(await (await getConnect()).approvalRequest(c.req.query("proposal"))) });
    } catch (e) {
      return c.json({ ok: false, reason: e instanceof Error ? e.message : String(e) }, e instanceof ConnectError ? 400 : 500);
    }
  });

  app.post("/proposals/approve-signed", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { proposal?: unknown; authorization?: unknown; signature?: unknown };
    try {
      const r = await (await getConnect()).approveSigned(body.proposal, body.authorization, body.signature);
      return c.json({ ok: true, authorizationReference: r.reference, taskId: r.taskId, proposalHash: r.proposalHash, expiresAt: r.expiresAt, scheme: r.scheme });
    } catch (e) {
      return c.json({ ok: false, reason: e instanceof Error ? e.message : String(e) }, e instanceof ConnectError ? 400 : 500);
    }
  });

  app.post("/proposals/approve", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { proposal?: unknown };
    try {
      const r = await (await getConnect()).approve(body.proposal);
      return c.json({ ok: true, authorizationReference: r.reference, taskId: r.taskId, proposalHash: r.proposalHash, expiresAt: r.expiresAt });
    } catch (e) {
      return c.json({ ok: false, reason: e instanceof Error ? e.message : String(e) }, e instanceof ConnectError ? 400 : 500);
    }
  });

  return app;
}
