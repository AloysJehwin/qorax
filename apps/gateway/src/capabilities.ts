/** Tools the gateway brokers. Agents see these manifests; they never see provider credentials. */
export interface CapabilityManifest {
  id: string;
  version: string;
  title: string;
  description: string;
  /** Price per call in uqor (1 QOR = 1,000,000 uqor). */
  priceUqor: string;
  /**
   * The only hosts the gateway may contact for this capability. Enforced on every
   * outbound request by the egress guard (egress.ts), and part of each credential's scope.
   */
  allowedDestinations: string[];
  /** Offered at POST /x402/<id>, paid per call (see x402.ts). */
  x402: boolean;
}

/**
 * Stand-in for a paid tool provider that runs inside the gateway (docs.outline, and the
 * research sample data when no search key is set). Never fetched: its "host" exists only
 * so the provider's key is scoped like any other credential.
 */
export const SAMPLE_PROVIDER_HOST = "docs-provider";
export const SAMPLE_PROVIDER_URL = `https://${SAMPLE_PROVIDER_HOST}/v1`;

export const CAPABILITIES: CapabilityManifest[] = [
  {
    id: "research.competitors",
    version: "1.0.0",
    title: "Competitor pricing research",
    description: "Live web search for named competitors' public pricing, with sources (Tavily, metered, paid per call).",
    priceUqor: "500000",
    allowedDestinations: ["api.tavily.com"],
    x402: true,
  },
  {
    id: "docs.outline",
    version: "1.0.0",
    title: "Presentation outline",
    description: "Turns structured findings into a slide outline.",
    priceUqor: "250000",
    allowedDestinations: [SAMPLE_PROVIDER_HOST],
    x402: true,
  },
  {
    id: "model.claude",
    version: "1.0.0",
    title: "Claude reasoning (Opus 5.5)",
    description: "One model turn for the agent's planner, made with the gateway's API key.",
    priceUqor: "100000",
    allowedDestinations: ["api.anthropic.com"],
    // Not sold per call to strangers: each turn spends the operator's model budget.
    x402: false,
  },
  {
    // Same fields as DATA_ANALYZE_MANIFEST in @qorax/sandbox (a test checks they agree).
    id: "data.analyze",
    version: "1.0.0",
    title: "Spreadsheet analysis (sandboxed Python)",
    description:
      "Profiles a CSV or XLSX file and computes grouped metrics and charts, or runs analyst Python limited to an import allowlist, in an isolated sandbox with no network. Returns statistics and tables, never the raw rows beyond a 5-row sample.",
    priceUqor: "250000",
    // Runs in the isolated runtime with no network: the gateway contacts no host for it.
    allowedDestinations: [],
    // Not sold per call: each call starts a sandbox on the operator's machine or Vercel team.
    x402: false,
  },
];

export const capabilityById = (id: string): CapabilityManifest | undefined => CAPABILITIES.find((c) => c.id === id);

/** The manifest of a capability that must exist (internal callers). */
export function capability(id: string): CapabilityManifest {
  const c = capabilityById(id);
  if (!c) throw new Error(`unknown capability "${id}"`);
  return c;
}
