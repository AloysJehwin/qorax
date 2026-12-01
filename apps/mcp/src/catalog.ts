/**
 * Where capabilities come from. Two sources behind one interface:
 *   - the on-chain CapabilityRegistry (ERC-8004 style, provider-signed manifests with x402
 *     terms): the default, at the addresses built into @qorax/core (env overrides them);
 *   - the gateway's own list, used when the chain can't be read (or CAPABILITY_CATALOG=gateway).
 *
 * On-chain entries are the latest usable version of each capability, and only those whose
 * stored manifest passes verifyManifestOnChain (hash, price, x402 terms, live provider whose
 * ML-DSA-87 key is the one it registered).
 */
import { manifestHash, qoreNetwork, registryAddresses, registryClient, type CapabilityManifest, type QoreNetwork, type RegistryAddresses } from "@qorax/core";

export type { CapabilityManifest };

/** What search and inspect return: bounded metadata, never code or secrets. */
export interface CatalogEntry {
  capabilityId: string;
  version: string;
  title: string;
  description: string;
  /** Price per call, QOR (decimal string). */
  priceQor: string;
  /** Price per call, uqor; what proposals and grants use. */
  priceUqor: string;
  allowedDestinations: string[];
  requiredPermissions: string[];
  providerId: string;
  signatureAlgorithm: "ML-DSA-87";
  /** "gateway": the gateway's built-in list (not registered on chain). "on-chain": the CapabilityRegistry. */
  source: "gateway" | "on-chain";
  /** Present for on-chain entries only; the gateway list has no registered manifest. */
  manifest?: CapabilityManifest;
  /** sha-256 of the manifest, as CapabilityRegistry anchors it (on-chain entries). */
  manifestHash?: string;
  /** Passed verifyManifestOnChain when listed (on-chain entries). */
  verified?: boolean;
  /** The CapabilityRegistry it was read from (on-chain entries). */
  registry?: string;
  /** False when the capability cannot run here (e.g. Claude without a model key). */
  available: boolean;
  unavailableReason?: string;
}

export interface CatalogSource {
  /** Where the last list came from (a fallback source reports the one it used). */
  readonly kind: "gateway" | "on-chain";
  /** Why the last list did not come from where it should have, if so. */
  readonly note?: string;
  list(): Promise<CatalogEntry[]>;
}

/** The gateway's own capability list (apps/gateway/src/capabilities.ts or GET /v1/capabilities). */
export interface GatewayCapability {
  id: string;
  version?: string;
  title: string;
  description: string;
  priceUqor: string;
  destinations?: string[];
}

export const uqorToQor = (uqor: string | bigint): string => {
  const v = BigInt(uqor);
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
};

export const qorToUqorStr = (qor: string): string => {
  const [w = "0", f = ""] = qor.split(".");
  return (BigInt(w) * 1_000_000n + BigInt((f + "000000").slice(0, 6))).toString();
};

export function gatewayCatalog(
  load: () => Promise<GatewayCapability[]> | GatewayCapability[],
  o: { providerId: string; unavailable?: (id: string) => string | undefined },
): CatalogSource {
  return {
    kind: "gateway",
    async list() {
      return (await load()).map((c) => {
        const reason = o.unavailable?.(c.id);
        return {
          capabilityId: c.id,
          version: c.version ?? "1.0.0",
          title: c.title,
          description: c.description,
          priceQor: uqorToQor(c.priceUqor),
          priceUqor: c.priceUqor,
          allowedDestinations: c.destinations ?? [],
          requiredPermissions: (c.destinations ?? []).map((d) => `egress:${d}`),
          providerId: o.providerId,
          signatureAlgorithm: "ML-DSA-87" as const,
          source: "gateway" as const,
          available: !reason,
          ...(reason ? { unavailableReason: reason } : {}),
        };
      });
    },
  };
}

/** The part of the registry client (RegistryClient in @qorax/core) the catalog needs. */
export interface CapabilityRegistryReader {
  listManifests(o?: { all?: boolean; verify?: boolean }): Promise<CapabilityManifest[]>;
}

export interface OnChainCatalogOptions {
  unavailable?: (id: string) => string | undefined;
  /** Title and description for ids the local gateway knows: the chain stores neither. */
  describe?: (id: string) => { title: string; description: string } | undefined;
  /** The qor1 address of the gateway tasks run through: other providers' entries are listed but not runnable here. */
  providerId?: string | (() => string | undefined);
  /** The registry address, shown with each entry. */
  registry?: string;
  /** Keep only manifests that pass verifyManifestOnChain (default true). */
  verify?: boolean;
  /** How long one chain read is reused (default 60 s). */
  cacheMs?: number;
}

