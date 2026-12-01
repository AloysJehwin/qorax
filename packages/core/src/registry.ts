/**
 * Typed clients for the Qorax registries on QoreChain's EVM lane:
 *
 *   AgentRegistry        identities (ERC-8004 style), paid-client reputation, validations
 *   CapabilityRegistry   provider-signed, version-pinned manifests with x402 terms
 *   PolicyManager        task grant commitments and bounded delegation
 *   ReceiptRegistry      usage-receipt commitments for calls outside TaskEscrow
 *   DeliverableRegistry  one ERC-721 per delivered artifact, anchored by the task's agent
 *
 * Reads need only an RPC endpoint. Every write is simulated first (so a refusal comes back
 * as the contract's own error without spending gas), estimated, and sent with the
 * estimate x1.3, because the chain bills at least half the gas limit. The sender needs a
 * live EVM window that admits the registry (see openWindow).
 */
import { evmToQor, pqcSign, type UnifiedAccount } from "@qorechain/sdk";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  decodeFunctionData,
  getAddress,
  hexToBytes,
  hexToString,
  http,
  keccak256,
  parseAbi,
  parseEventLogs,
  type Abi,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { MessageSigner } from "./accounts.ts";
import { canonicalJson } from "./envelope.ts";
import {
  canonicalBytes,
  manifestHash,
  manifestProblems,
  qorAmountToWei,
  sha256Hex,
  verifyManifest,
  x402TermsHash,
  type CapabilityManifest,
} from "./manifest.ts";
import { evmChain, txUrl, type QoreNetwork } from "./network.ts";
import { taskEscrowAbi } from "./receipt.ts";
import {
  agentRegistryAbi,
  capabilityRegistryAbi,
  deliverableRegistryAbi,
  policyManagerAbi,
  receiptRegistryAbi,
} from "./registry-abi.ts";
import {
  ROOT_PARENT,
  deliverableMessage,
  grantHash,
  identityRegistrationMessage,
  publishMessage,
  receiptBatchMessage,
  receiptBatchRoot,
  versionKey,
  type GrantTerms,
  type IdentityInput,
} from "./registry-messages.ts";
import { classifyEvmWindowRejection } from "./window.ts";

// ------------------------------------------------------------------ addresses

export interface RegistryAddresses {
  agentRegistry: Address;
  capabilityRegistry: Address;
  policyManager: Address;
  receiptRegistry: Address;
  deliverableRegistry: Address;
}

/** Env names that override the deployed addresses. */
export const REGISTRY_ENV: Record<keyof RegistryAddresses, string> = {
  agentRegistry: "AGENT_REGISTRY_ADDRESS",
  capabilityRegistry: "CAPABILITY_REGISTRY_ADDRESS",
  policyManager: "POLICY_MANAGER_ADDRESS",
  receiptRegistry: "RECEIPT_REGISTRY_ADDRESS",
  deliverableRegistry: "DELIVERABLE_REGISTRY_ADDRESS",
};

export interface RegistryDeployment extends RegistryAddresses {
  /** The TaskEscrow the registries read. */
  escrow: Address;
  /** First block to scan for registry events. */
  fromBlock: bigint;
}

/** Deployments made with `pnpm deploy:registry` (see contracts/deployments/). */
export const REGISTRY_DEPLOYMENTS: Partial<Record<QoreNetwork["name"], RegistryDeployment>> = {
  testnet: {
    agentRegistry: "0x2349cDDF203c7b63733Cd2f2D9AEfDab02aAa749",
    capabilityRegistry: "0xFE8C6E27c8152AD6a7a5896c4cd1C507A97063B1",
    policyManager: "0x67C8f01EbB6851aa4282ba5B06c5880D9A668dE8",
    receiptRegistry: "0x99D9dDf60185053e7Bdfc7Ddaf04F1cA94A152c2",
    deliverableRegistry: "0x79Fa108AF605bA093Dc5aa0Ad59F11a14206feB6",
    escrow: "0x1Ef2aB130d4E50C80C510C2c3a9485f6896569C0",
    fromBlock: 11_104_202n,
  },
};

/** The registry addresses for `net`: env overrides first, then the recorded deployment. */
export function registryAddresses(net: QoreNetwork, env: NodeJS.ProcessEnv = process.env): RegistryAddresses {
  const base = REGISTRY_DEPLOYMENTS[net.name];
  const out: Partial<RegistryAddresses> = {};
  const missing: string[] = [];
  for (const [k, name] of Object.entries(REGISTRY_ENV) as [keyof RegistryAddresses, string][]) {
    const v = env[name]?.trim() || base?.[k];
    if (v && /^0x[0-9a-fA-F]{40}$/.test(v)) out[k] = getAddress(v);
    else missing.push(name);
  }
  if (missing.length) throw new Error(`Registry addresses missing on ${net.name}: set ${missing.join(", ")} (pnpm deploy:registry prints them).`);
  return out as RegistryAddresses;
}

// ------------------------------------------------------------------ PQC precompile

