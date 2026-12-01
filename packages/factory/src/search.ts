/**
 * Step 1: before generating anything, look for a capability that already does the job.
 * A plain keyword match over id, title and description; good enough to stop the factory
 * from duplicating research.competitors or a generated tool published earlier.
 */
import type { CapabilityMatch } from "./types.ts";

export interface CatalogItem {
  capabilityId: string;
  version: string;
  title: string;
  description: string;
  priceQor: string;
  source: string;
}

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "our", "my", "your", "a", "an", "of", "to", "in", "on", "tool", "need", "want", "please", "some", "each", "per"]);

/** Lowercase word stems: "Prices"/"pricing" -> "pric". */
export function stems(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 2 && !STOP.has(w))
        .map((w) => w.replace(/(ations?|ings?|ers?|ies|es|s|ed|e)$/, "").slice(0, 6))
        .filter((w) => w.length > 2),
    ),
  ];
}

/** Capabilities ranked by how much of the need they cover (score 0..1). */
export function searchCapabilities(need: string, catalog: CatalogItem[], limit = 5): CapabilityMatch[] {
  const want = stems(need);
  if (!want.length) return [];
  return catalog
    .map((c) => {
      const hay = new Set(stems(`${c.capabilityId.replace(/[.-]/g, " ")} ${c.title} ${c.description}`));
      const hit = want.filter((w) => hay.has(w)).length;
      return { ...c, score: Math.round((hit / want.length) * 100) / 100 };
    })
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || a.capabilityId.localeCompare(b.capabilityId))
    .slice(0, limit);
}

/** Score at or above which an existing capability is taken to fit the need. */
export const FIT_THRESHOLD = 0.6;
