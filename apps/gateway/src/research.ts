/**
 * Live competitor pricing research through Tavily (https://docs.tavily.com). Only the
 * gateway holds the Tavily key (in its vault); agents get the findings, never the key.
 * Every request goes through the egress guard (researchFetch): api.tavily.com only.
 *
 * Prices are pulled from the search results' text with a pattern for monthly amounts.
 * The company's own website is asked for first (Tavily `include_domains`, prefer mode)
 * and read in full; third-party pages count only when the price is clearly about this
 * company (not a comparison table, not another product). Every price keeps the sentence
 * it came from and its URL, and a competitor without a public monthly price is reported
 * as such instead of guessed.
 */

import { capability } from "./capabilities.ts";
import { guardedFetcher, type EgressOptions } from "./egress.ts";

export const TAVILY_SEARCH_URL = "https://api.tavily.com/search";

/** Tavily answers can carry full page text: up to 8 MB, 25 s, and only research.competitors' hosts. */
export const researchFetch = (egress: EgressOptions = {}): typeof fetch =>
  guardedFetcher(capability("research.competitors"), { maxBytes: 8 * 1024 * 1024, timeoutMs: 25_000, ...egress });

export class ProviderAuthError extends Error {}
export class ProviderLimitError extends Error {}

export interface PriceMention {
  price: number;
  plan?: string;
  billing?: "annual" | "monthly";
  snippet: string;
  /** Where the amount starts in the text. */
  at: number;
}

export interface CompetitorPricing {
  name: string;
  /** The plan the lowest paid monthly price belongs to, when it can be told. */
  plan: string;
  /** Lowest paid monthly price found (USD), or null when none was published. */
  monthlyPriceUsd: number | null;
  /** How that price is billed, when the source says. */
  billing?: "annual" | "monthly";
  /** Other monthly prices found, ascending. */
  otherPricesUsd: number[];
  /** Where the price was found. */
  source: string;
  /** True when the source is the company's own website. */
  official: boolean;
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
  raw_content?: string | null;
}

interface TavilyResponse {
  answer?: string;
  results: TavilyResult[];
}

/** Plan names a paid price can belong to ("Free" never labels a paid amount). */
const PLAN_NAMES = [
  "Starter", "Basic", "Plus", "Pro", "Premium", "Business", "Team", "Teams", "Enterprise", "Standard", "Growth",
  "Personal", "Essentials", "Essential", "Unlimited", "Advanced", "Professional", "Scale", "Hobby", "Individual",
];
// A plan name not followed by a lowercase letter: matches "Plus", "BusinessRecommended" and
// "upPlus" as pages often glue words together, but not "Pro" inside "Project".
const PLAN_RE = new RegExp(`(${PLAN_NAMES.join("|")})(?![a-z])`, "g");
/** The amount is charged per something other than a person: an add-on, not a plan. */
const NON_SEAT_UNIT = /^\s*(?:\/|per)\s*(?:domain|site|gb|tb|workspace|page|form|credit|minute|hour|request|project|guest)\b/i;

/**
 * A dollar amount followed by a monthly period: "$10/month", "$12 per user per month",
 * "$8/user/mo", "US$ 9.99 a month". Yearly-only amounts are not matched.
 */
const MONTHLY_RE =
  /(?:US)?\$\s?(\d{1,4}(?:[.,]\d{1,2})?)\s*(?:USD\s*)?(?:\/|per|a)\s*(?:(?:user|seat|member|editor)\s*(?:\/|per)?\s*)?(?:mo\b|month|mon\b)/gi;

