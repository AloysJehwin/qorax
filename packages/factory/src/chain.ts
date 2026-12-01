/**
 * The factory on QoreChain: where bundles are stored, how a version is published, revoked
 * or rolled back, and how published factory capabilities are listed. Every transaction is
 * the owner's, sent through its own scoped EVM window (CapabilityRegistry and DeliverableData
 * only), simulated, estimated and sent with the estimate x1.3 (RegistryClient.send).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_ONCHAIN_SEALED_BYTES,
  canonicalBytes,
  fetchSealedFromChain,
  openWindow,
  postSealedData,
  qorAmountToWei,
  qorToUqor,
  sha256Hex,
  signEnvelope,
  txUrl,
  uqorToQorAmount,
  windowStatus,
  x402TermsHash,
  type CapabilityManifest,
  type QoreNetwork,
  type RegistryClient,
  type UnifiedAccount,
} from "@qorax/core";
import type { Store } from "@qorax/store";
import { getAddress, toHex, type Address, type Hex } from "viem";
import { toBase64 } from "./bundle.ts";
import { isFactoryManifest } from "./manifest.ts";
import { providerSign, type ProviderDeps, type ProviderSignature } from "./provider.ts";
import type { CatalogItem } from "./search.ts";
import type { CheckResult, PublicationRecord } from "./types.ts";
import type { StepCatalogItem } from "./workflow.ts";

/** DeliverableData deployments (docs/deliverables.md); DELIVERABLE_DATA_ADDRESS overrides. */
export const DELIVERABLE_DATA_DEPLOYMENTS: Partial<Record<string, Address>> = {
  testnet: "0x9a9d641e03bb98bd3fe78f64820a667b027ba606",
};

export function deliverableDataAddress(net: Pick<QoreNetwork, "name">, env: NodeJS.ProcessEnv = process.env): Address | undefined {
  const v = env.DELIVERABLE_DATA_ADDRESS?.trim() || DELIVERABLE_DATA_DEPLOYMENTS[net.name];
  return v && /^0x[0-9a-fA-F]{40}$/.test(v) ? getAddress(v) : undefined;
}

/* --------------------------------- bundles -------------------------------- */

/** Content-addressed bytes. get() returns what is stored, unchecked: callers verify the hash. */
export interface BundleStore {
  get(hash: Hex): Promise<Uint8Array | undefined>;
  put(bytes: Uint8Array): Promise<Hex>;
}

const hexName = (h: Hex) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error("not a sha-256 hash");
  return h.slice(2).toLowerCase();
};

/** A folder of <sha256 hex> files, shared by the control API and the gateway (FACTORY_BUNDLE_DIR). */
export function fsBundleStore(dir: string): BundleStore {
  return {
    async get(h) {
      const f = join(dir, hexName(h));
      return existsSync(f) ? new Uint8Array(readFileSync(f)) : undefined;
    },
    async put(bytes) {
      const h = sha256Hex(bytes);
      mkdirSync(dir, { recursive: true });
      const f = join(dir, hexName(h));
      if (!existsSync(f)) {
        const tmp = `${f}.${process.pid}.tmp`;
        writeFileSync(tmp, bytes);
        renameSync(tmp, f);
      }
      return h;
    },
  };
}

/** Bundles kept in an @qorax/store (blobs under factory/bundles/). */
export function storeBundleStore(store: Store): BundleStore {
  return {
    get: (h) => store.getBlob(`factory/bundles/${hexName(h)}`),
    async put(bytes) {
      const h = sha256Hex(bytes);
      await store.putBlob(`factory/bundles/${hexName(h)}`, bytes);
      return h;
    },
  };
}

/**
 * Fetch a bundle by artifact hash: DeliverableData on chain first (bytes there are keyed by
 * their own sha-256, so they can't be swapped), then the store. The executor checks the hash
 * again either way.
 */
export function bundleFetcher(net: QoreNetwork, o: { data?: Address; store?: BundleStore }) {
  return async (h: Hex): Promise<Uint8Array | undefined> => {
    if (o.data) {
      const onChain = await fetchSealedFromChain(net, o.data, h).catch(() => undefined);
      if (onChain) return onChain;
    }
    return o.store?.get(h);
  };
}

/* --------------------------------- signing -------------------------------- */

/** Asks the provider to review a manifest and its bundle and, if it agrees, to sign it. */
export type ProviderSigner = (manifest: CapabilityManifest, bytes: Uint8Array) => Promise<ProviderSignature>;

/** The provider is in this process (hosted: the gateway's account lives in the same function). */
export const localProviderSigner = (d: ProviderDeps): ProviderSigner => (m, bytes) => providerSign(d, m, bytes);

export class ProviderSignError extends Error {
  override name = "ProviderSignError";
  constructor(
    message: string,
    readonly checks: CheckResult[] = [],
  ) {
    super(message);
  }
}

/**
 * The provider is the local gateway process: the owner sends it an ML-DSA-87 envelope
 * (type factory-sign) with the manifest and the bundle; the gateway checks the owner's key
 * on chain, reviews the bundle itself and returns its signatures. The gateway's key never
 * leaves the gateway.
 */
