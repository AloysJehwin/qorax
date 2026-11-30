import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { InvokeResult, SignedReceipt, ToolGateway } from "./gateway-client.ts";
import { competitorsFromGoal, runPlanner } from "./planner.ts";

const receipt = (capability: string): SignedReceipt => ({
  taskId: "0x01",
  receiptId: `0x${capability.length.toString(16).padStart(64, "0")}`,
  provider: "0x00000000000000000000000000000000000000aa",
  amountWei: "100000000000000000",
  resultHash: "0x02",
  signature: "0x03",
  capability,
});

const RESEARCH = {
  competitors: [
    { name: "Acme", plan: "Starter", monthlyPriceUsd: 19, source: "https://example.com/acme" },
    { name: "Globex", plan: "Pro", monthlyPriceUsd: 29, source: "https://example.com/globex" },
  ],
};

const DECK = {
  title: "Pricing review",
  subtitle: "Acme vs Globex",
  slides: [{ title: "Pricing", bullets: ["Acme $19", "Globex $29"] }],
  recommendation: "Price at $24.",
};

/** A gateway whose model replies are scripted turn by turn; records every call. */
class FakeGateway implements ToolGateway {
  calls: { capability: string; input: Record<string, unknown> }[] = [];
  constructor(
    private readonly modelTurns: unknown[],
    private readonly tools: Record<string, InvokeResult> = {},
  ) {}
  async invoke<T>(capability: string, input: Record<string, unknown>): Promise<InvokeResult<T>> {
    this.calls.push({ capability, input: structuredClone(input) });
    if (capability === "model.claude") {
      const next = this.modelTurns.shift();
      if (next === undefined) return { ok: false, status: 503, reason: "model provider not configured on the gateway" };
      return { ok: true, capability, result: next as T, receipt: receipt(capability) };
    }
    const r = this.tools[capability];
    if (!r) return { ok: false, status: 403, reason: `capability "${capability}" is not in the grant` };
    return r as InvokeResult<T>;
  }
}

const thinking = { type: "thinking", thinking: "", signature: "sig-Bearer-abcdefgh12345678" };
const turn = (content: unknown[], stop_reason = "tool_use") => ({ role: "assistant", content, stop_reason });