/** Every monthly price in a text, with the nearest plan name before it, its billing and its sentence. */
export function extractMonthlyPrices(text: string): PriceMention[] {
  const out: PriceMention[] = [];
  let previousEnd = 0;
  for (const m of text.matchAll(MONTHLY_RE)) {
    const at = m.index ?? 0;
    // A plan name belongs to the next price only: look back no further than the previous one.
    const before = text.slice(Math.max(previousEnd, at - 80), at);
    previousEnd = at + m[0].length;
    const price = Number(m[1]!.replace(",", "."));
    if (!(price > 0 && price < 10000)) continue;
    // Add-ons and extras are not plans.
    if (/add[- ]?on|extra|per additional/i.test(before.slice(-40))) continue;
    const after = text.slice(at + m[0].length, at + m[0].length + 50);
    if (NON_SEAT_UNIT.test(after)) continue;
    const plans = [...before.matchAll(PLAN_RE)];
    const plan = plans.length ? plans[plans.length - 1]![1] : undefined;
    const billing = /annual|yearly|per year|\/\s*yr/i.test(after) ? "annual" : /billed monthly|month-to-month|monthly billing/i.test(after) ? "monthly" : undefined;
    // Quote just the sentence around the price (at most ~100 characters either side).
    let start = Math.max(text.lastIndexOf(".", at) + 1, at - 100);
    // Do not open the quote mid-word.
    if (start > 0 && /\w/.test(text[start - 1] ?? "")) start = text.indexOf(" ", start) + 1 || start;
    const endDot = text.indexOf(".", at + m[0].length);
    const end = Math.min(endDot === -1 ? text.length : endDot + 1, at + m[0].length + 80);
    out.push({
      price,
      ...(plan ? { plan } : {}),
      ...(billing ? { billing } : {}),
      snippet: text.slice(start, end).replace(/\s+/g, " ").trim(),
      at,
    });
  }
  return out;
}

/** "Monday.com" -> "monday"; used to recognise the company's own website. */
export function siteToken(name: string): string {
  return name.toLowerCase().replace(/\.(com|io|ai|app|co)$/, "").replace(/[^a-z0-9]/g, "");
}

export function isOwnSite(url: string, name: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    const token = siteToken(name);
    return token.length >= 3 && host.replace(/[^a-z0-9]/g, "").includes(token);
  } catch {
    return false;
  }
}

/**
 * On a third-party page, is this price about `name`? The page must be about the company
 * (its title names it and is not a comparison), the price must not sit in a table, and no
 * other requested competitor may appear between the company's name and the price.
 */
export function attributable(title: string, text: string, at: number, name: string, others: string[]): boolean {
  const lowerName = name.toLowerCase();
  if (!title.toLowerCase().includes(lowerName) || /\bvs\.?\b|versus|alternative|compar/i.test(title)) return false;
  const window = text.slice(Math.max(0, at - 160), at);
  if ((window.match(/\|/g) ?? []).length >= 2) return false;
  const lower = window.toLowerCase();
  const nameAt = lower.lastIndexOf(lowerName);
  return !others.some((o) => o.toLowerCase() !== lowerName && lower.lastIndexOf(o.toLowerCase()) > nameAt);
}

/** A company's own pricing page: its domain and a top-level /pricing or /plans path (optionally after a locale). */
export function isPricingPage(url: string, name: string): boolean {
  try {
    const path = new URL(url).pathname.toLowerCase();
    return isOwnSite(url, name) && /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:pricing|plans|plans-pricing|pricing-plans)(?:\/|$)/.test(path);
  } catch {
    return false;
  }
}