export const PQC_KEYS_ADDRESS: Address = "0x0000000000000000000000000000000000000a02";
export const qorePqcAbi = parseAbi([
  "function pqcKeyStatus(address account) view returns (bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven)",
  "function pqcVerify(bytes pubkey, bytes signature, bytes message) view returns (bool valid)",
]);

// ------------------------------------------------------------------ errors

const REGISTRY_ERRORS = [
  ...agentRegistryAbi,
  ...capabilityRegistryAbi,
  ...policyManagerAbi,
  ...receiptRegistryAbi,
  ...deliverableRegistryAbi,
  ...taskEscrowAbi,
].filter((e) => e.type === "error") as Abi;

const fmtError = (name: string, args?: readonly unknown[]) => `${name}(${(args ?? []).map(String).join(", ")})`;

/** Decode revert data with the errors of all five registries and TaskEscrow. */
export function decodeRevertData(data: Hex): string {
  try {
    const d = decodeErrorResult({ abi: REGISTRY_ERRORS, data });
    return fmtError(d.errorName, d.args as readonly unknown[] | undefined);
  } catch {
    return `unknown error ${data.slice(0, 10)}`;
  }
}

/** The contract's custom error, e.g. "VersionAlreadyPublished()", from a viem error. */
export function revertReason(e: unknown): string | undefined {
  // By name as well as by class: a client built by another copy of viem (a wallet, Hardhat)
  // throws errors that are not instances of this copy's classes.
  const isRevert = (x: unknown): x is ContractFunctionRevertedError => x instanceof ContractFunctionRevertedError || (x as Error | null)?.name === "ContractFunctionRevertedError";
  if (!(e instanceof BaseError) && typeof (e as { walk?: unknown } | null)?.walk !== "function") return undefined;
  const r = (e as BaseError).walk(isRevert);
  if (isRevert(r)) {
    if (r.data?.errorName) return fmtError(r.data.errorName, r.data.args);
    if (r.raw) return decodeRevertData(r.raw);
    return r.reason ?? r.shortMessage;
  }
  // eth_call / sendTransaction errors carry the raw revert data instead.
  const raw = (e as BaseError).walk((x) => {
    const d = (x as { data?: unknown }).data;
    return typeof d === "string" && /^0x[0-9a-fA-F]{8}/.test(d);
  }) as { data?: Hex } | null;
  return raw?.data ? decodeRevertData(raw.data) : undefined;
}

/** A write the contract (or the EVM window) refused. `reason` is the custom error. */
export class RegistryRefusal extends Error {
  constructor(
    readonly reason: string,
    readonly cause?: unknown,
  ) {
    super(`refused: ${reason}`);
  }
}

// ------------------------------------------------------------------ records

export interface AgentIdentity {
  agentId: bigint;
  owner: Address;
  qorAddress: string;
  evmAddress: Address;
  mldsaKeyRef: Hex;
  mlkemPublicKey: Hex;
  endpoint: string;
  metadataHash: Hex;
  registeredAt: number;
  updatedAt: number;
  revoked: boolean;
}

export type VersionStatus = "active" | "deprecated" | "revoked";
const STATUS: Record<number, VersionStatus> = { 1: "active", 2: "deprecated", 3: "revoked" };

export interface CapabilityVersionRecord {
  capabilityId: string;
  version: string;
  versionKey: Hex;
  manifestHash: Hex;
  x402TermsHash: Hex;
  priceWei: bigint;
  providerAgentId: bigint;
  providerId: string;
  publishedAt: number;
  status: VersionStatus;
  /** The canonical manifest JSON stored on chain. */
  manifestJson: string;
  /** The parsed manifest, when the stored bytes are JSON. */
  manifest?: CapabilityManifest;
}

export interface CapabilityListing {
  capabilityId: string;
  providerAgentId: bigint;
  latestVersionKey: Hex;
  versions: CapabilityVersionRecord[];
}

export interface GrantRecord {
  grantHash: Hex;
  taskId: Hex;
  owner: Address;
  issuer: Address;
  agent: Address;
  parent: Hex;
  depth: number;
  revoked: boolean;
  maxCalls: number;
  expiresAt: number;
  createdAt: number;
  budget: bigint;
  perCallCap: bigint;
  delegated: bigint;
  nonce: bigint;
  capabilities: Hex[];
}

export interface ReceiptAnchor {
  receiptId: Hex;
  commitment: Hex;
  signer: Address;
  anchoredAt: number;
  batchRoot: Hex;
}

export interface DeliverableRecord {
  tokenId: bigint;
  taskId: Hex;
  contentHash: Hex;
  sealedHash: Hex;
  agent: Address;
  owner: Address;
  anchoredAt: number;
  acceptedAt: number;
  accepted: boolean;
  uri: string;
}

/** A TaskEscrow receipt that was settled, as AgentRegistry.giveFeedback takes it. */
export interface PaymentProof {
  taskId: Hex;
  receiptId: Hex;
  provider: Address;
  amount: bigint;
  resultHash: Hex;
  gatewaySignature: Hex;
}

export interface TxResult {
  txHash: Hex;
  url: string;
  gasUsed: bigint;
  blockNumber: bigint;
  logs: Log[];
}

