/**
 * GET /api/market: the Explore screen's data (blueprint 5.3), read from the registries on
 * chain. Public and read-only on both backends (local control API and the hosted function):
 * everything in it is already public on chain. Cached briefly, since one snapshot is a few
 * dozen RPC reads.
 */
import { Hono } from "hono";
import { marketSnapshot, registryAddresses, registryClient, type MarketOptions, type MarketReader, type MarketSnapshot, type QoreNetwork } from "@qorax/core";

/** A capability as the local gateway lists it (GET /v1/capabilities or capabilities.ts). */
export interface ServedCapability {
  id: string;
  title: string;
  description: string;
  x402?: boolean;
}

/** Market options for a backend whose gateway serves `caps` as `gatewayQor`. */
export function marketOptionsFor(caps: ServedCapability[], gatewayQor?: string): MarketOptions {
  const byId = new Map(caps.map((c) => [c.id, c]));
  return {
    describe: (id) => {
      const c = byId.get(id);
      return c ? { title: c.title, description: c.description } : undefined;
    },
    ...(gatewayQor ? { gatewayQor } : {}),
    // Qore Connect and the granted /v1/invoke path serve everything the gateway lists;
    // x402 only what capabilities.ts marks as sold per call.
    served: (id) => {
      const c = byId.get(id);
      return c ? { MCP: true, HTTP: true, x402: Boolean(c.x402) } : undefined;
    },
  };
}

export interface MarketSource {
  net: QoreNetwork;
  reader?: MarketReader;
  options?: () => Promise<MarketOptions> | MarketOptions;
}

/** Mount with app.route("/api", marketRoutes(...)). */
export function marketRoutes(get: () => Promise<MarketSource> | MarketSource, o: { cacheMs?: number; env?: NodeJS.ProcessEnv } = {}) {
  const app = new Hono();
  const ttl = o.cacheMs ?? 60_000;
  let cached: { at: number; snap: Promise<MarketSnapshot> } | undefined;
  const build = async (): Promise<MarketSnapshot> => {
    const s = await get();
    const reader = s.reader ?? registryClient(s.net, registryAddresses(s.net, o.env ?? process.env));
    return marketSnapshot(reader, s.net, (await s.options?.()) ?? {});
  };
  app.get("/market", async (c) => {
    if (!cached || Date.now() - cached.at > ttl) {
      const entry = { at: Date.now(), snap: build() };
      cached = entry;
      entry.snap.catch(() => {
        if (cached === entry) cached = undefined;
      });
    }
    try {
      c.header("cache-control", "public, max-age=30");
      return c.json(await cached.snap);
    } catch (e) {
      return c.json({ ok: false, reason: `could not read the registries: ${e instanceof Error ? e.message : String(e)}` }, 502);
    }
  });
  return app;
}