export async function tavilySearch(
  apiKey: string,
  query: string,
  opts: { onlyDomains?: string[]; rawContent?: boolean } = {},
  fetchImpl: typeof fetch = researchFetch(),
): Promise<TavilyResponse> {
  const res = await fetchImpl(TAVILY_SEARCH_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      query,
      search_depth: "basic",
      max_results: 6,
      chunks_per_source: 3,
      include_answer: false,
      ...(opts.rawContent ? { include_raw_content: "text" } : {}),
      ...(opts.onlyDomains?.length ? { include_domains: opts.onlyDomains, include_domains_mode: "restrict" } : {}),
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (res.status === 401) throw new ProviderAuthError("the research provider rejected the gateway's API key");
  if (res.status === 429) throw new ProviderLimitError("the research provider is rate limiting the gateway; try again shortly");
  if (res.status === 432 || res.status === 433) throw new ProviderLimitError("the research provider's plan limit is used up");
  if (!res.ok) throw new Error(`research provider error ${res.status}`);
  return (await res.json()) as TavilyResponse;
}

type Mention = PriceMention & { url: string; own: boolean };

/** Prices on the company's own pricing pages, read in full; those tied to a named plan win. */
function officialMentions(results: TavilyResult[], name: string): Mention[] {
  const all = results
    .filter((res) => isPricingPage(res.url, name))
    .flatMap((res) =>
      extractMonthlyPrices(`${res.title}. ${(res.raw_content || res.content).slice(0, 80_000)}`).map((m) => ({ ...m, url: res.url, own: true })),
    );
  const withPlan = all.filter((m) => m.plan);
  return withPlan.length ? withPlan : all;
}

/** Prices on other pages, only where they are clearly about this company. */
function thirdPartyMentions(results: TavilyResult[], name: string, others: string[]): Mention[] {
  return results
    .filter((res) => !isOwnSite(res.url, name))
    .flatMap((res) => {
      const text = `${res.title}. ${res.content}`;
      return extractMonthlyPrices(text)
        .filter((m) => attributable(res.title, text, m.at, name, others))
        .map((m) => ({ ...m, url: res.url, own: false }));
    });
}

/**
 * Research one competitor: first its own pricing page (search restricted to its domain),
 * then, only if that yields nothing, the wider web with strict attribution.
 */
async function researchOne(name: string, others: string[], apiKey: string, fetchImpl: typeof fetch): Promise<CompetitorPricing> {
  const token = siteToken(name);
  let pool: Mention[] = [];
  let officialUrl: string | undefined;
  if (token.length >= 3) {
    const own = await tavilySearch(apiKey, `${name} pricing`, { onlyDomains: [`${token}.com`], rawContent: true }, fetchImpl);
    officialUrl = own.results.find((x) => isPricingPage(x.url, name))?.url;
    pool = officialMentions(own.results, name);
  }
  let fallbackUrl: string | undefined;
  if (pool.length === 0) {
    const web = await tavilySearch(apiKey, `${name} pricing plans price per month`, {}, fetchImpl);
    officialUrl ??= web.results.find((x) => isPricingPage(x.url, name))?.url;
    fallbackUrl = web.results[0]?.url;
    pool = [...officialMentions(web.results, name), ...thirdPartyMentions(web.results, name, others)];
    if (pool.some((m) => m.own)) pool = pool.filter((m) => m.own);
  }
  const best = [...pool].sort((a, b) => a.price - b.price)[0];
  if (!best) {
    return {
      name,
      plan: "No public monthly price found",
      monthlyPriceUsd: null,
      otherPricesUsd: [],
      source: officialUrl ?? fallbackUrl ?? "",
      official: Boolean(officialUrl),
    };
  }
  const otherPrices = [...new Set(pool.map((m) => m.price))].filter((p) => p !== best.price).sort((a, b) => a - b).slice(0, 5);
  return {
    name,
    plan: best.plan ?? "Lowest paid plan",
    monthlyPriceUsd: best.price,
    ...(best.billing ? { billing: best.billing } : {}),
    otherPricesUsd: otherPrices,
    source: best.url,
    official: best.own,
    evidence: best.snippet,
  };
}

export async function researchCompetitors(names: string[], apiKey: string, fetchImpl: typeof fetch = researchFetch()): Promise<ResearchResult> {
  const list = names.slice(0, 5);
  const competitors = await Promise.all(list.map((n) => researchOne(n, list, apiKey, fetchImpl)));
  return {
    provider: "tavily",
    retrieved: new Date().toISOString().slice(0, 10),
    note: "Live web search (Tavily) made by the Qorax gateway, preferring each company's own pricing page. Prices are as published on the sources; check them before quoting.",
    competitors,
  };
}