export interface ManifestCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface ManifestVerification {
  ok: boolean;
  versionKey: Hex;
  checks: ManifestCheck[];
  onChain?: CapabilityVersionRecord;
  provider?: AgentIdentity;
}

/**
 * Commitment to a usage receipt for ReceiptRegistry: sha-256 over a domain tag and the
 * canonical JSON of the receipt plus a salt. Use a random 32-byte salt so low-entropy
 * fields (amounts, ids) cannot be guessed from the public commitment.
 */
export const receiptCommitment = (receipt: Record<string, unknown>, salt: Hex): Hex =>
  sha256Hex(`qorax:receipt-commitment:v1\n${canonicalJson({ receipt, salt })}`);

const num = (v: bigint | number): number => Number(v);

// ------------------------------------------------------------------ client

type Call = { address: Address; abi: Abi; functionName: string; args: readonly unknown[] };

export class RegistryClient {
  readonly pub: PublicClient;
  readonly chainId: number;

  constructor(
    readonly net: QoreNetwork,
    readonly addresses: RegistryAddresses,
    pub?: PublicClient,
  ) {
    this.pub = pub ?? createPublicClient({ chain: evmChain(net), transport: http() });
    this.chainId = net.evmChainId;
  }

  // ---------------------------------------------------------------- writes

  /** Simulate a call from `from`: the contract's refusal, or null when it would succeed. */
  async simulate(from: Address, call: Call): Promise<string | null> {
    try {
      await this.pub.simulateContract({ ...call, account: from } as Parameters<PublicClient["simulateContract"]>[0]);
      return null;
    } catch (e) {
      return revertReason(e) ?? (e instanceof Error ? e.message : String(e));
    }
  }

  /** Simulate, estimate, send with estimate x1.3 and wait. Throws RegistryRefusal on a refusal. */
  async send(sender: UnifiedAccount, call: Call): Promise<TxResult> {
    const account = privateKeyToAccount(sender.privateKey as Hex);
    const req = { ...call, account } as Parameters<PublicClient["simulateContract"]>[0];
    try {
      await this.pub.simulateContract(req);
    } catch (e) {
      throw new RegistryRefusal(revertReason(e) ?? (e instanceof Error ? e.message : String(e)), e);
    }
    const gas = ((await this.pub.estimateContractGas(req as Parameters<PublicClient["estimateContractGas"]>[0])) * 13n) / 10n;
    const wallet = createWalletClient({ account, chain: evmChain(this.net), transport: http() });
    let txHash: Hex;
    try {
      txHash = await wallet.writeContract({ ...(req as object), gas } as Parameters<typeof wallet.writeContract>[0]);
    } catch (e) {
      const w = classifyEvmWindowRejection(e);
      throw new RegistryRefusal(w ? `EVM window: ${w}` : e instanceof Error ? e.message : String(e), e);
    }
    const r = await this.pub.waitForTransactionReceipt({ hash: txHash });
    const url = txUrl(this.net, txHash);
    if (r.status !== "success") throw new Error(`reverted on chain: ${url}`);
    return { txHash, url, gasUsed: r.gasUsed, blockNumber: r.blockNumber, logs: r.logs };
  }

  /**
   * Send without simulating, with a fixed gas limit: for recording a refusal on chain (the
   * transaction is mined and reverts). Costs at least half of `gas`. Returns the receipt status.
   */
  async sendExpectingRevert(sender: UnifiedAccount, call: Call, gas: bigint): Promise<TxResult & { status: "success" | "reverted" }> {
    const account = privateKeyToAccount(sender.privateKey as Hex);
    const wallet = createWalletClient({ account, chain: evmChain(this.net), transport: http() });
    const txHash = await wallet.writeContract({ ...call, account, gas } as Parameters<typeof wallet.writeContract>[0]);
    const r = await this.pub.waitForTransactionReceipt({ hash: txHash });
    return { txHash, url: txUrl(this.net, txHash), gasUsed: r.gasUsed, blockNumber: r.blockNumber, logs: r.logs, status: r.status };
  }

  // ---------------------------------------------------------------- PQC keys

  /** The ML-DSA-87 key the chain holds for an EVM address, as the contracts read it. */
  async pqcKeyOf(evm: Address): Promise<{ registered: boolean; proven: boolean; pubkey: Hex }> {
    const [registered, , pubkey, proven] = await this.pub.readContract({
      address: PQC_KEYS_ADDRESS,
      abi: qorePqcAbi,
      functionName: "pqcKeyStatus",
      args: [evm],
    });
    return { registered, proven, pubkey };
  }

  // ---------------------------------------------------------------- identity

  private identityFrom(r: {
    agentId: bigint;
    owner: Address;
    qorAddress: string;
    evmAddress: Address;
    mldsaKeyRef: Hex;
    mlkemPublicKey: Hex;
    endpoint: string;
    metadataHash: Hex;
    registeredAt: bigint;
    updatedAt: bigint;
    revoked: boolean;
  }): AgentIdentity {
    return { ...r, registeredAt: num(r.registeredAt), updatedAt: num(r.updatedAt) };
  }

