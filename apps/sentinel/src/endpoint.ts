/**
 * GET  /sentinel                 the latest Sentinel report (cached; ?fresh=1 rescans, at most every 30 s)
 * POST /security/revoke-grant    {grantHash}: the owner revokes a PolicyManager grant
 *
 * Mounted by the local control API under /api and by the hosted function (whose POSTs need
 * the access code). Scans are stateless chain reads: one runs at a time, concurrent requests
 * share it, and the result is cached for `ttlMs`.
 */
import { Hono } from "hono";
import type { Hex } from "viem";
import { RegistryClient, openWindow, registryAddresses, txUrl, type QoreNetwork, type UnifiedAccount } from "@qorax/core";
import type { SentinelConfig } from "./collect.ts";
import { runSentinel } from "./scan.ts";
import type { SentinelReport } from "./types.ts";

export interface SentinelService {
  report(o?: { fresh?: boolean }): Promise<{ report: SentinelReport; cached: boolean; ageMs: number }>;
}

export function sentinelService(
  getConfig: () => Promise<SentinelConfig> | SentinelConfig,
  opts: { ttlMs?: number; minFreshMs?: number; run?: (cfg: SentinelConfig) => Promise<SentinelReport>; now?: () => number } = {},
): SentinelService {
  const ttl = opts.ttlMs ?? 60_000;
  const minFresh = opts.minFreshMs ?? 30_000;
  const run = opts.run ?? runSentinel;
  const now = opts.now ?? Date.now;
  let cached: { at: number; report: SentinelReport } | undefined;
  let inflight: Promise<SentinelReport> | undefined;
  return {
    async report(o = {}) {
      const t = now();
      if (cached && t - cached.at < (o.fresh ? minFresh : ttl)) return { report: cached.report, cached: true, ageMs: t - cached.at };
      inflight ??= (async () => run(await getConfig()))().finally(() => {
        inflight = undefined;
      });
      const report = await inflight;
      cached = { at: now(), report };
      return { report, cached: false, ageMs: 0 };
    },
  };
}

/** The owner revokes a grant: a one-transaction window scoped to PolicyManager, then revoke(). */
export function ownerGrantRevoker(net: QoreNetwork, owner: UnifiedAccount) {
  return async (grantHash: Hex): Promise<{ url: string; windowUrl: string }> => {
    const addresses = registryAddresses(net);
    const reg = new RegistryClient(net, addresses);
    const g = await reg.getGrant(grantHash);
    if (!g) throw new Error("PolicyManager has no such grant");
    if (g.revoked) throw new Error("the grant is already revoked");
    const w = await openWindow(net, owner, { blocks: 300, maxTxs: 1, allowedTargets: [addresses.policyManager], perTxGas: 200_000n });
    if (w.code !== 0) throw new Error(`the chain refused the owner's window: ${w.rawLog}`);
    const tx = await reg.revokeGrant(owner, grantHash);
    return { url: tx.url, windowUrl: txUrl(net, w.transactionHash) };
  };
}

const HASH = /^0x[0-9a-fA-F]{64}$/;

export function securityRoutes(deps: { service: SentinelService; revokeGrant?: (h: Hex) => Promise<{ url: string; windowUrl?: string }> }) {
  const app = new Hono();
  app.get("/sentinel", async (c) => {
    const r = await deps.service.report({ fresh: c.req.query("fresh") === "1" });
    c.header("cache-control", "no-store");
    return c.json({ ...r.report, cache: { hit: r.cached, ageMs: r.ageMs } });
  });
  app.post("/security/revoke-grant", async (c) => {
    const { grantHash } = (await c.req.json().catch(() => ({}))) as { grantHash?: string };
    if (!grantHash || !HASH.test(grantHash)) return c.json({ ok: false, reason: "grantHash must be a 32-byte hex hash" }, 400);
    if (!deps.revokeGrant) return c.json({ ok: false, reason: "revoking grants is not available on this backend" }, 501);
    try {
      return c.json({ ok: true, ...(await deps.revokeGrant(grantHash as Hex)) });
    } catch (e) {
      return c.json({ ok: false, reason: e instanceof Error ? e.message : String(e) }, 502);
    }
  });
  return app;
}
