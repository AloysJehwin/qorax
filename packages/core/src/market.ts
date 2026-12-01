/**
 * Qore Market / Explore (blueprint 5.3): everything a buyer should see about a capability
 * before paying for it, read from the registries on chain and nothing else.
 *
 *  - the capability and every version, with pinned / deprecated / revoked status;
 *  - the provider's identity in AgentRegistry (qor1 and 0x address, endpoint, whether its
 *    on-chain ML-DSA-87 key is still the one it registered);
 *  - price and x402 terms, permissions and destinations, artifact and schema hashes;
 *  - reputation from clients that paid (AgentRegistry.getSummary) and validations of each
 *    version (validationsOf / getValidation);
 *  - the result of verifyManifestOnChain for each version: "verified against chain";
 *  - the interfaces a capability can be reached through (MCP, x402, HTTP).
 *
 * The snapshot is plain JSON (bigints as decimal strings), safe to serve publicly.
 */
import type { Address, Hex, PublicClient } from "viem";
import type { X402Terms } from "./manifest.ts";
import type { QoreNetwork } from "./network.ts";
import { agentRegistryAbi } from "./registry-abi.ts";
import type { AgentIdentity, CapabilityListing, CapabilityVersionRecord, ManifestVerification, RegistryAddresses } from "./registry.ts";
import { uqorToQorAmount } from "./manifest.ts";
import { WEI_PER_UQOR } from "./units.ts";

/** The registry reads the market needs. RegistryClient implements them (plus `pub`). */
export interface MarketReader {
  readonly addresses: RegistryAddresses;
  readonly pub?: Pick<PublicClient, "readContract" | "getBlockNumber">;
  listCapabilities(): Promise<CapabilityListing[]>;
  getIdentity(agentId: bigint): Promise<AgentIdentity | null>;
  reputationOf(agentId: bigint): Promise<{ count: bigint; averageScore: bigint }>;
  isPinned(capabilityId: string, version: string, manifestHash: Hex): Promise<boolean>;
  verifyManifestOnChain(m: NonNullable<CapabilityVersionRecord["manifest"]>): Promise<ManifestVerification>;
  /** Validations of one version; default: AgentRegistry.validationsOf + getValidation through `pub`. */
  validationsOf?(manifestHash: Hex): Promise<MarketValidation[]>;
}

export interface MarketValidation {
  requestHash: Hex;
  validator: Address;
  requester: Address;
  responded: boolean;
  /** 0-100, when responded. */
  response?: number;
  tag?: Hex;
  requestUri: string;
  responseUri?: string;
  requestedAt: number;
  respondedAt?: number;
}

export type InterfaceName = "MCP" | "x402" | "HTTP";

export interface MarketInterface {
  name: InterfaceName;
  supported: boolean;
  /** How to reach it, or why it is not offered. */
  detail: string;
}

export interface MarketVersion {
  version: string;
  versionKey: Hex;
  manifestHash: Hex;
  status: "active" | "deprecated" | "revoked";
  latest: boolean;
  /** CapabilityRegistry.isPinned(id, version, manifestHash). */
  pinned: boolean;
  publishedAt: number;
  priceWei: string;
  priceQor: string;
  x402TermsHash: Hex;
  x402?: X402Terms;
  requiredPermissions: string[];
  allowedDestinations: string[];
  artifactHash?: Hex;
  inputSchemaHash?: Hex;
  runtimeProfile?: string;
  signatureAlgorithm?: string;
  /** verifyManifestOnChain on the stored manifest. */
  verified: { ok: boolean; checks: { name: string; ok: boolean; detail?: string }[] };
  validations: MarketValidation[];
}

export interface MarketProvider {
  agentId: string;
  found: boolean;
  qorAddress?: string;
  evmAddress?: Address;
  endpoint?: string;
  revoked?: boolean;
  /** The chain's ML-DSA-87 key for the provider is registered, proven and still the one its identity recorded. */
  keyCurrent?: boolean;
  /** An ML-KEM key is published (it can receive sealed deliverables). */
  sealKeyPublished?: boolean;
  registeredAt?: number;
  reputation: { count: string; averageScore: string };
  /** The provider is the gateway this backend runs. */
  thisGateway?: boolean;
}

