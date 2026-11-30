import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProviderAuthError, ProviderLimitError, TAVILY_SEARCH_URL, extractMonthlyPrices, researchCompetitors } from "./research.ts";

describe("extractMonthlyPrices", () => {
  it("finds monthly prices in the common formats, with the plan before them", () => {
    const text =
      "Plans and pricing. The Plus plan costs $10 per seat per month billed annually. Business is $15/user/month. " +
      "Enterprise: contact sales. A Pro license is US$ 8.50 a month. Storage add-on $99/year.";
    const found = extractMonthlyPrices(text);
    assert.deepEqual(found.map((f) => f.price), [10, 15, 8.5]);
    assert.deepEqual(found.map((f) => f.plan), ["Plus", "Business", "Pro"]);
    assert.match(found[0]!.snippet, /Plus plan costs \$10 per seat per month/);
  });

  it("ignores yearly-only and implausible amounts", () => {
    assert.deepEqual(extractMonthlyPrices("Save $120/year. Teams $0/month. Raised $50000/month in funding."), []);
  });
});

/** A fetch that answers like Tavily's /search and records what it was asked. */
function fakeTavily(byQuery: (q: string) => { status?: number; body?: unknown }) {
  const calls: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body });
    const r = byQuery(String(body.query));
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { impl, calls };
}

const result = (url: string, content: string, title = "Pricing") => ({ title, url, content, score: 0.8 });

describe("researchCompetitors (Tavily)", () => {
  it("authenticates with a bearer key and prefers prices from the company's own site", async () => {
    const t = fakeTavily((q) =>
      q.startsWith("Notion")
        ? {
            body: {
              query: q,
              results: [
                result("https://reviewsite.example/notion-pricing", "Some say Notion costs $4 per month."),
                result("https://www.notion.com/pricing", "Plus is $10 per seat per month. Business $20 per seat per month."),
              ],
            },
          }
        : { body: { query: q, results: [result("https://blog.example/x", "No numbers here.")] } },
    );
    const r = await researchCompetitors(["Notion", "Obscure Co"], "fake-research-key", t.impl);

    assert.equal(t.calls[0]!.url, TAVILY_SEARCH_URL);
    assert.equal(t.calls[0]!.auth, "Bearer fake-research-key");
    assert.equal(t.calls[0]!.body.search_depth, "basic");
    assert.equal(r.provider, "tavily");

    const notion = r.competitors[0]!;
    assert.equal(notion.monthlyPriceUsd, 10, "the review site's $4 is ignored when the official page has prices");
    assert.equal(notion.plan, "Plus");
    assert.equal(notion.source, "https://www.notion.com/pricing");
    assert.deepEqual(notion.otherPricesUsd, [20]);
    assert.match(notion.evidence ?? "", /\$10 per seat per month/);

    const obscure = r.competitors[1]!;
    assert.equal(obscure.monthlyPriceUsd, null, "no published price is reported, not guessed");
    assert.equal(obscure.source, "https://blog.example/x");
  });

  it("maps auth and plan-limit failures to clear errors", async () => {
    await assert.rejects(researchCompetitors(["A"], "bad", fakeTavily(() => ({ status: 401, body: { detail: { error: "Unauthorized" } } })).impl), ProviderAuthError);
    await assert.rejects(researchCompetitors(["A"], "k", fakeTavily(() => ({ status: 432, body: { detail: { error: "limit" } } })).impl), ProviderLimitError);
    await assert.rejects(researchCompetitors(["A"], "k", fakeTavily(() => ({ status: 429 })).impl), ProviderLimitError);
  });
});
