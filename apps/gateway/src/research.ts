/**
 * Live competitor pricing research through Tavily (https://docs.tavily.com). Only the
 * gateway holds TAVILY_API_KEY; agents get the findings, never the key.
 *
 * Prices are pulled from the search results' text with a pattern for monthly amounts.
 * Every price keeps the sentence it came from and its URL, results from the company's
 * own site are preferred, and a competitor without a public monthly price is reported
 * as such instead of guessed.
 */

export const TAVILY_SEARCH_URL = "https://api.tavily.com/search";

export class ProviderAuthError extends Error {}
export class ProviderLimitError extends Error {}

export interface PriceMention {
  price: number;
  plan?: string;
  snippet: string;
}

export interface CompetitorPricing {
  name: string;
  /** The plan the lowest paid monthly price belongs to, when it can be told. */
  plan: string;
  /** Lowest paid monthly price found (USD), or null when none was published. */
  monthlyPriceUsd: number | null;
  /** Other monthly prices found, ascending. */
  otherPricesUsd: number[];
  /** Where the price was found. */
  source: string;
  /** The sentence the price came from. */
  evidence?: string;
}

export interface ResearchResult {
  provider: "tavily" | "sample";
  /** ISO date the research ran. */
  retrieved: string;
  note: string;
  competitors: CompetitorPricing[];
}

interface TavilyResult {
  title: string;
  url: string;
  content: string;
  score: number;
}

interface TavilyResponse {
  answer?: string;
  results: TavilyResult[];
}

const PLAN_NAMES = [
  "Free", "Starter", "Basic", "Plus", "Pro", "Premium", "Business", "Team", "Teams", "Enterprise", "Standard",
  "Growth", "Personal", "Essentials", "Essential", "Unlimited", "Advanced", "Professional", "Scale", "Hobby", "Individual",
];
const PLAN_RE = new RegExp(`\\b(${PLAN_NAMES.join("|")})\\b`, "g");

/**
 * A dollar amount followed by a monthly period: "$10/month", "$12 per user per month",
 * "$8/user/mo", "US$ 9.99 a month". Yearly-only amounts are not matched.
 */
const MONTHLY_RE =
  /(?:US)?\$\s?(\d{1,4}(?:[.,]\d{1,2})?)\s*(?:USD\s*)?(?:\/|per|a)\s*(?:(?:user|seat|member|editor)\s*(?:\/|per)?\s*)?(?:mo\b|month|mon\b)/gi;

/** Every monthly price in a text, with the nearest plan name before it and its sentence. */
export function extractMonthlyPrices(text: string): PriceMention[] {
  const out: PriceMention[] = [];
  for (const m of text.matchAll(MONTHLY_RE)) {
    const price = Number(m[1]!.replace(",", "."));
    if (!(price > 0 && price < 10000)) continue;
    const at = m.index ?? 0;
    const before = text.slice(Math.max(0, at - 80), at);
    const plans = [...before.matchAll(PLAN_RE)];
    const plan = plans.length ? plans[plans.length - 1]![1] : undefined;
    const start = Math.max(text.lastIndexOf(".", at) + 1, at - 160);
    const endDot = text.indexOf(".", at + m[0].length);
    const end = Math.min(endDot === -1 ? text.length : endDot + 1, at + m[0].length + 120);
    out.push({ price, ...(plan ? { plan } : {}), snippet: text.slice(start, end).replace(/\s+/g, " ").trim() });
  }
  return out;
}

/** "Monday.com" -> "monday"; used to recognise the company's own website. */
function siteToken(name: string): string {
  return name.toLowerCase().replace(/\.(com|io|ai|app|co)$/, "").replace(/[^a-z0-9]/g, "");
}

function isOwnSite(url: string, name: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/[^a-z0-9.]/g, "");
    const token = siteToken(name);
    return token.length >= 3 && host.replace(/\./g, "").includes(token);
  } catch {
    return false;
  }
}

export async function tavilySearch(apiKey: string, query: string, fetchImpl: typeof fetch = fetch): Promise<TavilyResponse> {
  const res = await fetchImpl(TAVILY_SEARCH_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ query, search_depth: "basic", max_results: 6, chunks_per_source: 3, include_answer: false }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401) throw new ProviderAuthError("the research provider rejected the gateway's API key");
  if (res.status === 429) throw new ProviderLimitError("the research provider is rate limiting the gateway; try again shortly");
  if (res.status === 432 || res.status === 433) throw new ProviderLimitError("the research provider's plan limit is used up");
  if (!res.ok) throw new Error(`research provider error ${res.status}`);
  return (await res.json()) as TavilyResponse;
}

/** Research one competitor: search, collect monthly prices, prefer the company's own site. */
async function researchOne(name: string, apiKey: string, fetchImpl: typeof fetch): Promise<CompetitorPricing> {
  const r = await tavilySearch(apiKey, `${name} pricing plans price per month`, fetchImpl);
  const mentions = r.results
    .flatMap((res) => extractMonthlyPrices(`${res.title}. ${res.content}`).map((m) => ({ ...m, url: res.url, own: isOwnSite(res.url, name) })))
    .sort((a, b) => Number(b.own) - Number(a.own) || a.price - b.price);
  const pool = mentions.some((m) => m.own) ? mentions.filter((m) => m.own) : mentions;
  const best = [...pool].sort((a, b) => a.price - b.price)[0];
  const fallbackSource = r.results.find((x) => isOwnSite(x.url, name))?.url ?? r.results[0]?.url ?? "";
  if (!best) {
    return { name, plan: "No public monthly price found", monthlyPriceUsd: null, otherPricesUsd: [], source: fallbackSource };
  }
  const others = [...new Set(pool.map((m) => m.price))].filter((p) => p !== best.price).sort((a, b) => a - b).slice(0, 5);
  return {
    name,
    plan: best.plan ?? "Lowest paid plan",
    monthlyPriceUsd: best.price,
    otherPricesUsd: others,
    source: best.url,
    evidence: best.snippet,
  };
}

export async function researchCompetitors(names: string[], apiKey: string, fetchImpl: typeof fetch = fetch): Promise<ResearchResult> {
  const competitors = await Promise.all(names.slice(0, 5).map((n) => researchOne(n, apiKey, fetchImpl)));
  return {
    provider: "tavily",
    retrieved: new Date().toISOString().slice(0, 10),
    note: "Live web search (Tavily) made by the Qorax gateway. Prices are as published on the sources; check them before quoting.",
    competitors,
  };
}
