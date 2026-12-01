import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { qoreNetwork } from "@qorax/core";
import { securityRoutes, sentinelService } from "./endpoint.ts";
import { alertNew } from "./report.ts";
import type { SentinelConfig } from "./collect.ts";
import type { SentinelReport } from "./types.ts";

const cfg = { net: qoreNetwork({}), escrow: "0x1Ef2aB130d4E50C80C510C2c3a9485f6896569C0" } as SentinelConfig;
const fake = (n: number): SentinelReport =>
  ({
    version: 1,
    generatedAt: `scan ${n}`,
    network: { chainId: "qorechain-diana" },
    findings: [
      { id: `receipts:x${n}`, severity: "high", area: "receipts", title: `finding ${n}`, detail: "", evidence: [] },
      { id: "gateway:refused", severity: "low", area: "gateway", title: "refusals", detail: "", evidence: [] },
    ],
  }) as unknown as SentinelReport;

describe("sentinel endpoint", () => {
  it("caches a report, shares one scan between concurrent callers, and limits forced rescans", async () => {
    let scans = 0;
    let t = 0;
    const svc = sentinelService(() => cfg, {
      ttlMs: 60_000,
      minFreshMs: 30_000,
      now: () => t,
      run: async () => {
        scans++;
        await new Promise((r) => setTimeout(r, 20));
        return fake(scans);
      },
    });
    const [a, b] = await Promise.all([svc.report(), svc.report()]);
    assert.equal(scans, 1, "concurrent requests share one scan");
    assert.equal(a.report, b.report);
    t = 10_000;
    assert.equal((await svc.report()).cached, true);
    assert.equal((await svc.report({ fresh: true })).cached, true, "fresh is ignored within 30 s");
    t = 31_000;
    assert.equal((await svc.report({ fresh: true })).cached, false);
    assert.equal(scans, 2);
    t = 200_000;
    await svc.report();
    assert.equal(scans, 3, "the cache expires after the TTL");
  });

  it("serves GET /sentinel and validates the revoke-grant route", async () => {
    const app = securityRoutes({ service: sentinelService(() => cfg, { run: async () => fake(1) }) });
    const r = await app.request("/sentinel");
    assert.equal(r.status, 200);
    const body = (await r.json()) as { generatedAt: string; cache: { hit: boolean } };
    assert.equal(body.generatedAt, "scan 1");
    assert.equal(body.cache.hit, false);
    const post = (b: unknown) => app.request("/security/revoke-grant", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    assert.equal((await post({ grantHash: "nope" })).status, 400);
    assert.equal((await post({ grantHash: `0x${"11".repeat(32)}` })).status, 501, "no revoker configured");
    const withRevoker = securityRoutes({ service: sentinelService(() => cfg, { run: async () => fake(1) }), revokeGrant: async () => ({ url: "https://explore.qore.network/tx/0x1" }) });
    const ok = await withRevoker.request("/security/revoke-grant", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grantHash: `0x${"11".repeat(32)}` }) });
    assert.equal(ok.status, 200);
  });

  it("alerts each serious finding once, to an https webhook only", async () => {
    const sent = new Set<string>();
    const posts: string[] = [];
    const fetchSpy = (async (_u: unknown, init?: RequestInit) => {
      posts.push(String(init?.body));
      return new Response("ok");
    }) as typeof fetch;
    const url = new URL("https://hooks.example/abc");
    const first = await alertNew(fake(1), sent, { url, fetch: fetchSpy });
    assert.equal(first.length, 1, "only the high finding, not the low one");
    const again = await alertNew(fake(1), sent, { url, fetch: fetchSpy });
    assert.equal(again.length, 0);
    assert.equal(posts.length, 1);
    assert.match(posts[0]!, /finding 1/);
    const { webhookUrl } = await import("./report.ts");
    assert.throws(() => webhookUrl({ SENTINEL_WEBHOOK_URL: "http://plain.example" }), /https/);
    assert.equal(webhookUrl({}), undefined);
  });
});
