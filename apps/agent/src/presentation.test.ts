import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildTeamDeck, marketPosition, priceUnit } from "./presentation.ts";

const competitors = [
  { name: "Notion", plan: "Plus", monthlyPriceUsd: 10, source: "https://www.notion.com/pricing", official: true },
  { name: "Asana", plan: "Starter", monthlyPriceUsd: 10.99, billing: "annual" as const, source: "https://asana.com/pricing" },
  { name: "ClickUp", plan: "Lowest paid plan", monthlyPriceUsd: 7, source: "https://clickup.com/pricing" },
  { name: "Acme", plan: "", monthlyPriceUsd: null, source: "" },
];

describe("presentation agent's deck", () => {
  it("places each of your price points in the market, from published prices only", () => {
    const m = marketPosition(competitors, [
      { name: "Starter", avgPrice: 6 },
      { name: "Team", avgPrice: 9 },
      { name: "Business", avgPrice: 21.5 },
    ])!;
    assert.equal(m.low.name, "ClickUp");
    assert.equal(m.high.name, "Asana");
    assert.deepEqual(
      m.points.map((p) => p.where),
      ["below the cheapest competitor", "in the lower half of the market", "above the most expensive competitor"],
    );
  });

  it("combines research and analysis into slides and a recommendation that names its basis", () => {
    const deck = buildTeamDeck({
      goal: "g",
      title: "T",
      angle: "a",
      competitors,
      analysis: {
        source: { name: "s.csv", format: "csv", rows: 81, columns: 8, sha256: "x" },
        headlines: ["81 rows analysed"],
        tables: [],
        charts: [],
        pricePoints: [{ name: "Business", avgPrice: 21.5 }],
        priceColumn: "price_per_seat_usd",
        notes: [],
        withheldRawRows: 0,
        sandbox: { backend: "docker", isolation: "", durationMs: 1 },
      },
    });
    assert.deepEqual(deck.slides.map((s) => s.title), ["Competitor prices", "Where the market sits", "Your sales data", "Your prices against the market"]);
    assert.match(deck.slides[3]!.bullets[0]!, /^Business: \$21\.50 average per seat, above the most expensive competitor/);
    assert.match(deck.recommendation, /Business costs more than the top of the market \(\$10\.99, Asana\)/);
    assert.match(deck.slides[0]!.bullets.join("\n"), /Acme: no public monthly price found/);
  });

  it("names the price unit in plain words", () => {
    assert.equal(priceUnit("price_per_seat_usd"), "per seat");
    assert.equal(priceUnit("unit_price"), "unit price");
    assert.equal(priceUnit(undefined), "price");
  });
});
