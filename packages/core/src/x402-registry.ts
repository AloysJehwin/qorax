/**
 * The x402 agent registry, end to end (ERC-8004 style discovery, x402 payment):
 *
 *  1. read a capability from CapabilityRegistry (its latest usable version, or a pinned one);
 *  2. verify the stored manifest against the chain (hash, price, x402 terms hash, provider
 *     identity and its ML-DSA-87 key), and that the version is pinned and not revoked;
 *  3. find the provider's endpoint in its AgentRegistry identity;
 *  4. POST to <endpoint><manifest.x402.resource>, get the 402;
 *  5. refuse to pay unless the 402 asks for exactly the terms the provider published
 *     (same x402TermsHash, same price, same manifest hash);
 *  6. pay on QoreChain and call it (x402Fetch).
 *
 * Nothing here trusts the gateway's word for the price or the recipient: both come from the
 * chain, and the gateway's 402 must agree with them byte for byte.
 */
import type { Address, Hex } from "viem";
import { x402TermsHash, type CapabilityManifest, type X402Terms } from "./manifest.ts";
import type { AgentIdentity, CapabilityVersionRecord, ManifestVerification } from "./registry.ts";
import { QORECHAIN_EXACT, X402Error, decodePaymentResponse, x402Fetch, type PaymentRequirements, type PaymentResponse, type X402Event, type X402Payer } from "./x402.ts";

/** The registry reads discovery needs. RegistryClient implements all of them. */
export interface DiscoveryReader {
  readonly addresses: { capabilityRegistry: Address };
  latestVersion(capabilityId: string): Promise<CapabilityVersionRecord | null>;
  getCapabilityVersion(capabilityId: string, version: string): Promise<CapabilityVersionRecord | null>;
  verifyManifestOnChain(m: CapabilityManifest, opts?: { signature?: Hex }): Promise<ManifestVerification>;
  getIdentity(agentId: bigint): Promise<AgentIdentity | null>;
  isPinned(capabilityId: string, version: string, manifestHash: Hex): Promise<boolean>;
}

/**
 * The terms a 402 offer asks for, in the shape the provider's manifest signs. A
 * "qorechain-l2" offer is the same published terms paid on another rail, so it is checked
 * as the "qorechain-exact" terms it stands for (same payee, price and resource).
 */
export const termsOfRequirement = (r: PaymentRequirements): X402Terms => ({
  scheme: QORECHAIN_EXACT,
  network: r.network as X402Terms["network"],
  resource: r.resource,
  payTo: r.payTo,
  maxAmountRequired: r.maxAmountRequired,
  asset: r.asset,
});

/**
 * Differences between a 402 offer and the published version (empty when they agree): the
 * offer must hash to the stored x402TermsHash, ask for exactly the stored price and, when it
 * names its manifest, name this one.
 */
export function requirementProblems(req: PaymentRequirements, v: CapabilityVersionRecord, capabilityRegistry?: Address): string[] {
  const p: string[] = [];
  if (v.status === "revoked") p.push(`${v.capabilityId}@${v.version} is revoked`);
  if (x402TermsHash(termsOfRequirement(req)) !== v.x402TermsHash) {
    p.push("the 402 asks for terms whose hash is not the x402TermsHash the provider published");
  }
  let amount: bigint | undefined;
  try {
    amount = BigInt(req.maxAmountRequired);
  } catch {
    amount = undefined;
  }
  if (amount !== v.priceWei) p.push(`the 402 asks for ${req.maxAmountRequired} wei, the registry says ${v.priceWei}`);
  const x = req.extra;
  if (x?.manifestHash && x.manifestHash.toLowerCase() !== v.manifestHash.toLowerCase()) p.push("the 402 names another manifest");
  if (x?.capabilityId && x.capabilityId !== v.capabilityId) p.push("the 402 names another capability");
  if (x?.version && x.version !== v.version) p.push(`the 402 is for version ${x.version}, the registry entry is ${v.version}`);
  if (x?.capabilityRegistry && capabilityRegistry && x.capabilityRegistry.toLowerCase() !== capabilityRegistry.toLowerCase()) {
    p.push("the 402 names another CapabilityRegistry");
  }
  return p;
}

export interface Discovery {
  version: CapabilityVersionRecord;
  manifest: CapabilityManifest;
  verification: ManifestVerification;
  pinned: boolean;
  provider: AgentIdentity;
}

/**
 * Find a capability on chain and check it: published, not revoked, pinned to its stored
 * manifest, and verifyManifestOnChain passes. Throws X402Error with the reason otherwise.
 */