export function httpProviderSigner(net: QoreNetwork, owner: UnifiedAccount, gatewayUrl: string, fetchImpl: typeof fetch = fetch): ProviderSigner {
  return async (manifest, bytes) => {
    const envelope = signEnvelope(owner, {
      chainId: net.chainId,
      to: "gateway",
      type: "factory-sign",
      taskId: `factory:${manifest.capabilityId}@${manifest.version}`,
      body: { manifest, bundle: toBase64(bytes) },
      ttlSeconds: 300,
    });
    const res = await fetchImpl(`${gatewayUrl}/v1/factory/sign`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(envelope) });
    const body = (await res.json().catch(() => ({}))) as Partial<ProviderSignature> & { ok?: boolean; reason?: string; checks?: CheckResult[] };
    if (!res.ok || !body.publishSignature || !body.manifestSignature) throw new ProviderSignError(body.reason ?? `the gateway answered HTTP ${res.status}`, body.checks ?? []);
    return body as ProviderSignature;
  };
}

/* ------------------------------ the factory chain ------------------------- */

export interface PublishedVersion {
  version: string;
  status: "active" | "deprecated" | "revoked";
  latest: boolean;
  manifestHash: Hex;
  artifactHash: Hex;
  runtimeProfile: string;
  priceQor: string;
  payTo: string;
  publishedAt: number;
  versionKey: Hex;
}

export interface PublishedCapability {
  capabilityId: string;
  kind: "tool" | "workflow";
  providerAgentId: string;
  latestVersion?: string;
  versions: PublishedVersion[];
}

export interface FactoryChain {
  /** The provider (gateway) qor1 the manifests name. */
  providerId: string;
  /** Who is paid (x402 payTo): the creator, i.e. the owner using Studio. */
  creator: Address;
  versionsOf(capabilityId: string): Promise<string[]>;
  publish(manifest: CapabilityManifest, bytes: Uint8Array, onStep?: (s: string) => void): Promise<PublicationRecord>;
  revoke(capabilityId: string, version: string, reason: string): Promise<{ url: string; windowUrl?: string }>;
  setLatest(capabilityId: string, version: string): Promise<{ url: string; windowUrl?: string }>;
  listPublished(): Promise<PublishedCapability[]>;
  /** Everything an agent could use: for search (step 1) and for pinning workflow steps. */
  catalog(): Promise<(CatalogItem & StepCatalogItem)[]>;
}

export interface LiveChainOptions {
  net: QoreNetwork;
  owner: UnifiedAccount;
  reg: RegistryClient;
  providerId: string;
  sign: ProviderSigner;
  data?: Address;
  store?: BundleStore;
  /** The gateway's built-in capabilities, for titles and descriptions. */
  builtins?: () => Promise<{ id: string; title: string; description: string }[]>;
  /** Wait between window polls (tests). */
  pollMs?: number;
}

/** Open (or reuse) the owner's window for these targets. Returns the window tx url when one was opened. */
export async function ensureOwnerWindow(net: QoreNetwork, owner: UnifiedAccount, targets: Address[], txs: number, pollMs = 3000): Promise<string | undefined> {
  const w = await windowStatus(net, owner.cosmos).catch(() => undefined);
  const allowed = new Set((w?.allowedTargets ?? []).map((t) => t.toLowerCase()));
  if (w?.live && BigInt(w.remainingTxs) >= BigInt(txs) && targets.every((t) => allowed.has(t.toLowerCase()))) return undefined;
  const r = await openWindow(net, owner, { blocks: 300, maxTxs: txs + 1, allowedTargets: targets, maxValueUqor: qorToUqor("2") });
  if (r.code !== 0) throw new Error(`the chain refused the owner's window: ${r.rawLog}`);
  for (let i = 0; i < 30; i++) {
    const s = await windowStatus(net, owner.cosmos).catch(() => undefined);
    if (s?.live) break;
    await new Promise((res) => setTimeout(res, pollMs));
  }
  return txUrl(net, r.transactionHash);
}

