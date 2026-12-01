/**
 * The presentation agent's deck: research findings plus the analysis aggregates (never the
 * raw spreadsheet). Every number comes from a tool result; nothing is estimated.
 */
import type { AnalysisForDeck } from "./analysis.ts";
import type { Competitor, Deck, ResearchInfo, Slide } from "./planner.ts";

const billing = (c: Competitor) => (c.billing === "annual" ? " billed annually" : c.billing === "monthly" ? " billed monthly" : "");

export const priceLine = (c: Competitor): string => {
  if (c.monthlyPriceUsd == null) return `${c.name}: no public monthly price found`;
  const plan = c.plan === "Lowest paid plan" ? "" : `${c.plan} `;
  return `${c.name}: ${plan}from $${c.monthlyPriceUsd}/month${billing(c)}`;
};

/** "price_per_seat_usd" -> "per seat"; "unit_price" -> "unit price". */
export function priceUnit(column: string | undefined): string {
  if (!column) return "price";
  const s = column.toLowerCase().replace(/[_\s]*(usd|eur|gbp)$/, "").replace(/^price[_\s]+per[_\s]+/, "per ").replace(/_/g, " ").trim();
  return s || "price";
}

const tier = (c: Competitor & { monthlyPriceUsd: number }) => `${c.name}${c.plan === "Lowest paid plan" ? "" : ` ${c.plan}`} at $${c.monthlyPriceUsd}/month${billing(c)}`;
const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

export interface TeamDeckInput {
  goal: string;
  title: string;
  angle: string;
  competitors: Competitor[];
  research?: ResearchInfo;
  analysis?: AnalysisForDeck;
  /** Extra slides from docs.outline. */
  outline?: Slide[];
}

/** Where each of our price points sits against the competitors' published prices. */
export function marketPosition(competitors: Competitor[], points: { name: string; avgPrice: number }[]) {
  const priced = competitors.filter((c): c is Competitor & { monthlyPriceUsd: number } => c.monthlyPriceUsd != null).sort((a, b) => a.monthlyPriceUsd - b.monthlyPriceUsd);
  if (priced.length === 0) return undefined;
  const low = priced[0]!;
  const high = priced[priced.length - 1]!;
  const mid = priced[Math.floor(priced.length / 2)]!;
  const where = (p: number) => (p < low.monthlyPriceUsd ? "below the cheapest competitor" : p > high.monthlyPriceUsd ? "above the most expensive competitor" : p <= mid.monthlyPriceUsd ? "in the lower half of the market" : "in the upper half of the market");
  return { low, mid, high, priced, points: points.map((p) => ({ ...p, where: where(p.avgPrice) })) };
}

export function buildTeamDeck(d: TeamDeckInput): Deck {
  const findings = d.competitors.map(priceLine);
  const a = d.analysis;
  const market = marketPosition(d.competitors, a?.pricePoints ?? []);
  const unpriced = d.competitors.filter((c) => c.monthlyPriceUsd == null).map((c) => c.name);
  const unit = priceUnit(a?.priceColumn);

  const slides: Slide[] = [{ title: "Competitor prices", bullets: findings.length ? findings : ["The research agent returned no prices."] }];
  if (market && market.priced.length >= 2) {
    slides.push({
      title: "Where the market sits",
      bullets: [
        `Entry: ${tier(market.low)}`,
        `Middle: ${tier(market.mid)}`,
        `Top: ${tier(market.high)}`,
        ...(unpriced.length ? [`No public monthly price: ${unpriced.join(", ")}`] : []),
      ],
    });
  }
  if (a) {
    slides.push({
      title: "Your sales data",
      bullets: [...a.headlines, `Analysed in an isolated sandbox (${a.sandbox.backend}); only aggregates left it, never the rows.`],
    });
    if (market && a.pricePoints.length) {
      slides.push({
        title: "Your prices against the market",
        bullets: market.points.map((p) => `${p.name}: ${money(p.avgPrice)} average ${unit}, ${p.where} (${money(market.low.monthlyPriceUsd)} to ${money(market.high.monthlyPriceUsd)} a month)`),
      });
    }
  }
  const skip = /recommendation|pricing comparison/i;
  slides.push(...(d.outline ?? []).filter((s) => !skip.test(s.title) && s.bullets.some((b) => !findings.includes(b))).slice(0, 2));
  if (d.research) {
    slides.push({ title: "How this was researched", bullets: [d.research.note, ...(d.research.retrieved ? [`Retrieved ${d.research.retrieved}; sources are in the pricing table.`] : [])] });
  }

  return { title: d.title, subtitle: d.goal, slides, recommendation: recommend(market, a) };
}

function recommend(market: ReturnType<typeof marketPosition>, a: AnalysisForDeck | undefined): string {
  if (!market) return "No competitor publishes a monthly price, so there is no market rate to anchor on: compare features or ask their sales teams instead.";
  const { low, mid, high } = market;
  if (!a || market.points.length === 0) {
    if (market.priced.length < 2) return `Only ${low.name} publishes a monthly price ($${low.monthlyPriceUsd}), so treat it as a reference point rather than a market rate.`;
    return `Launch at about $${mid.monthlyPriceUsd} per month, level with ${mid.name}: above the $${low.monthlyPriceUsd} entry price and below the $${high.monthlyPriceUsd} top of the market.`;
  }
  const below = market.points.filter((p) => p.avgPrice < low.monthlyPriceUsd);
  const above = market.points.filter((p) => p.avgPrice > high.monthlyPriceUsd);
  const top = [...market.points].sort((x, y) => y.avgPrice - x.avgPrice)[0]!;
  const parts: string[] = [];
  if (below.length) parts.push(`${below.map((p) => p.name).join(" and ")} sit${below.length === 1 ? "s" : ""} below every competitor's entry price ($${low.monthlyPriceUsd}, ${low.name}): there is room to raise ${below.length === 1 ? "it" : "them"} toward $${low.monthlyPriceUsd}`);
  if (above.length) parts.push(`${above.map((p) => p.name).join(" and ")} cost${above.length === 1 ? "s" : ""} more than the top of the market ($${high.monthlyPriceUsd}, ${high.name}): justify ${above.length === 1 ? "it" : "them"} with features or hold the price`);
  if (!parts.length) parts.push(`all your plans sit inside the market's $${low.monthlyPriceUsd} to $${high.monthlyPriceUsd} range; ${top.name}, your most expensive at ${money(top.avgPrice)}, is the one to test against ${high.name}`);
  const s = parts.join("; ");
  return `${s.charAt(0).toUpperCase()}${s.slice(1)}. These are list prices against your average realised prices, so compare like for like before changing anything.`;
}
