import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHostedApp } from "./app.ts";
import type { HostedContext } from "./context.ts";

// The guards run before any chain call, so a context with only an access code is enough.
const app = createHostedApp(async () => ({ accessCode: "judges-only" }) as HostedContext, { allowedOrigins: ["https://qorax-navy.vercel.app"] });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });

const task = {
  goal: "Research the pricing of my competitors Notion and Asana",
  capabilities: ["research.competitors"],
  budgetQor: "2",
  perCallQor: "1",
  hours: 1,
  maxCalls: 5,
};

describe("hosted API guards", () => {
  it("refuses every write without the right access code", async () => {
    assert.equal((await post("/api/tasks", task)).status, 401);
    assert.equal((await post("/api/tasks", task, { "x-qorax-access": "guess" })).status, 401);
    assert.equal((await post("/api/agent/revoke", {})).status, 401);
    assert.equal((await post("/api/setup/register", { who: "owner" })).status, 401);
  });

  it("accepts only JSON writes", async () => {
    const res = await app.request("/api/tasks", { method: "POST", body: "x", headers: { "content-type": "text/plain", "x-qorax-access": "judges-only" } });
    assert.equal(res.status, 415);
  });

  it("validates a task before touching the chain", async () => {
    const res = await post("/api/tasks", { ...task, budgetQor: "100" }, { "x-qorax-access": "judges-only" });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { reason: string }).reason, /Budget/);
  });

  it("lets wallet reads and prepared transactions through, but not the server-signed demo wallet", async () => {
    assert.notEqual((await post("/api/wallet/prepare", { action: "faucet", token: "qUSD" })).status, 401);
    assert.notEqual((await post("/api/proposals/approve-signed", {})).status, 401);
    assert.equal((await post("/api/wallet/demo/execute", { action: "faucet", token: "qUSD" })).status, 401);
    assert.equal((await post("/api/wallet/l2/withdraw", { amountWei: "1" })).status, 401);
  });

  it("guards Guardian sessions with the access code and ends them with the request", async () => {
    assert.equal((await post("/api/guardian/sessions", { minutes: 1, tickSeconds: 5 })).status, 401);
    assert.equal((await post("/api/guardian/sessions/stop", {})).status, 401);
  });

  it("keeps no task history online", async () => {
    assert.deepEqual(await (await app.request("/api/tasks")).json(), { tasks: [] });
  });
});