  async getIdentity(agentId: bigint): Promise<AgentIdentity | null> {
    try {
      const r = await this.pub.readContract({
        address: this.addresses.agentRegistry,
        abi: agentRegistryAbi,
        functionName: "getIdentity",
        args: [agentId],
      });
      return this.identityFrom(r);
    } catch (e) {
      if (revertReason(e)?.startsWith("UnknownAgent")) return null;
      throw e;
    }
  }

  /** The live identity of an EVM address, or null. */
  async identityOf(evm: Address): Promise<AgentIdentity | null> {
    const id = await this.pub.readContract({
      address: this.addresses.agentRegistry,
      abi: agentRegistryAbi,
      functionName: "agentIdOf",
      args: [evm],
    });
    return id === 0n ? null : this.getIdentity(id);
  }

  /** The live identity of a qor1 address, or null. */
  async identityOfQor(qor: string): Promise<AgentIdentity | null> {
    const id = await this.pub.readContract({
      address: this.addresses.agentRegistry,
      abi: agentRegistryAbi,
      functionName: "agentIdOfQor",
      args: [qor],
    });
    return id === 0n ? null : this.getIdentity(id);
  }

  /**
   * Register an identity owned by `sender`. Registering an address other than the sender's
   * needs `consent`: that address's own keys, which sign the registration message.
   */
  async registerIdentity(
    sender: UnifiedAccount,
    input: Omit<IdentityInput, "mlkemPublicKey" | "metadataHash"> & Partial<Pick<IdentityInput, "mlkemPublicKey" | "metadataHash">>,
    consent?: MessageSigner,
  ): Promise<{ agentId: bigint; tx: TxResult }> {
    const full: IdentityInput = {
      mlkemPublicKey: "0x",
      metadataHash: `0x${"0".repeat(64)}`,
      ...input,
      evmAddress: getAddress(input.evmAddress),
    };
    if (evmToQor(full.evmAddress) !== full.qorAddress) {
      throw new Error(`qorAddress ${full.qorAddress} is not the bech32 form of ${full.evmAddress}`);
    }
    let signature: Hex = "0x";
    if (getAddress(sender.evm) !== full.evmAddress) {
      if (!consent || consent.cosmos !== full.qorAddress) throw new Error("registering another address needs that address's consent signer");
      const nonce = await this.pub.readContract({
        address: this.addresses.agentRegistry,
        abi: agentRegistryAbi,
        functionName: "registrationNonce",
        args: [full.evmAddress],
      });
      const msg = identityRegistrationMessage(this.chainId, this.addresses.agentRegistry, getAddress(sender.evm), nonce, full);
      signature = signBytes(consent, msg);
    }
    const tx = await this.send(sender, {
      address: this.addresses.agentRegistry,
      abi: agentRegistryAbi,
      functionName: "register",
      args: [full, signature],
    });
    const [ev] = parseEventLogs({ abi: agentRegistryAbi, logs: tx.logs, eventName: "IdentityRegistered" });
    return { agentId: ev!.args.agentId, tx };
  }

  updateIdentity(sender: UnifiedAccount, agentId: bigint, u: { endpoint: string; mlkemPublicKey: Hex; metadataHash: Hex }): Promise<TxResult> {
    return this.send(sender, {
      address: this.addresses.agentRegistry,
      abi: agentRegistryAbi,
      functionName: "update",
      args: [agentId, u.endpoint, u.mlkemPublicKey, u.metadataHash],
    });
  }

  /** Publish or replace an identity's ML-KEM-1024 public key (sealed delivery). */
  setMlkemPublicKey(sender: UnifiedAccount, agentId: bigint, mlkemPublicKey: Hex): Promise<TxResult> {
    return this.send(sender, {
      address: this.addresses.agentRegistry,
      abi: agentRegistryAbi,
      functionName: "setMlkemPublicKey",
      args: [agentId, mlkemPublicKey],
    });
  }

  revokeIdentity(sender: UnifiedAccount, agentId: bigint): Promise<TxResult> {
    return this.send(sender, { address: this.addresses.agentRegistry, abi: agentRegistryAbi, functionName: "revoke", args: [agentId] });
  }

  // ---------------------------------------------------------------- reputation and validation

  /**
   * Recover a PaymentProof from a TaskEscrow.charge transaction: the gateway's signature is
   * only kept in the transaction's calldata.
   */
  async paymentProofFromChargeTx(txHash: Hex): Promise<PaymentProof> {
    const tx = await this.pub.getTransaction({ hash: txHash });
    const d = decodeFunctionData({ abi: taskEscrowAbi, data: tx.input });
    if (d.functionName !== "charge") throw new Error(`${txHash} is not a TaskEscrow.charge call`);
    const [taskId, receiptId, provider, amount, resultHash, gatewaySignature] = d.args;
    return { taskId, receiptId, provider, amount, resultHash, gatewaySignature };
  }

