/** Tools the gateway brokers. Agents see these manifests; they never see provider credentials. */
export interface CapabilityManifest {
  id: string;
  version: string;
  title: string;
  description: string;
  /** Price per call in uqor (1 QOR = 1,000,000 uqor). */
  priceUqor: string;
  /** Where the gateway sends the request on the agent's behalf. */
  destinations: string[];
}

export const CAPABILITIES: CapabilityManifest[] = [
  {
    id: "research.competitors",
    version: "1.0.0",
    title: "Competitor pricing research",
    description: "Live web search for named competitors' public pricing, with sources (Tavily, metered, paid per call).",
    priceUqor: "500000",
    destinations: ["api.tavily.com"],
  },
  {
    id: "docs.outline",
    version: "1.0.0",
    title: "Presentation outline",
    description: "Turns structured findings into a slide outline.",
    priceUqor: "250000",
    destinations: ["docs-provider"],
  },
  {
    id: "model.claude",
    version: "1.0.0",
    title: "Claude reasoning (Opus 5.5)",
    description: "One model turn for the agent's planner, made with the gateway's API key.",
    priceUqor: "100000",
    destinations: ["api.anthropic.com"],
  },
];

export const capabilityById = (id: string): CapabilityManifest | undefined => CAPABILITIES.find((c) => c.id === id);
