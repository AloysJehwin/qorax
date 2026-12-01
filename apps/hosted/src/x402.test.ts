import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { qoreNetwork, type MarketReader } from "@qorax/core";
import { createHostedApp } from "./app.ts";
import type { HostedContext } from "./context.ts";
import { isPublicX402Path } from "./x402.ts";
import { marketOptionsFor, marketRoutes } from "../../control/src/market.ts";

describe("hosted x402 routes", () => {
  it("are public for paid calls, but anchoring needs the access code", async () => {
    assert.ok(isPublicX402Path("/api/x402/research.competitors"));
    assert.ok(!isPublicX402Path("/api/x402/anchor"));
    assert.ok(!isPublicX402Path("/api/tasks"));

    // A paid call is forwarded to the in-process gateway with its X-PAYMENT header, and the
    // gateway's X-PAYMENT-RESPONSE comes back; no access code is involved.
    const seen: { url: string; payment: string | null; body: string }[] = [];
    const gatewayFetch = (async (u: string | URL | Request, i?: RequestInit) => {
      seen.push({ url: String(u), payment: new Headers(i?.headers).get("x-payment"), body: String(i?.body) });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json", "x-payment-response": "eyJzdWNjZXNzIjp0cnVlfQ==" } });
    }) as typeof fetch;
    const ctx = async () => ({ accessCode: "judges-only", gatewayUrl: "http://gateway.internal", gatewayFetch }) as unknown as HostedContext;
    const app = createHostedApp(ctx, { allowedOrigins: [] });
    const res = await app.request("/api/x402/docs.outline", { method: "POST", body: '{"findings":["a"]}', headers: { "content-type": "application/json", "x-payment": "abc" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-payment-response"), "eyJzdWNjZXNzIjp0cnVlfQ==");
    assert.deepEqual(seen, [{ url: "http://gateway.internal/x402/docs.outline", payment: "abc", body: '{"findings":["a"]}' }]);

    const anchor = await app.request("/api/x402/anchor", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    assert.equal(anchor.status, 401);
  });
});

describe("GET /api/market", () => {
  const net = qoreNetwork({ QORE_NETWORK: "testnet" } as NodeJS.ProcessEnv);
  const addresses = {
    agentRegistry: "0x00000000000000000000000000000000000000a1",
    capabilityRegistry: "0x00000000000000000000000000000000000000a2",
    policyManager: "0x00000000000000000000000000000000000000a3",
    receiptRegistry: "0x00000000000000000000000000000000000000a4",
    deliverableRegistry: "0x00000000000000000000000000000000000000a5",
  } as const;

  it("serves the snapshot, caches it and reports a chain failure as 502", async () => {
    let reads = 0;
    let fail = false;
    const reader: MarketReader = {
      addresses,
      listCapabilities: async () => {
        reads++;
        if (fail) throw new Error("rpc down");
        return [];
      },
      getIdentity: async () => null,
      reputationOf: async () => ({ count: 0n, averageScore: 0n }),
      isPinned: async () => true,
      verifyManifestOnChain: async () => ({ ok: true, versionKey: "0x00", checks: [] }),
    };
    const app = marketRoutes(() => ({ net, reader, options: () => marketOptionsFor([]) }), { cacheMs: 60_000 });
    const a = await app.request("/market");
    assert.equal(a.status, 200);
    const snap = (await a.json()) as { source: string; registries: typeof addresses; capabilities: unknown[] };
    assert.equal(snap.source, "chain");
    assert.deepEqual(snap.registries, addresses);
    await app.request("/market");
    assert.equal(reads, 1, "cached");

    fail = true;
    const down = marketRoutes(() => ({ net, reader }), { cacheMs: 0 });
    const r = await down.request("/market");
    assert.equal(r.status, 502);
    assert.match(((await r.json()) as { reason: string }).reason, /rpc down/);
  });
});