  giveFeedback(
    client: UnifiedAccount,
    agentId: bigint,
    f: { score: number; tag?: Hex; uri?: string; contentHash?: Hex; proof: PaymentProof },
  ): Promise<TxResult> {
    const z: Hex = `0x${"0".repeat(64)}`;
    return this.send(client, {
      address: this.addresses.agentRegistry,
      abi: agentRegistryAbi,
      functionName: "giveFeedback",
      args: [agentId, f.score, f.tag ?? z, f.uri ?? "", f.contentHash ?? z, f.proof],
    });
  }

  async reputationOf(agentId: bigint): Promise<{ count: bigint; averageScore: bigint }> {
    const [count, averageScore] = await this.pub.readContract({
      address: this.addresses.agentRegistry,
      abi: agentRegistryAbi,
      functionName: "getSummary",
      args: [agentId],
    });
    return { count, averageScore };
  }

  requestValidation(
    sender: UnifiedAccount,
    v: { agentId: bigint; validator: Address; manifestHash: Hex; requestUri: string; requestHash: Hex },
  ): Promise<TxResult> {
    return this.send(sender, {
      address: this.addresses.agentRegistry,
      abi: agentRegistryAbi,
      functionName: "requestValidation",
      args: [v.agentId, v.validator, v.manifestHash, v.requestUri, v.requestHash],
    });
  }

  respondValidation(
    validator: UnifiedAccount,
    v: { requestHash: Hex; response: number; responseUri: string; responseHash: Hex; tag: Hex },
  ): Promise<TxResult> {
    return this.send(validator, {
      address: this.addresses.agentRegistry,
      abi: agentRegistryAbi,
      functionName: "respondValidation",
      args: [v.requestHash, v.response, v.responseUri, v.responseHash, v.tag],
    });
  }

  // ---------------------------------------------------------------- capabilities

  private versionFrom(vk: Hex, r: {
    capabilityId: string;
    version: string;
    manifestHash: Hex;
    x402TermsHash: Hex;
    priceWei: bigint;
    providerAgentId: bigint;
    providerId: string;
    publishedAt: bigint;
    status: number;
    manifest: Hex;
  }): CapabilityVersionRecord {
    const manifestJson = hexToString(r.manifest);
    let manifest: CapabilityManifest | undefined;
    try {
      manifest = JSON.parse(manifestJson) as CapabilityManifest;
    } catch {
      manifest = undefined;
    }
    return {
      capabilityId: r.capabilityId,
      version: r.version,
      versionKey: vk,
      manifestHash: r.manifestHash,
      x402TermsHash: r.x402TermsHash,
      priceWei: r.priceWei,
      providerAgentId: r.providerAgentId,
      providerId: r.providerId,
      publishedAt: num(r.publishedAt),
      status: STATUS[r.status] ?? "revoked",
      manifestJson,
      ...(manifest ? { manifest } : {}),
    };
  }

  async getVersionByKey(vk: Hex): Promise<CapabilityVersionRecord | null> {
    try {
      const r = await this.pub.readContract({
        address: this.addresses.capabilityRegistry,
        abi: capabilityRegistryAbi,
        functionName: "getVersionByKey",
        args: [vk],
      });
      return this.versionFrom(vk, r);
    } catch (e) {
      if (revertReason(e)?.startsWith("UnknownVersion")) return null;
      throw e;
    }
  }

  getCapabilityVersion(capabilityId: string, version: string): Promise<CapabilityVersionRecord | null> {
    return this.getVersionByKey(versionKey(capabilityId, version));
  }

  /** The latest usable version, or null when there is none. */
  async latestVersion(capabilityId: string): Promise<CapabilityVersionRecord | null> {
    const [, vk] = await this.pub.readContract({
      address: this.addresses.capabilityRegistry,
      abi: capabilityRegistryAbi,
      functionName: "latestVersion",
      args: [capabilityId],
    });
    return /^0x0+$/.test(vk) ? null : this.getVersionByKey(vk);
  }

  /** Every capability and all its versions, from the contract's views (no log scan). */
  async listCapabilities(): Promise<CapabilityListing[]> {
    const a = { address: this.addresses.capabilityRegistry, abi: capabilityRegistryAbi } as const;
    const count = await this.pub.readContract({ ...a, functionName: "capabilityCount" });
    const out: CapabilityListing[] = [];
    for (let i = 0n; i < count; i++) {
      const info = await this.pub.readContract({ ...a, functionName: "capabilityAt", args: [i] });
      const keys = await this.pub.readContract({ ...a, functionName: "versionKeysOf", args: [info.capabilityId] });
      const versions = (await Promise.all(keys.map((k) => this.getVersionByKey(k)))).filter((v): v is CapabilityVersionRecord => v !== null);
      out.push({ capabilityId: info.capabilityId, providerAgentId: info.providerAgentId, latestVersionKey: info.latest, versions });
    }
    return out;
  }

