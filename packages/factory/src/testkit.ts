/**
 * Test helpers: fake sandboxes, a fake chain, and a stand-in for the registry. Nothing here
 * talks to QoreChain or starts a container.
 */
import { canonicalJson, manifestHash, sha256Hex, type CapabilityManifest, type CapabilityVersionRecord } from "@qorax/core";
import { MemoryStore } from "@qorax/store";
import type { Hex } from "viem";
import { bundleBytes } from "./bundle.ts";
import type { FactoryChain, PublishedCapability } from "./chain.ts";
import { MAX_OUTPUT_BYTES, type SandboxLike } from "./quarantine.ts";
import type { CatalogItem } from "./search.ts";
import type { PublicationRecord } from "./types.ts";
import type { StepCatalogItem } from "./workflow.ts";

/**
 * A "sandbox" that runs a JavaScript stand-in for the tool instead of Python. Good for
 * testing the pipeline's logic; the Docker tests run the real Python.
 */
export function fakeSandbox(tool: (input: Record<string, unknown>) => unknown, o: { rejected?: string[] } = {}): SandboxLike & { runs: number } {
  const s = {
    runs: 0,
    async run(req: Parameters<SandboxLike["run"]>[0]) {
      s.runs++;
      const job = JSON.parse(new TextDecoder().decode(req.files!["job.json"]!)) as { cases: Record<string, unknown>[] };
      const out = o.rejected
        ? { ok: false, rejected: o.rejected }
        : {
            ok: true,
            results: job.cases.map((c) => {
              try {
                const v = tool(c);
                if (JSON.stringify(v).length > MAX_OUTPUT_BYTES) throw new Error("too big");
                return { ok: true, output: v };
              } catch (e) {
                return { ok: false, error: `ValueError: ${(e as Error).message}` };
              }
            }),
          };
      return { stdout: "", stderr: "", exitCode: 0, outputs: { "result.json": new TextEncoder().encode(JSON.stringify(out)) }, durationMs: 5, backend: "docker" as const, isolation: "fake sandbox (test)", timedOut: false };
    },
  };
  return s;
}

/** The pricing-comparison template, in JavaScript (mirrors templates.ts). */
export function pricingJs(input: Record<string, unknown>) {
  const items = input.items as { name: string; price: number; period?: string; perSeat?: boolean }[];
  const seats = Number(input.seats ?? 1);
  if (!items.length) throw new Error("give at least one item");
  const rows = items.map((it) => {
    if (it.price < 0) throw new Error("price must be a finite, non-negative number");
    let p = it.price;
    if ((it.period ?? "month") === "year") p /= 12;
    else if ((it.period ?? "month") !== "month") throw new Error("period must be month or year");
    if (it.perSeat ?? true) p *= seats;
    return { name: it.name, monthlyTotal: Math.round(p * 100) / 100, annualTotal: Math.round(p * 1200) / 100, rank: 0 };
  });
  rows.sort((a, b) => a.monthlyTotal - b.monthlyTotal || a.name.localeCompare(b.name));
  rows.forEach((r, i) => (r.rank = i + 1));
  const t = rows.map((r) => r.monthlyTotal);
  const mid = Math.floor(t.length / 2);
  const median = t.length % 2 ? t[mid]! : (t[mid - 1]! + t[mid]!) / 2;
  const low = rows[0]!.monthlyTotal;
  const spread = low === 0 ? 0 : ((rows[rows.length - 1]!.monthlyTotal - low) / low) * 100;
  return { seats, rows, cheapest: rows[0]!.name, priciest: rows[rows.length - 1]!.name, medianMonthly: median, spreadPercent: Math.round(spread * 10) / 10 };
}

/** An in-memory CapabilityRegistry: versions, latest pointers, revocation, isPinned. */
export class FakeRegistry {
  readonly versions = new Map<string, CapabilityVersionRecord>();
  readonly latest = new Map<string, string>();
  providerLive = true;

  publish(m: CapabilityManifest): CapabilityVersionRecord {
    // The real registry stores the canonical JSON; manifestHash() hashes exactly those bytes.
    const canonical = canonicalJson(m);
    const rec: CapabilityVersionRecord = {
      capabilityId: m.capabilityId,
      version: m.version,
      versionKey: sha256Hex(`${m.capabilityId}@${m.version}`),
      manifestHash: manifestHash(m),
      x402TermsHash: sha256Hex("terms"),
      priceWei: 0n,
      providerAgentId: 2n,
      providerId: m.providerId,
      publishedAt: 1,
      status: "active",
      manifestJson: canonical,
      manifest: JSON.parse(canonical) as CapabilityManifest,
    };
    this.versions.set(`${m.capabilityId}@${m.version}`, rec);
    this.latest.set(m.capabilityId, m.version);
    return rec;
  }