export function liveFactoryChain(o: LiveChainOptions): FactoryChain {
  const { net, owner, reg } = o;
  const creator = getAddress(owner.evm);
  const cap = reg.addresses.capabilityRegistry;

  // The registry is read with one view call per capability and version: keep the listing for
  // 15 s (one proposal reads it twice), and drop it after every write.
  let listing: { at: number; value: ReturnType<RegistryClient["listCapabilities"]> } | undefined;
  const capabilities = () => {
    if (!listing || Date.now() - listing.at > 15_000) {
      const value = reg.listCapabilities();
      listing = { at: Date.now(), value };
      value.catch(() => (listing = undefined));
    }
    return listing.value;
  };
  const changed = () => (listing = undefined);

  async function listPublished(): Promise<PublishedCapability[]> {
    const out: PublishedCapability[] = [];
    for (const c of await capabilities()) {
      const versions = c.versions.filter((v) => v.manifest && isFactoryManifest(v.manifest));
      if (!versions.length) continue;
      const latest = versions.find((v) => v.versionKey === c.latestVersionKey);
      out.push({
        capabilityId: c.capabilityId,
        kind: versions[0]!.manifest!.runtimeProfile === "workflow" ? "workflow" : "tool",
        providerAgentId: c.providerAgentId.toString(),
        ...(latest ? { latestVersion: latest.version } : {}),
        versions: versions.map((v) => ({
          version: v.version,
          status: v.status,
          latest: v.versionKey === c.latestVersionKey,
          manifestHash: v.manifestHash,
          artifactHash: v.manifest!.artifactHash,
          runtimeProfile: v.manifest!.runtimeProfile,
          priceQor: v.manifest!.pricing.amount,
          payTo: v.manifest!.x402.payTo,
          publishedAt: v.publishedAt,
          versionKey: v.versionKey,
        })),
      });
    }
    return out;
  }

  return {
    providerId: o.providerId,
    creator,

    async versionsOf(capabilityId) {
      const c = (await capabilities()).find((x) => x.capabilityId === capabilityId);
      return c ? c.versions.map((v) => v.version) : [];
    },

    async publish(m, bytes, onStep = () => {}) {
      onStep(`asking the provider ${o.providerId} to review and sign ${m.capabilityId}@${m.version}`);
      const sig = await o.sign(m, bytes);
      onStep(`provider signed (ML-DSA-87): ${sig.checks.filter((c) => c.ok).length}/${sig.checks.length} provider checks passed`);
      const onChain = Boolean(o.data) && bytes.length <= MAX_ONCHAIN_SEALED_BYTES;
      const targets = onChain ? [cap, o.data!] : [cap];
      const windowTx = await ensureOwnerWindow(net, owner, targets, targets.length, o.pollMs);
      if (windowTx) onStep(`owner window opened: ${targets.length === 2 ? "CapabilityRegistry and DeliverableData" : "CapabilityRegistry"} only`);
      await o.store?.put(bytes);
      let bundleTx: string | undefined;
      if (onChain) {
        const posted = await postSealedData(net, owner, o.data!, bytes);
        if (posted.sealedHash.toLowerCase() !== m.artifactHash.toLowerCase()) throw new Error("DeliverableData keyed the bundle under another hash");
        if (posted.txHash) bundleTx = txUrl(net, posted.txHash);
        onStep(posted.alreadyPosted ? "bundle already on chain (DeliverableData)" : `bundle posted on chain (DeliverableData, ${bytes.length} bytes)`);
      }
      const input = {
        capabilityId: m.capabilityId,
        version: m.version,
        providerAgentId: BigInt(sig.providerAgentId),
        priceWei: qorAmountToWei(m.pricing.amount),
        x402TermsHash: x402TermsHash(m.x402),
        manifest: toHex(canonicalBytes(m)),
      };
      const tx = await reg.send(owner, reg.publishCall(input, sig.publishSignature));
      changed();
      onStep(`published in CapabilityRegistry (${tx.gasUsed} gas)`);
      const v = await reg.verifyManifestOnChain(m, { signature: sig.manifestSignature });
      return {
        manifest: m,
        manifestHash: sig.manifestHash,
        manifestSignature: sig.manifestSignature,
        versionKey: sig.versionKey,
        providerAgentId: sig.providerAgentId,
        bundleStorage: onChain ? "chain" : "store",
        ...(bundleTx ? { bundleTx } : {}),
        ...(windowTx ? { windowTx } : {}),
        publishTx: tx.url,
        gasUsed: tx.gasUsed.toString(),
        verified: v.ok,
        verifyChecks: v.checks,
        at: new Date().toISOString(),
      };
    },

    async revoke(capabilityId, version, reason) {
      const windowUrl = await ensureOwnerWindow(net, owner, [cap], 1, o.pollMs);
      const tx = await reg.revokeVersion(owner, capabilityId, version, reason.slice(0, 200));
      changed();
      return { url: tx.url, ...(windowUrl ? { windowUrl } : {}) };
    },

    async setLatest(capabilityId, version) {
      const windowUrl = await ensureOwnerWindow(net, owner, [cap], 1, o.pollMs);
      const tx = await reg.setLatestVersion(owner, capabilityId, version);
      changed();
      return { url: tx.url, ...(windowUrl ? { windowUrl } : {}) };
    },

    listPublished,

    async catalog() {
      const builtins = (await o.builtins?.().catch(() => [])) ?? [];
      const out: (CatalogItem & StepCatalogItem)[] = [];
      for (const c of await capabilities()) {
        const v = c.versions.find((x) => x.versionKey === c.latestVersionKey && x.status !== "revoked");
        if (!v?.manifest) continue;
        const b = builtins.find((x) => x.id === c.capabilityId);
        out.push({
          capabilityId: c.capabilityId,
          version: v.version,
          title: b?.title ?? c.capabilityId,
          description: b?.description ?? `${v.manifest.runtimeProfile} capability`,
          priceQor: v.manifest.pricing.amount,
          source: "on-chain",
          requiredPermissions: v.manifest.requiredPermissions,
          allowedDestinations: v.manifest.allowedDestinations,
        });
      }
      return out;
    },
  };
}

export const priceQorOfUqor = (uqor: string) => uqorToQorAmount(uqor);