  /**
   * The on-chain catalog: the parsed manifest of each capability's latest usable version
   * (or of every usable version with `all`). Revoked versions, and stored bytes that are not
   * JSON or don't hash to the stored hash, are left out. With `verify`, each manifest must
   * also pass verifyManifestOnChain (more RPC calls).
   */
  async listManifests(o: { all?: boolean; verify?: boolean } = {}): Promise<CapabilityManifest[]> {
    const out: CapabilityManifest[] = [];
    for (const c of await this.listCapabilities()) {
      const picked = o.all
        ? c.versions.filter((v) => v.status !== "revoked")
        : c.versions.filter((v) => v.versionKey === c.latestVersionKey && v.status !== "revoked");
      for (const v of picked) {
        if (!v.manifest || sha256Hex(new TextEncoder().encode(v.manifestJson)) !== v.manifestHash) continue;
        if (o.verify && !(await this.verifyManifestOnChain(v.manifest)).ok) continue;
        out.push(v.manifest);
      }
    }
    return out;
  }

  async isPinned(capabilityId: string, version: string, expectedManifestHash: Hex): Promise<boolean> {
    return this.pub.readContract({
      address: this.addresses.capabilityRegistry,
      abi: capabilityRegistryAbi,
      functionName: "isPinned",
      args: [capabilityId, version, expectedManifestHash],
    });
  }

  /** The publish arguments and the provider's ML-DSA-87 signature, without sending. */
  preparePublish(manifest: CapabilityManifest, providerAgentId: bigint, provider: Pick<MessageSigner, "pqc">) {
    const problems = manifestProblems(manifest);
    if (problems.length) throw new Error(`manifest is not valid: ${problems.join("; ")}`);
    const bytes = canonicalBytes(manifest);
    const input = {
      capabilityId: manifest.capabilityId,
      version: manifest.version,
      providerAgentId,
      priceWei: qorAmountToWei(manifest.pricing.amount),
      x402TermsHash: x402TermsHash(manifest.x402),
      manifest: `0x${Buffer.from(bytes).toString("hex")}` as Hex,
    };
    const message = publishMessage(this.chainId, this.addresses.capabilityRegistry, { ...input, manifestHash: manifestHash(manifest) });
    return { input, signature: signBytes(provider, message), manifestHash: manifestHash(manifest), versionKey: versionKey(input.capabilityId, input.version) };
  }

  publishCall(input: ReturnType<RegistryClient["preparePublish"]>["input"], signature: Hex): Call {
    return { address: this.addresses.capabilityRegistry, abi: capabilityRegistryAbi, functionName: "publish", args: [input, signature] };
  }

  /**
   * Publish a manifest version. `sender` is the provider's account or its identity owner;
   * `provider` holds the provider's ML-DSA-87 key, which signs the publish message.
   */
  async publishCapability(
    sender: UnifiedAccount,
    manifest: CapabilityManifest,
    providerAgentId: bigint,
    provider: Pick<MessageSigner, "pqc">,
  ): Promise<{ versionKey: Hex; manifestHash: Hex; tx: TxResult }> {
    const p = this.preparePublish(manifest, providerAgentId, provider);
    const tx = await this.send(sender, this.publishCall(p.input, p.signature));
    return { versionKey: p.versionKey, manifestHash: p.manifestHash, tx };
  }

  private versionCall(fn: "deprecateVersion" | "revokeVersion", capabilityId: string, version: string, reason: string): Call {
    return { address: this.addresses.capabilityRegistry, abi: capabilityRegistryAbi, functionName: fn, args: [capabilityId, version, reason] };
  }

  deprecateVersion(sender: UnifiedAccount, capabilityId: string, version: string, reason: string): Promise<TxResult> {
    return this.send(sender, this.versionCall("deprecateVersion", capabilityId, version, reason));
  }

  revokeVersion(sender: UnifiedAccount, capabilityId: string, version: string, reason: string): Promise<TxResult> {
    return this.send(sender, this.versionCall("revokeVersion", capabilityId, version, reason));
  }

  setLatestVersion(sender: UnifiedAccount, capabilityId: string, version: string): Promise<TxResult> {
    return this.send(sender, { address: this.addresses.capabilityRegistry, abi: capabilityRegistryAbi, functionName: "setLatest", args: [capabilityId, version] });
  }

