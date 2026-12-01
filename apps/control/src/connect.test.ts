import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import type { Connect } from "@qorax/mcp";
import { mountLocalConnect, outcomeOf } from "./connect.ts";
import type { TaskRecord } from "./store.ts";

const task = (patch: Partial<TaskRecord>): TaskRecord => ({
  id: `0x${"ab".repeat(32)}`,
  goal: "Research the pricing of Notion",
  capabilities: ["research.competitors"],
  budgetQor: "3",
  perCallQor: "1",
  hours: 1,
  maxCalls: 5,
  createdAt: new Date().toISOString(),
  expiresAt: 0,
  status: "running",
  steps: [{ at: "t", kind: "funded", message: "3 QOR deposited" }],
  settlements: [],
  ...patch,
});

describe("local Qore Connect", () => {
  it("maps control task records to run outcomes", () => {
    assert.equal(outcomeOf(task({ status: "granting" }), "http://127.0.0.1:8788").status, "running");
    assert.equal(outcomeOf(task({ status: "failed", error: "no window" }), "x").error, "no window");
    const done = outcomeOf(task({ status: "done", deliverables: { dir: "/nonexistent", mode: "scripted", deckTitle: "Pricing", slides: 6 } }), "http://127.0.0.1:8788");
    assert.equal(done.status, "done");
    assert.equal(done.deliverables?.downloadUrl, `http://127.0.0.1:8788/api/tasks/0x${"ab".repeat(32)}/files/presentation.pptx`);
    assert.equal(outcomeOf(task({ status: "closed" }), "x").status, "failed");
  });

  it("/api/mcp answers only on loopback host names, and asks for MCP_ACCESS_CODE when set", async () => {
    const app = new Hono();
    mountLocalConnect(app, {} as Connect, { MCP_ACCESS_CODE: "local-code" });
    const post = (host: string, auth?: string) =>
      app.request(`http://${host}/api/mcp`, {
        method: "POST",
        body: "{}",
        headers: { host, "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
      });
    assert.equal((await post("attacker.example:8788", "Bearer local-code")).status, 403);
    assert.equal((await post("127.0.0.1:8788")).status, 401);
  });
});
