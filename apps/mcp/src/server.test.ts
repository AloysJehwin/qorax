import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { MemoryStore } from "@qorax/store";
import { connectRoutes } from "./http.ts";
import { createProxyServer } from "./proxy.ts";
import { createQoraxMcpServer } from "./server.ts";
import { proposeInput, receiptIdFor, testConnect } from "./testkit.ts";

const TOOLS = [
  "cancel_task",
  "get_task_result",
  "get_task_status",
  "guardian_decisions",
  "guardian_status",
  "inspect_capability",
  "propose_mandate",
  "propose_task",
  "request_authorization",
  "run_task",
  "search_capabilities",
  "verify_deliverable",
  "verify_receipt",
];

async function inMemoryClient(connect = testConnect().connect) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createQoraxMcpServer(connect).connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  return client;
}

const data = (r: unknown) => (r as CallToolResult).structuredContent as Record<string, any>;
const text = (r: unknown) => ((r as CallToolResult).content[0] as { text: string }).text;
const call = (c: Client, name: string, args: Record<string, unknown>) => c.callTool({ name, arguments: args });

describe("MCP tools (in-memory transport)", () => {
  it("lists the thirteen tools, the permission-card template and the prompt", async () => {
    const c = await inMemoryClient();
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name).sort(), TOOLS);
    const tools = (await c.listTools()).tools;
    assert.equal(tools.find((t) => t.name === "cancel_task")?.annotations?.destructiveHint, true);
    assert.equal(tools.find((t) => t.name === "search_capabilities")?.annotations?.readOnlyHint, true);
    assert.deepEqual((await c.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate), ["qorax://permission-card/{proposal}"]);
    assert.deepEqual((await c.listPrompts()).prompts.map((p) => p.name), ["research_to_deck"]);
  });

  it("search and inspect return bounded metadata", async () => {
    const c = await inMemoryClient();
    const s = data(await call(c, "search_capabilities", { query: "competitor pricing", constraints: { max_price_qor: "1" } }));
    assert.equal(s.source, "gateway");
    assert.equal(s.capabilities[0].capability_id, "research.competitors");
    const i = data(await call(c, "inspect_capability", { capability_id: "research.competitors", version: "1.0.0" }));
    assert.equal(i.pricing.amount, "0.5");
    assert.equal(i.registered_on_chain, false);
    const bad = (await call(c, "inspect_capability", { capability_id: "nope" })) as CallToolResult;
    assert.equal(bad.isError, true);
    assert.match(text(bad), /no capability/);
  });

  it("full flow: propose, approve (console), authorize, run with progress, status, result, receipt, cancel", async () => {
    const t = testConnect({ store: new MemoryStore() });
    const c = await inMemoryClient(t.connect);

    const proposed = await call(c, "propose_task", {
      goal: proposeInput.goal,
      inputs: { competitors: ["Notion", "Asana"] },
      budget: { total_qor: "3", per_call_qor: "1" },
    });
    const p = data(proposed);
    assert.match(p.task_id, /^0x[0-9a-f]{64}$/);
    assert.ok(p.approval_url.includes("#approve=qxp1."));
    assert.equal(p.permission_card.budget.totalQor, "3");
    const embedded = (proposed as CallToolResult).content[1] as { type: string; resource: { uri: string; text: string } };
    assert.equal(embedded.type, "resource");
    assert.match(embedded.resource.text, /Not allowed:/);

    // The permission card resource reads back from its URI.
    const res = await c.readResource({ uri: p.permission_card_uri });
    assert.match((res.contents[0] as { text: string }).text, /Pay approved tools within a total cap of 3 QOR/);

    // Before approval: run_task refuses, request_authorization is pending.
    const noRef = (await call(c, "run_task", { task_id: p.task_id })) as CallToolResult;
    assert.equal(noRef.isError, true);
    assert.match(text(noRef), /authorization_reference is required/);
    assert.equal(data(await call(c, "request_authorization", { task_id: p.task_id })).status, "pending");

    // The owner approves in the console (not a tool).
    const token = decodeURIComponent(p.permission_card_uri.slice("qorax://permission-card/".length));
    await t.connect.approve(token);
    const auth = data(await call(c, "request_authorization", { task_id: p.task_id }));
    assert.equal(auth.status, "approved");

    const progress: string[] = [];
    const ran = data(
      await c.callTool({ name: "run_task", arguments: { task_id: p.task_id, authorization_reference: auth.authorization_reference } }, undefined, {
        onprogress: (e) => progress.push(e.message ?? ""),
      }),
    );
    assert.equal(ran.status, "done");
    assert.ok(progress.length >= 3, `progress notifications: ${progress.length}`);
    assert.match(progress[0] ?? "", /authorized/);

    const st = data(await call(c, "get_task_status", { task_id: p.task_id }));
    assert.equal(st.status, "done");
    assert.equal(st.chain.charges.length, 2);
    const result = data(await call(c, "get_task_result", { task_id: p.task_id }));
    assert.equal(result.deck.title, "Pricing");
    assert.match(result.report_markdown, /Notion/);
    const receipt = data(await call(c, "verify_receipt", { receipt_id: receiptIdFor(p.task_id, 2) }));
    assert.equal(receipt.settled, true);
    const deliverable = data(await call(c, "verify_deliverable", { token_id: "1" }));
    assert.equal(deliverable.ok, false);
    const cancelled = data(await call(c, "cancel_task", { task_id: p.task_id }));
    assert.equal(cancelled.refund_qor, "2.25");

    // Replay after the run.
    const again = (await call(c, "run_task", { task_id: p.task_id, authorization_reference: auth.authorization_reference })) as CallToolResult;
    assert.equal(again.isError, true);
    assert.match(text(again), /already used/);
  });

  it("validates tool input with JSON schema", async () => {
    const c = await inMemoryClient();
    const r = (await call(c, "get_task_status", { task_id: "not-a-task" })) as CallToolResult;
    assert.equal(r.isError, true);
  });

  it("the prompt builds the research-to-deck request", async () => {
    const c = await inMemoryClient();
    const pr = await c.getPrompt({ name: "research_to_deck", arguments: { competitors: "Notion, Asana", budget_qor: "4" } });
    const msg = (pr.messages[0]?.content as { text: string }).text;
    assert.match(msg, /Notion, Asana/);
    assert.match(msg, /no more than 4 testnet QOR/);
    assert.match(msg, /I approve in the Qorax console/);
  });
});