  /**
   * Check a manifest against the chain: it is published under its (id, version), not
   * revoked, byte-identical to the stored copy, its price and x402 terms match, the provider
   * identity is live and holds the providerId, the provider's on-chain ML-DSA-87 key is the
   * one the identity registered and, when given, `signature` verifies under that key.
   */
  async verifyManifestOnChain(m: CapabilityManifest, opts: { signature?: Hex } = {}): Promise<ManifestVerification> {
    const vk = versionKey(m.capabilityId, m.version);
    const checks: ManifestCheck[] = [];
    const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, ...(detail ? { detail } : {}) });
    const problems = manifestProblems(m);
    add("well-formed", problems.length === 0, problems.join("; ") || undefined);

    const onChain = await this.getVersionByKey(vk);
    if (!onChain) {
      add("published", false, `${m.capabilityId}@${m.version} is not in the registry`);
      return { ok: false, versionKey: vk, checks };
    }
    add("published", true, `${m.capabilityId}@${m.version}`);
    add("not revoked", onChain.status !== "revoked", onChain.status);
    const local = manifestHash(m);
    add("manifest hash", local === onChain.manifestHash, `${local} vs ${onChain.manifestHash}`);
    add("stored bytes", sha256Hex(new TextEncoder().encode(onChain.manifestJson)) === onChain.manifestHash, "sha-256 of the stored manifest");
    let price: bigint | undefined;
    try {
      price = qorAmountToWei(m.pricing.amount);
    } catch {
      price = undefined;
    }
    add("price", price === onChain.priceWei, `${onChain.priceWei} wei on chain`);
    add("x402 terms", x402TermsHash(m.x402) === onChain.x402TermsHash);

    const provider = (await this.getIdentity(onChain.providerAgentId)) ?? undefined;
    if (!provider) {
      add("provider identity", false, `agent ${onChain.providerAgentId} not found`);
      return { ok: false, versionKey: vk, checks, onChain };
    }
    add("provider identity", !provider.revoked && provider.qorAddress === m.providerId, `agent ${provider.agentId} ${provider.qorAddress}`);
    const key = await this.pqcKeyOf(provider.evmAddress);
    add("provider key", key.registered && key.proven && keccak256(key.pubkey) === provider.mldsaKeyRef, "on-chain ML-DSA-87 key matches the identity");
    if (opts.signature) add("manifest signature", verifyManifest(m, opts.signature, key.pubkey), "ML-DSA-87 over qorax:manifest:v1");
    return { ok: checks.every((c) => c.ok), versionKey: vk, checks, onChain, provider };
  }

  /** Every CapabilityPublished event in a block range, scanned in windows the node accepts. */
  async scanCapabilityEvents(fromBlock: bigint, toBlock?: bigint, chunk = LOG_CHUNK) {
    const end = toBlock ?? (await this.pub.getBlockNumber());
    const out = [];
    for (let start = fromBlock; start <= end; start += chunk) {
      const stop = start + chunk - 1n < end ? start + chunk - 1n : end;
      out.push(
        ...(await this.pub.getContractEvents({
          address: this.addresses.capabilityRegistry,
          abi: capabilityRegistryAbi,
          fromBlock: start,
          toBlock: stop,
        })),
      );
    }
    return out;
  }

  // ---------------------------------------------------------------- grants

  private grantFrom(h: Hex, g: {
    taskId: Hex;
    owner: Address;
    issuer: Address;
    agent: Address;
    parent: Hex;
    depth: number;
    revoked: boolean;
    maxCalls: number;
    expiresAt: bigint;
    createdAt: bigint;
    budget: bigint;
    perCallCap: bigint;
    delegated: bigint;
    nonce: bigint;
    capabilities: readonly Hex[];
  }): GrantRecord {
    return { ...g, grantHash: h, expiresAt: num(g.expiresAt), createdAt: num(g.createdAt), capabilities: [...g.capabilities] };
  }

  /** The hash PolicyManager will give a root grant recorded by `owner`. */
  rootGrantHash(owner: Address, t: GrantTerms): Hex {
    return grantHash(this.chainId, this.addresses.policyManager, getAddress(owner), ROOT_PARENT, t);
  }

  async recordGrant(owner: UnifiedAccount, t: GrantTerms): Promise<{ grantHash: Hex; tx: TxResult }> {
    const tx = await this.send(owner, { address: this.addresses.policyManager, abi: policyManagerAbi, functionName: "recordGrant", args: [t] });
    return { grantHash: this.rootGrantHash(owner.evm as Address, t), tx };
  }

  async delegateGrant(grantee: UnifiedAccount, parent: Hex, t: GrantTerms): Promise<{ grantHash: Hex; tx: TxResult }> {
    const p = await this.getGrant(parent);
    if (!p) throw new Error(`unknown parent grant ${parent}`);
    const tx = await this.send(grantee, { address: this.addresses.policyManager, abi: policyManagerAbi, functionName: "delegate", args: [parent, t] });
    return { grantHash: grantHash(this.chainId, this.addresses.policyManager, p.owner, parent, t), tx };
  }

  revokeGrant(sender: UnifiedAccount, h: Hex): Promise<TxResult> {
    return this.send(sender, { address: this.addresses.policyManager, abi: policyManagerAbi, functionName: "revoke", args: [h] });
  }

  async getGrant(h: Hex): Promise<GrantRecord | null> {
    try {
      const g = await this.pub.readContract({ address: this.addresses.policyManager, abi: policyManagerAbi, functionName: "getGrant", args: [h] });
      return this.grantFrom(h, g);
    } catch (e) {
      if (revertReason(e)?.startsWith("UnknownGrant")) return null;
      throw e;
    }
  }

  isGrantActive(h: Hex): Promise<boolean> {
    return this.pub.readContract({ address: this.addresses.policyManager, abi: policyManagerAbi, functionName: "isActive", args: [h] });
  }

  /** What the gateway asks before serving one call under a grant. */
  authorizes(h: Hex, agent: Address, capabilityVersionKey: Hex, amountWei: bigint): Promise<boolean> {
    return this.pub.readContract({
      address: this.addresses.policyManager,
      abi: policyManagerAbi,
      functionName: "authorizes",
      args: [h, agent, capabilityVersionKey, amountWei],
    });
  }

  // ---------------------------------------------------------------- receipts

  anchorReceipt(signer: UnifiedAccount, receiptId: Hex, commitment: Hex): Promise<TxResult> {
    return this.send(signer, { address: this.addresses.receiptRegistry, abi: receiptRegistryAbi, functionName: "anchor", args: [receiptId, commitment] });
  }

  /** Anchor a batch under one ML-DSA-87 signature by `signer`; any funded account can relay it. */
  async anchorReceiptBatch(
    relayer: UnifiedAccount,
    signer: Pick<MessageSigner, "pqc"> & { evm: string },
    receiptIds: Hex[],
    commitments: Hex[],
  ): Promise<{ batchRoot: Hex; tx: TxResult }> {
    const root = receiptBatchRoot(receiptIds, commitments);
    const sig = signBytes(signer, receiptBatchMessage(this.chainId, this.addresses.receiptRegistry, getAddress(signer.evm), root));
    const tx = await this.send(relayer, {
      address: this.addresses.receiptRegistry,
      abi: receiptRegistryAbi,
      functionName: "anchorBatch",
      args: [getAddress(signer.evm), receiptIds, commitments, sig],
    });
    return { batchRoot: root, tx };
  }

  async getReceiptAnchor(receiptId: Hex): Promise<ReceiptAnchor | null> {
    try {
      const a = await this.pub.readContract({ address: this.addresses.receiptRegistry, abi: receiptRegistryAbi, functionName: "getAnchor", args: [receiptId] });
      return { receiptId, commitment: a.commitment, signer: a.signer, anchoredAt: num(a.anchoredAt), batchRoot: a.batchRoot };
    } catch (e) {
      if (revertReason(e)?.startsWith("UnknownReceipt")) return null;
      throw e;
    }
  }

  verifyReceiptCommitment(receiptId: Hex, commitment: Hex): Promise<boolean> {
    return this.pub.readContract({
      address: this.addresses.receiptRegistry,
      abi: receiptRegistryAbi,
      functionName: "verifyCommitment",
      args: [receiptId, commitment],
    });
  }

  // ---------------------------------------------------------------- deliverables

  /**
   * The task's agent anchors a deliverable, signing it with its own ML-DSA-87 key. The token
   * is minted to the task owner.
   */
  async anchorDeliverable(
    agent: UnifiedAccount,
    d: { taskId: Hex; contentHash: Hex; sealedHash: Hex; uri: string },
  ): Promise<{ tokenId: bigint; tx: TxResult }> {
    const msg = deliverableMessage(this.chainId, this.addresses.deliverableRegistry, d.taskId, d.contentHash, d.sealedHash, d.uri);
    const tx = await this.send(agent, {
      address: this.addresses.deliverableRegistry,
      abi: deliverableRegistryAbi,
      functionName: "anchor",
      args: [d.taskId, d.contentHash, d.sealedHash, d.uri, signBytes(agent, msg)],
    });
    const [ev] = parseEventLogs({ abi: deliverableRegistryAbi, logs: tx.logs, eventName: "DeliverableAnchored" });
    return { tokenId: ev!.args.tokenId, tx };
  }

  acceptDeliverable(owner: UnifiedAccount, tokenId: bigint): Promise<TxResult> {
    return this.send(owner, { address: this.addresses.deliverableRegistry, abi: deliverableRegistryAbi, functionName: "accept", args: [tokenId] });
  }

  async getDeliverable(tokenId: bigint): Promise<DeliverableRecord | null> {
    try {
      const d = await this.pub.readContract({
        address: this.addresses.deliverableRegistry,
        abi: deliverableRegistryAbi,
        functionName: "deliverables",
        args: [tokenId],
      });
      return { ...d, tokenId, anchoredAt: num(d.anchoredAt), acceptedAt: num(d.acceptedAt) };
    } catch (e) {
      if (revertReason(e)?.startsWith("UnknownDeliverable")) return null;
      throw e;
    }
  }

  /** The token of a (task, content) pair, or 0n. */
  deliverableTokenOf(taskId: Hex, contentHash: Hex): Promise<bigint> {
    return this.pub.readContract({
      address: this.addresses.deliverableRegistry,
      abi: deliverableRegistryAbi,
      functionName: "tokenOf",
      args: [taskId, contentHash],
    });
  }
}

/** eth_getLogs on the public node accepts at most this many blocks per call. */
export const LOG_CHUNK = 10_000n;

/** ML-DSA-87 signature over a hex message, as 0x hex. */
function signBytes(signer: Pick<MessageSigner, "pqc">, message: Hex): Hex {
  return `0x${Buffer.from(pqcSign(signer.pqc.secretKey, hexToBytes(message))).toString("hex")}`;
}

/** A client for `net` with the deployed (or env-overridden) addresses. */
export function registryClient(net: QoreNetwork, addresses: RegistryAddresses = registryAddresses(net), pub?: PublicClient): RegistryClient {
  return new RegistryClient(net, addresses, pub);
}
