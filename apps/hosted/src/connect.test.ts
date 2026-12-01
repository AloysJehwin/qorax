import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createHostedApp } from "./app.ts";
import { consoleBase } from "./connect.ts";
import type { HostedContext } from "./context.ts";

// Auth runs before the context is used for anything else, so an access code is enough.
const app = () => createHostedApp(async () => ({ accessCode: "judges-only" }) as HostedContext, { allowedOrigins: ["https://qorax-navy.vercel.app"] });
const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const mcp = (headers: Record<string, string> = {}) =>
  app().request("/api/mcp", { method: "POST", body: rpc, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } });
const approve = (headers: Record<string, string> = {}) =>
  app().request("/api/proposals/approve", { method: "POST", body: JSON.stringify({ proposal: "qxp1.x.y" }), headers: { "content-type": "application/json", ...headers } });

describe("hosted Qore Connect guards", () => {
  afterEach(() => {
    delete process.env.MCP_ACCESS_CODE;
  });

  it("/api/mcp needs the bearer token, answered as JSON-RPC", async () => {
    const res = await mcp();
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /Bearer/);
    assert.equal(((await res.json()) as { jsonrpc: string }).jsonrpc, "2.0");
    assert.equal((await mcp({ authorization: "Bearer guess" })).status, 401);
    // The console's header does not open the MCP endpoint by itself.
    assert.equal((await mcp({ "x-qorax-access": "judges-only" })).status, 401);
  });

  it("approval stays a console write: it needs the access code", async () => {
    assert.equal((await approve()).status, 401);
    assert.equal((await approve({ authorization: "Bearer judges-only" })).status, 401);
  });

  it("with MCP_ACCESS_CODE set, AI clients cannot hold the code that approves", async () => {
    process.env.MCP_ACCESS_CODE = "mcp-only";
    assert.equal((await mcp({ authorization: "Bearer judges-only" })).status, 401);
    assert.equal((await approve({ "x-qorax-access": "mcp-only" })).status, 401);
  });

  it("approval links point at the deployed console", () => {
    assert.equal(consoleBase({}), "https://qorax-navy.vercel.app");
    assert.equal(consoleBase({ VERCEL_PROJECT_PRODUCTION_URL: "qorax.example" }), "https://qorax.example");
    assert.equal(consoleBase({ CONSOLE_URL: "http://localhost:5173/" }), "http://localhost:5173");
  });
});
