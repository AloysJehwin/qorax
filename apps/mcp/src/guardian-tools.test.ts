import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { GuardianToolSource } from "./connect.ts";
import { createQoraxMcpServer } from "./server.ts";
import { testConnect } from "./testkit.ts";

const data = (r: unknown) => (r as CallToolResult).structuredContent as Record<string, any>;

async function client(guardian?: GuardianToolSource) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createQoraxMcpServer(testConnect(guardian ? { guardian } : {}).connect).connect(a);
  const c = new Client({ name: "t", version: "1" });
  await c.connect(b);
  return c;
}

describe("Liquidity Guardian MCP tools", () => {
  const proposals: unknown[] = [];
  const source: GuardianToolSource = {
    status: async () => ({ mandates: [{ vault: "0xvault", status: "active" }], agents: [] }),
    decisions: async (limit) => Array.from({ length: Math.min(limit, 3) }, (_, i) => ({ id: `d${i}`, action: "hold" })),
    proposeMandate: async (draft) => {
      proposals.push(draft);
      return { token: "tok.mac", approvalUrl: "https://console.test/#mandate-proposal=tok.mac", proposal: { draft }, card: ["At most 1000 qUSD per trade"] };
    },
  };

  it("guardian_status and guardian_decisions read the source", async () => {
    const c = await client(source);
    const s = data(await c.callTool({ name: "guardian_status", arguments: {} }));
    assert.equal(s.mandates[0].status, "active");
    const d = data(await c.callTool({ name: "guardian_decisions", arguments: { limit: 2 } }));
    assert.equal(d.decisions.length, 2);
  });

  it("propose_mandate returns a link and sets nothing", async () => {
    const c = await client(source);
    const r = data(
      await c.callTool({
        name: "propose_mandate",
        arguments: { pool: `0x${"a".repeat(40)}`, max_per_tx_qusd: "1000", max_per_day_qusd: "3000", max_slippage_bps: 150, cash_out_below: "1340.73", data_budget_qor: "0.05", expiry_hours: 168 },
      }),
    );
    assert.match(r.approval_url, /#mandate-proposal=/);
    assert.match(r.next, /only when the owner signs/);
    assert.deepEqual((proposals[0] as { cashOut: unknown }).cashOut, { kind: "price-below", price: "1340.73" });
    assert.equal((proposals[0] as { maxDataCalls: number }).maxDataCalls, 25);
  });

  it("without a guardian the tools fail politely", async () => {
    const c = await client();
    const r = (await c.callTool({ name: "guardian_status", arguments: {} })) as CallToolResult;
    assert.equal(r.isError, true);
    assert.match((r.content[0] as { text: string }).text, /not enabled/);
  });
});