export async function discoverCapability(reader: DiscoveryReader, capabilityId: string, version?: string): Promise<Discovery> {
  const v = version ? await reader.getCapabilityVersion(capabilityId, version) : await reader.latestVersion(capabilityId);
  if (!v) throw new X402Error(version ? `${capabilityId}@${version} is not in CapabilityRegistry` : `${capabilityId} has no usable version in CapabilityRegistry`);
  if (v.status === "revoked") throw new X402Error(`${capabilityId}@${v.version} is revoked in CapabilityRegistry`);
  if (!v.manifest) throw new X402Error(`${capabilityId}@${v.version}: the stored manifest is not JSON`);
  const verification = await reader.verifyManifestOnChain(v.manifest);
  if (!verification.ok) {
    const failed = verification.checks.filter((c) => !c.ok).map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ""}`);
    throw new X402Error(`${capabilityId}@${v.version} does not verify against the chain: ${failed.join("; ")}`);
  }
  const pinned = await reader.isPinned(capabilityId, v.version, v.manifestHash);
  if (!pinned) throw new X402Error(`${capabilityId}@${v.version} is not pinned to its manifest (isPinned is false)`);
  const provider = verification.provider ?? (await reader.getIdentity(v.providerAgentId));
  if (!provider || provider.revoked) throw new X402Error(`the provider identity (agent ${v.providerAgentId}) is missing or revoked`);
  return { version: v, manifest: v.manifest, verification, pinned, provider };
}

export type DiscoverEvent =
  | { type: "found"; capabilityId: string; version: string; priceWei: string; manifestHash: Hex; status: string }
  | { type: "verified"; checks: { name: string; ok: boolean; detail?: string }[]; pinned: boolean }
  | { type: "provider"; agentId: string; qorAddress: string; endpoint: string; url: string }
  | { type: "terms-match"; payTo: Address; maxAmountRequired: string; x402TermsHash: Hex }
  | X402Event;

export interface DiscoverAndCallOptions {
  capabilityId: string;
  /** A pinned version; default the registry's latest usable version. */
  version?: string;
  /** The capability's input (sent as JSON, hashed into the payment). */
  input: unknown;
  /** Use this base URL instead of the provider's on-chain endpoint (a local gateway, a tunnel). */
  endpoint?: string;
  /**
   * The payer. `maxAmountWei` is an upper bound the caller sets; the payment is also capped
   * at the on-chain price, so a gateway can never charge more than the registry says.
   */
  payer: Omit<X402Payer, "maxAmountWei" | "verifyRequirement" | "onEvent"> & { maxAmountWei?: bigint };
  onEvent?: (e: DiscoverEvent) => void;
}

export interface DiscoverAndCallResult {
  discovery: Discovery;
  url: string;
  status: number;
  body: unknown;
  paymentResponse?: PaymentResponse;
  /** The tx hash of the payment, when one was made. */
  paymentTx?: Hex;
}

/** The URL a capability is sold at: the provider's endpoint (or an override) plus the x402 resource. */
export function x402Url(endpoint: string, resource: string): string {
  const base = endpoint.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) throw new X402Error(`the provider's endpoint "${endpoint}" is not an http(s) URL`);
  return `${base}${resource.startsWith("/") ? "" : "/"}${resource}`;
}

/** Discover on chain, verify, follow the 402, check its terms against the chain, pay, call. */
export async function discoverAndCall(reader: DiscoveryReader, o: DiscoverAndCallOptions): Promise<DiscoverAndCallResult> {
  const emit = o.onEvent ?? (() => {});
  const d = await discoverCapability(reader, o.capabilityId, o.version);
  const v = d.version;
  emit({ type: "found", capabilityId: v.capabilityId, version: v.version, priceWei: v.priceWei.toString(), manifestHash: v.manifestHash, status: v.status });
  emit({ type: "verified", checks: d.verification.checks, pinned: d.pinned });

  const endpoint = o.endpoint ?? d.provider.endpoint;
  if (!endpoint) throw new X402Error(`the provider identity (agent ${d.provider.agentId}) has no endpoint; pass one`);
  const url = x402Url(endpoint, d.manifest.x402.resource);
  emit({ type: "provider", agentId: d.provider.agentId.toString(), qorAddress: d.provider.qorAddress, endpoint: d.provider.endpoint, url });

  const limit = o.payer.maxAmountWei;
  if (limit !== undefined && v.priceWei > limit) throw new X402Error(`the registry price ${v.priceWei} wei is above this payer's limit of ${limit} wei`);
  let paymentTx: Hex | undefined;
  const res = await x402Fetch(
    url,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(o.input ?? {}) },
    {
      ...o.payer,
      maxAmountWei: v.priceWei,
      verifyRequirement: (req) => {
        const problems = requirementProblems(req, v, reader.addresses.capabilityRegistry);
        if (problems.length) throw new X402Error(`refusing to pay: ${problems.join("; ")}`);
        emit({ type: "terms-match", payTo: req.payTo, maxAmountRequired: req.maxAmountRequired, x402TermsHash: v.x402TermsHash });
      },
      onEvent: (e) => {
        if (e.type === "paid") paymentTx = e.txHash;
        if (e.type === "paid-l2") paymentTx = e.txId;
        emit(e);
      },
    },
  );
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  const paymentResponse = decodePaymentResponse(res);
  return { discovery: d, url, status: res.status, body, ...(paymentResponse ? { paymentResponse } : {}), ...(paymentTx ? { paymentTx } : {}) };
}