  revoke(id: string, version: string) {
    const r = this.versions.get(`${id}@${version}`)!;
    r.status = "revoked";
    if (this.latest.get(id) === version) this.latest.delete(id);
  }

  getVersion = async (id: string, version: string) => this.versions.get(`${id}@${version}`) ?? null;
  latestVersion = async (id: string) => {
    const v = this.latest.get(id);
    return v ? (this.versions.get(`${id}@${v}`) ?? null) : null;
  };
  isPinned = async (id: string, version: string, mh: Hex) => {
    const r = this.versions.get(`${id}@${version}`);
    return Boolean(r && r.manifestHash === mh && r.status !== "revoked" && this.providerLive);
  };
}

/** A FactoryChain in memory, backed by FakeRegistry and a bundle map. */
export function fakeChain(o: { providerId: string; creator?: `0x${string}`; builtins?: (CatalogItem & StepCatalogItem)[] }) {
  const registry = new FakeRegistry();
  const bundles = new Map<string, Uint8Array>();
  const calls: string[] = [];
  const chain: FactoryChain & { registry: FakeRegistry; bundles: Map<string, Uint8Array>; calls: string[] } = {
    registry,
    bundles,
    calls,
    providerId: o.providerId,
    creator: o.creator ?? "0x1111111111111111111111111111111111111111",
    async versionsOf(id) {
      return [...registry.versions.values()].filter((v) => v.capabilityId === id).map((v) => v.version);
    },
    async publish(m, bytes, onStep) {
      calls.push(`publish ${m.capabilityId}@${m.version}`);
      if (registry.versions.has(`${m.capabilityId}@${m.version}`)) throw new Error("VersionAlreadyPublished()");
      if (sha256Hex(bytes) !== m.artifactHash) throw new Error("bundle bytes do not match");
      bundles.set(m.artifactHash, bytes);
      registry.publish(m);
      onStep?.("published (fake chain)");
      const rec: PublicationRecord = {
        manifest: m,
        manifestHash: manifestHash(m),
        manifestSignature: "0x01",
        versionKey: sha256Hex(`${m.capabilityId}@${m.version}`),
        providerAgentId: "2",
        bundleStorage: "chain",
        publishTx: `https://explore.example/tx/${m.capabilityId}@${m.version}`,
        gasUsed: "1",
        verified: true,
        verifyChecks: [],
        at: new Date(0).toISOString(),
      };
      return rec;
    },
    async revoke(id, version) {
      calls.push(`revoke ${id}@${version}`);
      registry.revoke(id, version);
      return { url: `https://explore.example/tx/revoke-${id}@${version}` };
    },
    async setLatest(id, version) {
      calls.push(`setLatest ${id}@${version}`);
      registry.latest.set(id, version);
      return { url: `https://explore.example/tx/latest-${id}@${version}` };
    },
    async listPublished(): Promise<PublishedCapability[]> {
      return [];
    },
    async catalog() {
      return o.builtins ?? [];
    },
  };
  return chain;
}

export const BUILTINS: (CatalogItem & StepCatalogItem)[] = [
  { capabilityId: "research.competitors", version: "1.0.0", title: "Competitor pricing research", description: "Live web search for named competitors' public pricing, with sources.", priceQor: "0.5", source: "on-chain", requiredPermissions: ["web.search"], allowedDestinations: ["api.tavily.com"] },
  { capabilityId: "docs.outline", version: "1.0.0", title: "Presentation outline", description: "Turns structured findings into a slide outline.", priceQor: "0.25", source: "on-chain", requiredPermissions: ["docs.format"], allowedDestinations: ["docs-provider"] },
  { capabilityId: "model.claude", version: "1.0.0", title: "Claude reasoning", description: "One model turn for the agent's planner.", priceQor: "0.1", source: "on-chain", requiredPermissions: ["model.invoke"], allowedDestinations: ["api.anthropic.com"] },
];

export const memoryStore = () => new MemoryStore();
export { bundleBytes };
