import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ProviderAuthError,
  ProviderLimitError,
  TAVILY_SEARCH_URL,
  attributable,
  extractMonthlyPrices,
  isPricingPage,
  researchCompetitors,
} from "./research.ts";

describe("extractMonthlyPrices", () => {
  it("finds monthly prices in the common formats, with the plan before them and the billing after", () => {
    const text =
      "Plans and pricing. The Plus plan costs $10 per seat per month billed annually. Business is $15/user/month. " +
      "Enterprise: contact sales. A Pro license is US$ 8.50 a month. Storage add-on $99/year.";
    const found = extractMonthlyPrices(text);
    assert.deepEqual(found.map((f) => f.price), [10, 15, 8.5]);
    assert.deepEqual(found.map((f) => f.plan), ["Plus", "Business", "Pro"]);
    assert.equal(found[0]!.billing, "annual");
    assert.match(found[0]!.snippet, /^The Plus plan costs \$10 per seat per month/);
  });

  it("ignores yearly-only, zero, implausible and per-domain amounts", () => {
    const text = "Save $120/year. Teams $0/month. Raised $50000/month. Custom domain for $8/month/domain paid annually.";
    assert.deepEqual(extractMonthlyPrices(text), []);
  });

  it("reads plan names glued to the next word but not inside other words", () => {
    const found = extractMonthlyPrices("BusinessRecommended $20per member / month. Project hosting $5 per month.");
    assert.equal(found[0]!.plan, "Business");
    assert.equal(found[1]!.plan, undefined, '"Pro" inside "Project" is not a plan');
    assert.equal(extractMonthlyPrices("Free plan. Then $7 per user/month.")[0]!.plan, undefined, "a paid price is never labelled Free");
  });
});

describe("attribution on third-party pages", () => {
  it("accepts prose about the company and rejects comparisons, tables and other products", () => {
    const prose = "Asana pricing explained. Asana Starter is $10.99 per user per month.";
    assert.ok(attributable("Asana Pricing 2026", prose, prose.indexOf("$10.99"), "Asana", ["Asana", "Notion"]));
    assert.ok(!attributable("Notion vs Confluence pricing", prose, prose.indexOf("$10.99"), "Notion", []), "comparison page");
    const table = "| Pricing | Notion | Confluence | --- | $5.75/user/month";
    assert.ok(!attributable("Notion pricing", table, table.indexOf("$5.75"), "Notion", []), "price inside a table");
    const mixed = "Notion is great. Unlike Asana, which charges $10.99 per user per month.";
    assert.ok(!attributable("Notion pricing", mixed, mixed.indexOf("$10.99"), "Notion", ["Notion", "Asana"]), "another competitor in between");
  });

  it("recognises the company's own pricing page", () => {
    assert.ok(isPricingPage("https://www.notion.com/pricing", "Notion"));
    assert.ok(!isPricingPage("https://www.notion.com/blog/plans", "Notion"), "a blog post is not the pricing page");
    assert.ok(isPricingPage("https://asana.com/en-us/pricing", "Asana"), "locale prefix");
    assert.ok(!isPricingPage("https://reviews.example/notion/pricing", "Notion"));
  });
});

type Req = { url: string; auth: string | null; body: Record<string, unknown> };

/** A fetch that answers like Tavily's /search and records what it was asked. */
function fakeTavily(answer: (body: Record<string, unknown>) => { status?: number; body?: unknown }) {
  const calls: Req[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body });
    const r = answer(body);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { impl, calls };
}

const result = (url: string, content: string, title = "Pricing", raw?: string) => ({ title, url, content, score: 0.8, ...(raw ? { raw_content: raw } : {}) });
const restricted = (b: Record<string, unknown>) => Array.isArray(b.include_domains);

describe("researchCompetitors (Tavily)", () => {
  it("reads the official pricing page first, restricted to the company's domain", async () => {
    const t = fakeTavily((b) =>
      restricted(b)
        ? {
            body: {
              results: [
                result("https://www.notion.com/blog/plans", "Legacy Personal Pro was $4 per month."),
                result(
                  "https://www.notion.com/pricing",
                  "Plans",
                  "Notion pricing",
                  "Plus $10 per member / month billed annually. BusinessRecommended $20per member / month. Custom domain $8/month/domain.",
                ),
              ],
            },
          }
        : { body: { results: [] } },
    );
    const r = await researchCompetitors(["Notion"], "fake-research-key", t.impl);

    assert.equal(t.calls.length, 1, "no web search needed when the official page has prices");
    assert.equal(t.calls[0]!.url, TAVILY_SEARCH_URL);
    assert.equal(t.calls[0]!.auth, "Bearer fake-research-key");
    assert.deepEqual(t.calls[0]!.body.include_domains, ["notion.com"]);
    assert.equal(t.calls[0]!.body.include_domains_mode, "restrict");
    assert.equal(t.calls[0]!.body.include_raw_content, "text");

    const notion = r.competitors[0]!;
    assert.equal(notion.monthlyPriceUsd, 10, "not the blog's $4 or the $8 domain add-on");
    assert.equal(notion.plan, "Plus");
    assert.equal(notion.billing, "annual");
    assert.equal(notion.official, true);
    assert.equal(notion.source, "https://www.notion.com/pricing");
    assert.deepEqual(notion.otherPricesUsd, [20]);
  });

  it("falls back to the web with strict attribution, and reports no price rather than guessing", async () => {
    const t = fakeTavily((b) => {
      if (restricted(b)) return { body: { results: [result("https://asana.com/pricing", "Choose a plan", "Pricing", "Prices load in your browser.")] } };
      if (String(b.query).startsWith("Asana")) {
        return {
          body: {
            results: [
              result("https://compare.example/asana-vs-notion", "Asana is $7 per user per month.", "Asana vs Notion"),
              result("https://reviews.example/asana", "Asana Starter is $10.99 per user per month billed annually.", "Asana Pricing 2026"),
            ],
          },
        };
      }
      return { body: { results: [result("https://blog.example/x", "No numbers here.", "Quiet Co")] } };
    });
    const r = await researchCompetitors(["Asana", "Quiet Co"], "fake-research-key", t.impl);

    const asana = r.competitors[0]!;
    assert.equal(asana.monthlyPriceUsd, 10.99, "the comparison page's $7 is ignored");
    assert.equal(asana.official, false);
    assert.equal(asana.source, "https://reviews.example/asana");

    const quiet = r.competitors[1]!;
    assert.equal(quiet.monthlyPriceUsd, null);
    assert.equal(quiet.plan, "No public monthly price found");
  });

  it("maps auth and plan-limit failures to clear errors", async () => {
    await assert.rejects(researchCompetitors(["Acme"], "bad", fakeTavily(() => ({ status: 401, body: { detail: { error: "Unauthorized" } } })).impl), ProviderAuthError);
    await assert.rejects(researchCompetitors(["Acme"], "k", fakeTavily(() => ({ status: 432, body: { detail: { error: "limit" } } })).impl), ProviderLimitError);
    await assert.rejects(researchCompetitors(["Acme"], "k", fakeTavily(() => ({ status: 429 })).impl), ProviderLimitError);
  });
});
