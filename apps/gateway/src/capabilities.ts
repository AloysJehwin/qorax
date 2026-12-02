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
    // The cheapest paid call: a heartbeat the gateway answers itself. It exists to carry
    // micro-payment load (x402 over the QoreAgent L2, docs/l2.md).
    id: "demo.tick",
    version: "1.0.0",
    title: "Heartbeat tick",
    description: "A 0.001 QOR heartbeat: the gateway's clock and a counter. For load-testing micro-payments.",
    priceUqor: "1000",
    allowedDestinations: [],
    x402: true,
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
  {
    // Liquidity Guardian (defi.ts): the gateway is the QoreOracle provider identity.
    id: "oracle.price",
    version: "1.0.0",
    title: "ETH/USD price tick, post-quantum signed",
    description:
      "Median ETH/USD of live public tickers (Coinbase, Kraken, Bitstamp), returned as a QoreOracle report signed with the gateway's ML-DSA-87 key in the contract's exact encoding: any contract can verify it with pqcVerify.",
    priceUqor: "2000",
    allowedDestinations: ["api.coinbase.com", "api.kraken.com", "www.bitstamp.net"],
    x402: true,
  },
  {
    id: "pool.snapshot",
    version: "1.0.0",
    title: "QoreAMM liquidity snapshot, signed",
    description:
      "Reserves, spot price, depth at several sizes and recent Sync and Swap events of the qETH/qUSD pool (testnet test tokens) on QoreChain, read from the chain and signed with the gateway's ML-DSA-87 key.",
    priceUqor: "2000",
    allowedDestinations: ["evm-testnet.qore.host"],
    x402: true,
  },
];

export const capabilityById = (id: string): CapabilityManifest | undefined => CAPABILITIES.find((c) => c.id === id);

/** The manifest of a capability that must exist (internal callers). */
export function capability(id: string): CapabilityManifest {
  const c = capabilityById(id);
  if (!c) throw new Error(`unknown capability "${id}"`);
  return c;
}
