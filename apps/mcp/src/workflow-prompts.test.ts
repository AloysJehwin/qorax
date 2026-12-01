import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hono } from "hono";
import { connectRoutes } from "./http.ts";
import { createQoraxMcpServer } from "./server.ts";
import { testConnect } from "./testkit.ts";
import { registerWorkflowPrompts, setWorkflowSkillSource, type WorkflowPromptSkill } from "./workflow-prompts.ts";

const skill: WorkflowPromptSkill = {
  capabilityId: "skill.competitor-pricing-deck",
  version: "1.0.0",
  title: "Competitor pricing research to a deck",
  description: "research.competitors then docs.outline.",
  goalTemplate: "Research the pricing of {{competitors}} and prepare a short presentation recommending how to price {{product}}.",
  parameters: [
    { name: "competitors", description: "Company names to research", required: true, list: true },
    { name: "product", description: "Your product", required: false, list: false },
  ],
  steps: [
    { capability: "research.competitors", version: "1.0.0", purpose: "Find each competitor's public pricing" },
    { capability: "docs.outline", version: "1.0.0", purpose: "Turn the findings into a slide outline" },
  ],
  estimatedQor: "0.75",
  maxCalls: 10,
};

describe("workflow skills as MCP prompts", () => {
  it("registers each published skill as a prompt with its parameters as arguments", async () => {
    const server = createQoraxMcpServer(testConnect().connect);
    assert.equal(await registerWorkflowPrompts(server, [skill, { ...skill, capabilityId: "Bad Name!" }]), 1);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(b);
    const prompts = (await client.listPrompts()).prompts;
    assert.deepEqual(prompts.map((p) => p.name).sort(), ["research_to_deck", "skill.competitor-pricing-deck"]);
    assert.deepEqual(prompts.find((p) => p.name === skill.capabilityId)?.arguments?.map((x) => [x.name, x.required]), [["competitors", true], ["product", false]]);
    const got = await client.getPrompt({ name: skill.capabilityId, arguments: { competitors: "Notion, Asana", product: "Qorax" } });
    const text = (got.messages[0]!.content as { text: string }).text;
    assert.match(text, /Research the pricing of Notion, Asana and prepare a short presentation recommending how to price Qorax\./);
    assert.match(text, /research\.competitors@1\.0\.0/);
    assert.match(text, /"competitors":\["Notion","Asana"\]/);
    assert.match(text, /I approve in the Qorax console/);
  });

  it("the HTTP route adds the prompts from the configured source", async () => {
    setWorkflowSkillSource(async () => [skill]);
    try {
      const app = new Hono().route("/api", connectRoutes(async () => testConnect().connect));
      const rpc = (body: unknown) =>
        app.request("/api/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
      await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      const res = await rpc({ jsonrpc: "2.0", id: 2, method: "prompts/list", params: {} });
      const raw = await res.text();
      assert.match(raw, /skill\.competitor-pricing-deck/);
    } finally {
      setWorkflowSkillSource(undefined);
    }
  });
});