export interface MarketCapability {
  capabilityId: string;
  title?: string;
  description?: string;
  latestVersion?: string;
  provider: MarketProvider;
  versions: MarketVersion[];
  interfaces: MarketInterface[];
}

export interface MarketSnapshot {
  network: { name: string; chainId: string; evmChainId: number; explorer: string };
  registries: RegistryAddresses;
  /** Head block when the read started. */
  block?: string;
  readAt: string;
  source: "chain";
  capabilities: MarketCapability[];
}

export interface MarketOptions {
  /** Titles and descriptions for ids the local gateway knows (the chain stores neither). */
  describe?: (capabilityId: string) => { title: string; description: string } | undefined;
  /** The qor1 address of the gateway this backend runs, to mark its capabilities. */
  gatewayQor?: string;
  /** How this backend serves a capability it provides; default: none of MCP and HTTP, x402 when terms are declared. */
  served?: (capabilityId: string) => Partial<Record<InterfaceName, boolean>> | undefined;
  now?: () => Date;
}

const weiToQor = (wei: bigint): string => (wei % WEI_PER_UQOR === 0n ? uqorToQorAmount(wei / WEI_PER_UQOR) : `${wei} wei`);

async function readValidations(reader: MarketReader, manifestHash: Hex): Promise<MarketValidation[]> {
  if (reader.validationsOf) return reader.validationsOf(manifestHash);
  const pub = reader.pub;
  if (!pub) return [];
  const a = { address: reader.addresses.agentRegistry, abi: agentRegistryAbi } as const;
  const hashes = (await pub.readContract({ ...a, functionName: "validationsOf", args: [manifestHash] })) as readonly Hex[];
  const out: MarketValidation[] = [];
  for (const h of hashes.slice(0, 20)) {
    const v = (await pub.readContract({ ...a, functionName: "getValidation", args: [h] })) as {
      validator: Address;
      requester: Address;
      response: number;
      responded: boolean;
      requestedAt: bigint;
      respondedAt: bigint;
      tag: Hex;
      requestUri: string;
      responseUri: string;
    };
    out.push({
      requestHash: h,
      validator: v.validator,
      requester: v.requester,
      responded: v.responded,
      ...(v.responded ? { response: Number(v.response), tag: v.tag, responseUri: v.responseUri, respondedAt: Number(v.respondedAt) } : {}),
      requestUri: v.requestUri,
      requestedAt: Number(v.requestedAt),
    });
  }
  return out;
}

function interfacesFor(c: { capabilityId: string; versions: MarketVersion[] }, provider: MarketProvider, o: MarketOptions): MarketInterface[] {
  const live = c.versions.find((v) => v.latest && v.status !== "revoked") ?? c.versions.find((v) => v.status !== "revoked");
  const declared = Boolean(live?.x402);
  const served = provider.thisGateway ? (o.served?.(c.capabilityId) ?? {}) : {};
  const endpoint = provider.endpoint || "the provider's endpoint";
  return [
    {
      name: "MCP",
      supported: Boolean(served.MCP),
      detail: served.MCP ? "Qore Connect: search, inspect, propose; the owner approves, TaskEscrow pays" : "not offered through this backend's Qore Connect",
    },
    {
      name: "x402",
      supported: declared && (provider.thisGateway ? Boolean(served.x402) : true),
      detail: !declared
        ? "no x402 terms in the manifest"
        : provider.thisGateway && !served.x402
          ? "terms declared, but this gateway does not sell it per call"
          : `POST ${endpoint.replace(/\/+$/, "")}${live!.x402!.resource}, ${live!.priceQor} QOR per call`,
    },
    {
      name: "HTTP",
      supported: Boolean(served.HTTP),
      detail: served.HTTP ? "POST /v1/invoke under the owner's signed grant; settled in TaskEscrow (pqcVerify)" : "not offered through this backend",
    },
  ];
}