export function onChainCatalog(reader: CapabilityRegistryReader, o: OnChainCatalogOptions = {}): CatalogSource {
  let cached: { at: number; manifests: Promise<CapabilityManifest[]> } | undefined;
  const ttl = o.cacheMs ?? 60_000;
  const manifests = () => {
    if (!cached || Date.now() - cached.at > ttl) {
      const entry = { at: Date.now(), manifests: reader.listManifests({ verify: o.verify ?? true }) };
      cached = entry;
      entry.manifests.catch(() => {
        if (cached === entry) cached = undefined;
      });
    }
    return cached.manifests;
  };
  return {
    kind: "on-chain",
    async list() {
      return (await manifests()).map((m) => {
        const ours = typeof o.providerId === "function" ? o.providerId() : o.providerId;
        const foreign = ours && m.providerId !== ours;
        const reason = foreign ? `published by another provider (${m.providerId}); tasks here run only through this backend's gateway` : o.unavailable?.(m.capabilityId);
        const priceQor = m.pricing.amount;
        const info = o.describe?.(m.capabilityId);
        return {
          capabilityId: m.capabilityId,
          version: m.version,
          title: info?.title ?? m.capabilityId,
          description: info?.description ?? "",
          priceQor,
          priceUqor: qorToUqorStr(priceQor),
          allowedDestinations: m.allowedDestinations,
          requiredPermissions: m.requiredPermissions,
          providerId: m.providerId,
          signatureAlgorithm: "ML-DSA-87" as const,
          source: "on-chain" as const,
          manifest: m,
          manifestHash: manifestHash(m),
          verified: o.verify ?? true,
          ...(o.registry ? { registry: o.registry } : {}),
          available: !reason,
          ...(reason ? { unavailableReason: reason } : {}),
        };
      });
    },
  };
}

/**
 * `primary` (the chain), or `fallback` (the gateway's list) when the primary fails or takes
 * longer than `timeoutMs`. `kind` and `note` say which one answered last.
 */
export function withFallback(primary: CatalogSource, fallback: CatalogSource, o: { timeoutMs?: number } = {}): CatalogSource {
  let kind: CatalogSource["kind"] = primary.kind;
  let note: string | undefined;
  return {
    get kind() {
      return kind;
    },
    get note() {
      return note;
    },
    async list() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer in ${o.timeoutMs ?? 15_000} ms`)), o.timeoutMs ?? 15_000);
        });
        const entries = await Promise.race([primary.list(), timeout]);
        kind = primary.kind;
        note = undefined;
        return entries;
      } catch (e) {
        kind = fallback.kind;
        note = `the on-chain CapabilityRegistry could not be read (${e instanceof Error ? e.message : String(e)}); showing the gateway's own list, which has no signed manifests`;
        return fallback.list();
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

export interface CatalogFromEnvOptions extends Omit<OnChainCatalogOptions, "registry"> {
  /** Default qoreNetwork(env). */
  net?: QoreNetwork;
  timeoutMs?: number;
}

/**
 * The catalog: CapabilityRegistry on chain by default (built-in testnet addresses, or
 * CAPABILITY_REGISTRY_ADDRESS), falling back to the gateway list when the chain can't be
 * read. CAPABILITY_CATALOG=gateway uses the gateway list only. `makeReader` replaces the
 * viem client (tests).
 */
export function catalogFromEnv(
  env: NodeJS.ProcessEnv,
  fallback: CatalogSource,
  makeReader?: (address: `0x${string}`, addresses: RegistryAddresses) => CapabilityRegistryReader,
  o: CatalogFromEnvOptions = {},
): { catalog: CatalogSource; note?: string } {
  if (/^gateway$/i.test(env.CAPABILITY_CATALOG?.trim() ?? "")) return { catalog: fallback, note: "CAPABILITY_CATALOG=gateway: the gateway's own list, not the on-chain registry" };
  const net = o.net ?? qoreNetwork(env);
  let addresses: RegistryAddresses;
  try {
    addresses = registryAddresses(net, env);
  } catch (e) {
    return { catalog: fallback, note: `no CapabilityRegistry for ${net.name} (${e instanceof Error ? e.message : String(e)}); using the gateway list` };
  }
  const reader = makeReader ? makeReader(addresses.capabilityRegistry, addresses) : registryClient(net, addresses);
  const onChain = onChainCatalog(reader, { ...o, registry: addresses.capabilityRegistry });
  return { catalog: withFallback(onChain, fallback, { timeoutMs: o.timeoutMs }) };
}

export interface SearchConstraints {
  maxPriceQor?: string;
  /** Only capabilities whose destinations are all in this list. */
  allowedDestinations?: string[];
  /** Only capabilities that need no permission outside this list. */
  allowedPermissions?: string[];
  includeUnavailable?: boolean;
  limit?: number;
}

/** Simple keyword ranking over id, title and description, then hard constraints. */
export function searchCatalog(entries: CatalogEntry[], query: string, c: SearchConstraints = {}): CatalogEntry[] {
  const words = query.toLowerCase().split(/[^a-z0-9.]+/).filter((w) => w.length > 1);
  const maxUqor = c.maxPriceQor ? BigInt(qorToUqorStr(c.maxPriceQor)) : undefined;
  return entries
    .filter((e) => c.includeUnavailable || e.available)
    .filter((e) => maxUqor === undefined || BigInt(e.priceUqor) <= maxUqor)
    .filter((e) => !c.allowedDestinations || e.allowedDestinations.every((d) => c.allowedDestinations!.includes(d)))
    .filter((e) => !c.allowedPermissions || e.requiredPermissions.every((p) => c.allowedPermissions!.includes(p)))
    .map((e) => {
      const hay = `${e.capabilityId} ${e.title} ${e.description}`.toLowerCase();
      const score = words.length === 0 ? 1 : words.reduce((s, w) => s + (hay.includes(w) ? 1 : 0), 0);
      return { e, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.e.capabilityId.localeCompare(b.e.capabilityId))
    .slice(0, Math.min(Math.max(c.limit ?? 10, 1), 20))
    .map((x) => x.e);
}