/** The connect routes in a Hono app, reachable through a fetch function (no sockets). */
function httpApp(o: { codes?: string[]; hosts?: string[] } = {}) {
  const t = testConnect({ store: new MemoryStore() });
  const app = new Hono().route("/api", connectRoutes(async () => t.connect, { bearerCodes: () => o.codes ?? [], allowedHosts: o.hosts }));
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => app.request(input instanceof Request ? input : String(input), init)) as typeof fetch;
  return { ...t, app, fetchImpl };
}

describe("Streamable HTTP (stateless)", () => {
  it("serves MCP behind a bearer token", async () => {
    const { fetchImpl } = httpApp({ codes: ["s3cret"] });
    const url = new URL("http://127.0.0.1/api/mcp");

    const anonymous = new Client({ name: "anon", version: "1" });
    await assert.rejects(anonymous.connect(new StreamableHTTPClientTransport(url, { fetch: fetchImpl })));

    const client = new Client({ name: "ok", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(url, { fetch: fetchImpl, requestInit: { headers: { authorization: "Bearer s3cret" } } }));
    assert.equal((await client.listTools()).tools.length, 13);
    const p = data(await call(client, "propose_task", { goal: proposeInput.goal, budget: { total_qor: "2" } }));
    assert.match(p.task_id, /^0x/);
  });

  it("refuses wrong tokens, GET and foreign hosts", async () => {
    const { app } = httpApp({ codes: ["s3cret"], hosts: ["127.0.0.1"] });
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", host: "127.0.0.1" };
    assert.equal((await app.request("http://127.0.0.1/api/mcp", { method: "POST", body, headers: { ...headers, authorization: "Bearer guess" } })).status, 401);
    assert.equal((await app.request("http://127.0.0.1/api/mcp", { method: "GET", headers: { ...headers, authorization: "Bearer s3cret" } })).status, 405);
    const rebinding = await app.request("http://evil.example/api/mcp", { method: "POST", body, headers: { ...headers, host: "evil.example", authorization: "Bearer s3cret" } });
    assert.equal(rebinding.status, 403);
  });

  it("console routes: inspect shows the card, approve signs it", async () => {
    const { app, connect } = httpApp();
    const p = await connect.propose(proposeInput);
    const view = (await (await app.request(`/api/proposals/inspect?proposal=${encodeURIComponent(p.token)}`)).json()) as Record<string, any>;
    assert.equal(view.ok, true);
    assert.equal(view.taskId, p.proposal.taskId);
    assert.equal(view.stateful, true);
    assert.equal(view.card.budget.totalQor, "3");
    const bad = await app.request(`/api/proposals/inspect?proposal=qxp1.forged.sig`);
    assert.equal(bad.status, 400);
    const ok = (await (
      await app.request("/api/proposals/approve", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ proposal: p.token }) })
    ).json()) as Record<string, any>;
    assert.equal(ok.ok, true);
    assert.match(ok.authorizationReference, /^qxa1\./);
  });
});

describe("stdio proxy", () => {
  it("forwards tools and progress to the backend's MCP endpoint", async () => {
    const { fetchImpl, connect } = httpApp({ codes: ["s3cret"] });
    const proxy = createProxyServer({ url: "http://127.0.0.1/api/mcp", token: "s3cret", fetch: fetchImpl });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await proxy.connect(a);
    const client = new Client({ name: "claude-desktop-ish", version: "1" });
    await client.connect(b);

    assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), TOOLS);
    const p = data(await call(client, "propose_task", { goal: proposeInput.goal, budget: { total_qor: "3" } }));
    const token = decodeURIComponent(p.permission_card_uri.slice("qorax://permission-card/".length));
    const { reference } = await connect.approve(token);
    const progress: number[] = [];
    const ran = data(
      await client.callTool({ name: "run_task", arguments: { task_id: p.task_id, authorization_reference: reference } }, undefined, {
        onprogress: (e) => progress.push(e.progress),
      }),
    );
    assert.equal(ran.status, "done");
    assert.ok(progress.length >= 3);
    assert.deepEqual(progress, [...progress].sort((x, y) => x - y));
    assert.match((await client.getPrompt({ name: "research_to_deck", arguments: { competitors: "Notion" } })).messages.length.toString(), /1/);
  });

  it("reports an unreachable backend as a tool error", async () => {
    const proxy = createProxyServer({ url: "http://127.0.0.1:9/api/mcp", fetch: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await proxy.connect(a);
    const client = new Client({ name: "x", version: "1" });
    await client.connect(b);
    const r = (await call(client, "get_task_status", { task_id: `0x${"00".repeat(32)}` })) as CallToolResult;
    assert.equal(r.isError, true);
    assert.match(text(r), /unreachable/);
  });
});