/** Read the whole market from the chain. */
export async function marketSnapshot(reader: MarketReader, net: QoreNetwork, o: MarketOptions = {}): Promise<MarketSnapshot> {
  const block = await reader.pub?.getBlockNumber().catch(() => undefined);
  const listings = await reader.listCapabilities();
  const providers = new Map<string, Promise<MarketProvider>>();
  const providerOf = (agentId: bigint) => {
    const k = agentId.toString();
    if (!providers.has(k)) {
      providers.set(
        k,
        (async () => {
          const [id, rep] = await Promise.all([reader.getIdentity(agentId), reader.reputationOf(agentId).catch(() => ({ count: 0n, averageScore: 0n }))]);
          const reputation = { count: rep.count.toString(), averageScore: rep.averageScore.toString() };
          if (!id) return { agentId: k, found: false, reputation };
          return {
            agentId: k,
            found: true,
            qorAddress: id.qorAddress,
            evmAddress: id.evmAddress,
            endpoint: id.endpoint,
            revoked: id.revoked,
            sealKeyPublished: id.mlkemPublicKey !== "0x" && id.mlkemPublicKey.length > 2,
            registeredAt: id.registeredAt,
            reputation,
            ...(o.gatewayQor ? { thisGateway: id.qorAddress === o.gatewayQor } : {}),
          };
        })(),
      );
    }
    return providers.get(k)!;
  };

  const capabilities = await Promise.all(
    listings.map(async (l): Promise<MarketCapability> => {
      const provider = await providerOf(l.providerAgentId);
      const versions = await Promise.all(
        l.versions.map(async (v): Promise<MarketVersion> => {
          const m = v.manifest;
          const [pinned, verification, validations] = await Promise.all([
            reader.isPinned(v.capabilityId, v.version, v.manifestHash).catch(() => false),
            m
              ? reader.verifyManifestOnChain(m).catch((e: unknown) => ({ ok: false, checks: [{ name: "read", ok: false, detail: e instanceof Error ? e.message : String(e) }] }) as Pick<ManifestVerification, "ok" | "checks">)
              : Promise.resolve({ ok: false, checks: [{ name: "well-formed", ok: false, detail: "the stored manifest is not JSON" }] }),
            readValidations(reader, v.manifestHash).catch(() => []),
          ]);
          return {
            version: v.version,
            versionKey: v.versionKey,
            manifestHash: v.manifestHash,
            status: v.status,
            latest: v.versionKey === l.latestVersionKey,
            pinned,
            publishedAt: v.publishedAt,
            priceWei: v.priceWei.toString(),
            priceQor: weiToQor(v.priceWei),
            x402TermsHash: v.x402TermsHash,
            ...(m?.x402 ? { x402: m.x402 } : {}),
            requiredPermissions: m?.requiredPermissions ?? [],
            allowedDestinations: m?.allowedDestinations ?? [],
            ...(m ? { artifactHash: m.artifactHash, inputSchemaHash: m.inputSchemaHash, runtimeProfile: m.runtimeProfile, signatureAlgorithm: m.signatureAlgorithm } : {}),
            verified: { ok: verification.ok, checks: verification.checks },
            validations,
          };
        }),
      );
      // The provider-key check is part of every version's verification; lift it to the provider.
      const keyCheck = versions.flatMap((v) => v.verified.checks).find((c) => c.name === "provider key");
      const p: MarketProvider = keyCheck ? { ...provider, keyCurrent: keyCheck.ok } : provider;
      const latest = versions.find((v) => v.latest);
      const info = o.describe?.(l.capabilityId);
      return {
        capabilityId: l.capabilityId,
        ...(info ? { title: info.title, description: info.description } : {}),
        ...(latest ? { latestVersion: latest.version } : {}),
        provider: p,
        versions,
        interfaces: interfacesFor({ capabilityId: l.capabilityId, versions }, p, o),
      };
    }),
  );

  return {
    network: { name: net.name, chainId: net.chainId, evmChainId: net.evmChainId, explorer: net.explorer },
    registries: reader.addresses,
    ...(block !== undefined ? { block: block.toString() } : {}),
    readAt: (o.now?.() ?? new Date()).toISOString(),
    source: "chain",
    capabilities,
  };
}