describe("planner (Claude through the gateway)", () => {
  it("calls tools through the gateway, keeps receipts, and returns the submitted deck", async () => {
    const gw = new FakeGateway(
      [
        turn([thinking, { type: "tool_use", id: "t1", name: "research_competitors", input: { competitors: ["Acme", "Globex"] } }]),
        turn([{ type: "tool_use", id: "t2", name: "submit_presentation", input: DECK }]),
      ],
      { "research.competitors": { ok: true, capability: "research.competitors", result: RESEARCH, receipt: receipt("research.competitors") } },
    );
    const r = await runPlanner("Compare Acme and Globex", gw);

    assert.equal(r.mode, "claude");
    assert.deepEqual(r.deck, DECK);
    assert.equal(r.competitors.length, 2);
    assert.deepEqual(r.receipts.map((x) => x.capability), ["model.claude", "research.competitors", "model.claude"]);
    // The second model call carries the first assistant turn unchanged, then the tool result.
    const second = gw.calls[2]!.input.messages as { role: string; content: unknown }[];
    assert.deepEqual((second[1]!.content as unknown[])[0], thinking);
    assert.equal(((second[2]!.content as { type: string; content: string }[])[0]!).type, "tool_result");
  });

  it("turns a gateway refusal into an error tool result instead of failing", async () => {
    const gw = new FakeGateway([
      turn([{ type: "tool_use", id: "t1", name: "draft_outline", input: { findings: ["x"] } }]),
      turn([{ type: "tool_use", id: "t2", name: "submit_presentation", input: DECK }]),
    ]);
    const events: string[] = [];
    const r = await runPlanner("goal", gw, { onEvent: (e) => events.push(e.kind) });
    const sent = (gw.calls[2]!.input.messages as { content: unknown }[])[2]!.content as { is_error?: boolean; content: string }[];
    assert.equal(sent[0]!.is_error, true);
    assert.match(sent[0]!.content, /Blocked by the gateway/);
    assert.ok(events.includes("blocked"));
    assert.equal(r.deck.title, DECK.title);
  });

  it("falls back to the scripted plan when the gateway has no model", async () => {
    const gw = new FakeGateway([], {
      "research.competitors": { ok: true, capability: "research.competitors", result: RESEARCH, receipt: receipt("research.competitors") },
      "docs.outline": { ok: true, capability: "docs.outline", result: { slides: [{ title: "Market snapshot", bullets: ["a"] }] }, receipt: receipt("docs.outline") },
    });
    const r = await runPlanner("Research my competitors Acme and Globex", gw);
    assert.equal(r.mode, "scripted");
    assert.deepEqual(gw.calls[1]!.input, { competitors: ["Acme", "Globex"] });
    assert.equal(r.receipts.length, 2);
    assert.match(r.deck.recommendation, /\$29 per month/);
    assert.deepEqual(r.deck.slides.map((s) => s.title), ["Pricing at a glance", "Where the market sits", "Market snapshot"]);
  });

  it("plans without the model when the owner did not grant it", async () => {
    const gw = new FakeGateway([], {
      "research.competitors": { ok: true, capability: "research.competitors", result: RESEARCH, receipt: receipt("research.competitors") },
      "docs.outline": { ok: true, capability: "docs.outline", result: { slides: [] }, receipt: receipt("docs.outline") },
    });
    gw.invoke = (async (capability: string, input: Record<string, unknown>) => {
      if (capability === "model.claude") return { ok: false, status: 403, reason: 'capability "model.claude" is not in the grant' };
      return FakeGateway.prototype.invoke.call(gw, capability, input);
    }) as typeof gw.invoke;
    const events: string[] = [];
    const r = await runPlanner("Research my competitors Acme and Globex", gw, { onEvent: (e) => events.push(e.kind) });
    assert.equal(r.mode, "scripted");
    assert.ok(events.includes("fallback"));
  });

  it("never invents a price for a competitor that publishes none", async () => {
    const live = {
      provider: "tavily",
      retrieved: "2026-11-30",
      note: "Live web search (Tavily) made by the Qorax gateway.",
      competitors: [
        { name: "Notion", plan: "Plus", monthlyPriceUsd: 10, source: "https://www.notion.com/pricing", evidence: "Plus is $10 per seat per month." },
        { name: "Quiet Co", plan: "No public monthly price found", monthlyPriceUsd: null, source: "https://quiet.example" },
      ],
    };
    const gw = new FakeGateway([], {
      "research.competitors": { ok: true, capability: "research.competitors", result: live, receipt: receipt("research.competitors") },
      "docs.outline": { ok: true, capability: "docs.outline", result: { slides: [] }, receipt: receipt("docs.outline") },
    });
    const r = await runPlanner("Research my competitors Notion and Quiet Co", gw);
    assert.deepEqual(r.deck.slides[0]!.bullets, ["Notion: Plus from $10/month", "Quiet Co: no public monthly price found"]);
    assert.match(r.deck.recommendation, /Only Notion publishes a monthly price \(\$10\)/);
    assert.ok(!r.deck.slides.some((s) => s.title === "Where the market sits"), "one price is not a market");
    assert.equal(r.research?.provider, "tavily");
    assert.ok(r.deck.slides.some((s) => s.title === "How this was researched"));
  });

  it("does not hide other refusals behind the fallback", async () => {
    const gw = new FakeGateway([]);
    gw.invoke = (async () => ({ ok: false, status: 403, reason: "grant expired" })) as typeof gw.invoke;
    await assert.rejects(runPlanner("goal", gw), /grant expired/);
  });
});

describe("competitorsFromGoal", () => {
  it("reads a list of names after 'competitors'", () => {
    assert.deepEqual(competitorsFromGoal("Research my competitors Acme, Globex and Initech, then report."), ["Acme", "Globex", "Initech"]);
    assert.equal(competitorsFromGoal("make me a deck"), undefined);
  });
});
