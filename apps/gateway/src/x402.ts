/**
 * Server side of the "qorechain-exact" x402 scheme (see packages/core/src/x402.ts for the
 * wire format). A capability answered at POST /x402/<id> without payment returns 402 with
 * its PaymentRequirements; with X-PAYMENT it is served only when:
 *
 *  1. the header is a qorechain-exact payment for this network;
 *  2. its ML-DSA-87 envelope verifies against the payer's key REGISTERED ON CHAIN, is
 *     addressed to the gateway, unexpired and its nonce unused;
 *  3. the envelope binds this resource, this payTo, at least the price, the tx hash in the
 *     payload and the SHA-256 of this exact request body;
 *  4. the tx hash was not used before (in-memory ledger, see below);
 *  5. on chain: the tx succeeded, is a plain native transfer to payTo of at least the
 *     price, has enough confirmations, is not older than maxPaymentAgeSeconds, and was
 *     sent by the EVM address of the envelope's signer.
 *
 * The ledger is in memory: a restart forgets which tx hashes were used. The age limit
 * bounds the damage (only payments younger than maxPaymentAgeSeconds could be reused
 * after a restart), and a payment whose receipt is already anchored in ReceiptRegistry is
 * refused whatever the ledger says (see x402-receipts in @qorax/core).
 *
 * The terms (who is paid, how much) come from CapabilityRegistry when a registry is
 * configured: the gateway sells only the version its code serves, only while that version
 * is pinned to its manifest and not revoked, and only under the terms the provider signed.
 * Without a registry it falls back to the local price list (tests, other chains).
 */
import { createPublicClient, getAddress, http, type Address, type Hex } from "viem";
import {
  NonceStore,
  QORECHAIN_EXACT,
  X402_ENVELOPE_TO,
  X402_ENVELOPE_TYPE,
  X402_VERSION,
  bodyHash,
  decodeX402Header,
  evmAddressOfQor,
  evmChain,
  uqorToWei,
  verifyEnvelope,
  versionKey,
  type CapabilityVersionRecord,
  type PaymentPayload,
  type PaymentRequirements,
  type QoreExactExtra,
  type QoreNetwork,
  type X402ReceiptBook,
  type X402Terms,
} from "@qorax/core";
import type { CapabilityManifest } from "./capabilities.ts";
import type { L2PaymentConfig } from "./x402-l2.ts";

export type { X402Terms };

/** What the gateway reads from the EVM lane to check a payment. */
export interface X402ChainReader {
  getTransaction(hash: Hex): Promise<{ from: Address; to: Address | null; value: bigint; input: Hex } | null>;
  getTransactionReceipt(hash: Hex): Promise<{ status: "success" | "reverted"; blockNumber: bigint } | null>;
  getBlockNumber(): Promise<bigint>;
  /** Unix seconds. */
  getBlockTimestamp(blockNumber: bigint): Promise<bigint>;
}

export function viemChainReader(net: QoreNetwork): X402ChainReader {
  const pub = createPublicClient({ chain: evmChain(net), transport: http() });
  const missing = (e: unknown) => /not found|could not be found/i.test((e as Error)?.message ?? "");
  return {
    async getTransaction(hash) {
      try {
        const t = await pub.getTransaction({ hash });
        return { from: t.from, to: t.to, value: t.value, input: t.input };
      } catch (e) {
        if (missing(e)) return null;
        throw e;
      }
    },
    async getTransactionReceipt(hash) {
      try {
        const r = await pub.getTransactionReceipt({ hash });
        return { status: r.status, blockNumber: r.blockNumber };
      } catch (e) {
        if (missing(e)) return null;
        throw e;
      }
    },
    getBlockNumber: () => pub.getBlockNumber(),
    getBlockTimestamp: async (blockNumber) => (await pub.getBlock({ blockNumber })).timestamp,
  };
}

/** The CapabilityRegistry reads the gateway needs (RegistryClient implements them). */
export interface X402Registry {
  readonly addresses: { capabilityRegistry: Address };
  getCapabilityVersion(capabilityId: string, version: string): Promise<CapabilityVersionRecord | null>;
  isPinned(capabilityId: string, version: string, manifestHash: Hex): Promise<boolean>;
}

export interface X402Config {
  /**
   * Who is paid without a registry: PROVIDER_ADDRESS. With a registry the payee is the
   * manifest's x402.payTo. The route answers 503 with neither.
   */
  payTo?: Address;
  chain: X402ChainReader;
  /** Read the terms from CapabilityRegistry (the default in server.ts and the hosted function). */
  registry?: X402Registry;
  /** The provider identity the gateway sells as (its qor1 address): other providers' manifests are refused. */
  providerId?: string;
  /** How long a good registry read is reused, seconds (default 30): a revocation bites within this. */
  termsCacheSeconds?: number;
  /** Queues each served call's receipt for anchoring in ReceiptRegistry. */
  receipts?: X402ReceiptBook;
  /** ReceiptRegistry.isAnchored: a payment whose receipt is anchored was already used. */
  isReceiptAnchored?: (receiptId: Hex) => Promise<boolean>;
  /** Default 1: CometBFT blocks are final once committed. */
  minConfirmations?: number;
  /** Default 900 s. */
  maxPaymentAgeSeconds?: number;
  /** Default 300 s. */
  maxTimeoutSeconds?: number;
  /** Also offer "qorechain-l2" (the QoreAgent L2) next to "qorechain-exact". See x402-l2.ts. */
  l2?: L2PaymentConfig;
}

export const x402Resource = (capabilityId: string) => `/x402/${capabilityId}`;

/** Terms from the local price list (no registry configured). */
export function x402TermsFor(cap: CapabilityManifest, payTo: Address, network: string): X402Terms {
  return {
    scheme: QORECHAIN_EXACT,
    network: network as X402Terms["network"],
    resource: x402Resource(cap.id),
    // Checksummed whatever case PROVIDER_ADDRESS was written in.
    payTo: getAddress(payTo.toLowerCase()),
    maxAmountRequired: uqorToWei(BigInt(cap.priceUqor)).toString(),
    asset: "native",
  };
}

/** Where a 402's terms come from, put into its `extra` so the payer can check them on chain. */
export type RegistryExtra = Required<Pick<QoreExactExtra, "capabilityId" | "version" | "versionKey" | "manifestHash" | "capabilityRegistry">>;

export type TermsVerdict =
  | { ok: true; terms: X402Terms; priceWei: bigint; registry?: RegistryExtra }
  | { ok: false; status: 410 | 503; reason: string };

/**
 * The terms a capability is sold under right now. With a registry: the version this
 * gateway's code serves (capabilities.ts) must be published, not revoked, pinned to its
 * stored manifest and published by this provider; the terms are the manifest's own x402
 * terms. Good reads are cached for `termsCacheSeconds`; failures are not (fail closed).
 */
export function x402TermsSource(cfg: X402Config, network: string, now: () => number = () => Math.floor(Date.now() / 1000)) {
  const cache = new Map<string, { at: number; verdict: TermsVerdict & { ok: true } }>();
  const ttl = cfg.termsCacheSeconds ?? 30;
  return async (cap: CapabilityManifest): Promise<TermsVerdict> => {
    const reg = cfg.registry;
    if (!reg) {
      if (!cfg.payTo) return { ok: false, status: 503, reason: "x402 needs PROVIDER_ADDRESS (who gets paid) or a CapabilityRegistry" };
      return { ok: true, terms: x402TermsFor(cap, cfg.payTo, network), priceWei: uqorToWei(BigInt(cap.priceUqor)) };
    }
    const key = `${cap.id}@${cap.version}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttl) return hit.verdict;
    let v: CapabilityVersionRecord | null;
    let pinned = false;
    try {
      v = await reg.getCapabilityVersion(cap.id, cap.version);
      if (v) pinned = await reg.isPinned(cap.id, cap.version, v.manifestHash);
    } catch (e) {
      return { ok: false, status: 503, reason: `could not read CapabilityRegistry: ${(e as Error).message}` };
    }
    if (!v) return { ok: false, status: 503, reason: `${key} is not published in CapabilityRegistry; this gateway sells only registered versions` };
    if (v.status === "revoked") return { ok: false, status: 410, reason: `${key} is revoked in CapabilityRegistry` };
    if (!v.manifest) return { ok: false, status: 503, reason: `${key}: the stored manifest is not JSON` };
    if (!pinned) return { ok: false, status: 410, reason: `${key} is not pinned to its manifest (isPinned is false: the version or its provider is revoked)` };
    if (cfg.providerId && v.manifest.providerId !== cfg.providerId) return { ok: false, status: 503, reason: `${key} is published by another provider (${v.manifest.providerId})` };
    const terms = v.manifest.x402;
    if (!terms || BigInt(terms.maxAmountRequired) !== v.priceWei) return { ok: false, status: 503, reason: `${key}: the manifest's x402 terms do not match its registered price` };
    const verdict = {
      ok: true as const,
      terms,
      priceWei: v.priceWei,
      registry: { capabilityId: cap.id, version: cap.version, versionKey: versionKey(cap.id, cap.version), manifestHash: v.manifestHash, capabilityRegistry: reg.addresses.capabilityRegistry },
    };
    cache.set(key, { at: now(), verdict });
    return verdict;
  };
}

export function paymentRequirements(
  cap: CapabilityManifest,
  terms: X402Terms,
  cfg: Pick<X402Config, "minConfirmations" | "maxPaymentAgeSeconds" | "maxTimeoutSeconds"> & { evmChainId: number },
  registry?: RegistryExtra,
): PaymentRequirements {
  return {
    scheme: terms.scheme,
    network: terms.network,
    maxAmountRequired: terms.maxAmountRequired,
    resource: terms.resource,
    description: cap.description,
    mimeType: "application/json",
    payTo: terms.payTo,
    maxTimeoutSeconds: cfg.maxTimeoutSeconds ?? 300,
    asset: terms.asset,
    extra: {
      evmChainId: cfg.evmChainId,
      minConfirmations: cfg.minConfirmations ?? 1,
      maxPaymentAgeSeconds: cfg.maxPaymentAgeSeconds ?? 900,
      envelopeType: X402_ENVELOPE_TYPE,
      envelopeTo: X402_ENVELOPE_TO,
      capability: { id: cap.id, version: cap.version },
      priceUqor: (BigInt(terms.maxAmountRequired) / uqorToWei(1n)).toString(),
      ...(registry ?? {}),
    },
  };
}

/**
 * Which payment tx hashes are spent. A hash is locked while its request runs, committed
 * when the capability was served, and released when anything failed, so a payment is
 * spent exactly once and a failed call can be retried with the same payment.
 */
export class PaymentLedger {
  private readonly pending = new Set<string>();
  private readonly used = new Map<string, number>();

  constructor(private readonly keepSeconds = 3600) {}

  lock(hash: string, now: number): "ok" | "used" | "in-flight" {
    for (const [h, at] of this.used) if (at < now - this.keepSeconds) this.used.delete(h);
    const k = hash.toLowerCase();
    if (this.used.has(k)) return "used";
    if (this.pending.has(k)) return "in-flight";
    this.pending.add(k);
    return "ok";
  }

  commit(hash: string, now: number): void {
    const k = hash.toLowerCase();
    this.pending.delete(k);
    this.used.set(k, now);
  }

  release(hash: string): void {
    this.pending.delete(hash.toLowerCase());
  }
}

export interface VerifiedPayment {
  txHash: Hex;
  /** The payer's EVM address (tx sender). */
  payer: Address;
  /** The envelope signer's qor1 address. */
  signer: string;
  amountWei: bigint;
}

export interface VerifyContext {
  chainId: string;
  publicKeyOf: (address: string) => Promise<Uint8Array | undefined>;
  nonces: NonceStore;
  ledger: PaymentLedger;
  chain: X402ChainReader;
  now: number;
  /** ReceiptRegistry.isAnchored: survives restarts, unlike the ledger. */
  isReceiptAnchored?: (receiptId: Hex) => Promise<boolean>;
}

type Verdict = { ok: true; payment: VerifiedPayment } | { ok: false; reason: string };

const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Check an X-PAYMENT header against the requirements and the exact request body. On
 * success the tx hash is LOCKED in the ledger: the caller must commit or release it.
 */
export async function verifyX402Payment(header: string, req: PaymentRequirements, requestBody: string, ctx: VerifyContext): Promise<Verdict> {
  let p: PaymentPayload;
  try {
    p = decodeX402Header<PaymentPayload>(header);
  } catch {
    return { ok: false, reason: "X-PAYMENT is not base64 JSON" };
  }
  if (p?.x402Version !== X402_VERSION) return { ok: false, reason: "unsupported x402Version" };
  if (p.scheme !== req.scheme) return { ok: false, reason: `unsupported scheme "${p.scheme}"` };
  if (p.network !== req.network) return { ok: false, reason: `wrong network "${p.network}"` };
  const txHash = p.payload?.txHash;
  const env = p.payload?.envelope;
  if (typeof txHash !== "string" || !HASH_RE.test(txHash) || !env) return { ok: false, reason: "payload needs a txHash and an envelope" };

  // The signature first, so junk never costs a chain query or a ledger slot.
  const v = await verifyEnvelope(env, { chainId: ctx.chainId, expectedTo: X402_ENVELOPE_TO, expectedType: X402_ENVELOPE_TYPE, publicKeyOf: ctx.publicKeyOf, nonces: ctx.nonces, now: ctx.now });
  if (!v.ok) return { ok: false, reason: `payment envelope: ${v.reason}` };

  const b = env.body;
  const required = BigInt(req.maxAmountRequired);
  let claimed: bigint;
  try {
    claimed = BigInt(b?.amount);
  } catch {
    return { ok: false, reason: "envelope amount is not an integer" };
  }
  if (b.resource !== req.resource) return { ok: false, reason: `envelope is for ${b.resource}, not ${req.resource}` };
  if (typeof b.payTo !== "string" || b.payTo.toLowerCase() !== req.payTo.toLowerCase()) return { ok: false, reason: "envelope pays someone else" };
  if (typeof b.txHash !== "string" || b.txHash.toLowerCase() !== txHash.toLowerCase()) return { ok: false, reason: "envelope signs another transaction" };
  if (claimed < required) return { ok: false, reason: `envelope amount ${claimed} is below the price ${required}` };
  if (b.bodyHash !== bodyHash(requestBody)) return { ok: false, reason: "the request body is not the one the payment was signed for" };

  let signerEvm: Address;
  try {
    signerEvm = evmAddressOfQor(env.from);
  } catch {
    return { ok: false, reason: "signer is not a qor1 address" };
  }

  const lock = ctx.ledger.lock(txHash, ctx.now);
  if (lock === "used") return { ok: false, reason: "payment already used: this transaction paid for an earlier request" };
  if (lock === "in-flight") return { ok: false, reason: "payment is being used by another request right now" };

  const fail = (reason: string): Verdict => {
    ctx.ledger.release(txHash);
    return { ok: false, reason };
  };
  try {
    if (await ctx.isReceiptAnchored?.(txHash as Hex)) return fail("payment already used: its receipt is anchored in ReceiptRegistry");
    const [tx, receipt, head] = await Promise.all([ctx.chain.getTransaction(txHash as Hex), ctx.chain.getTransactionReceipt(txHash as Hex), ctx.chain.getBlockNumber()]);
    if (!tx || !receipt) return fail("payment transaction not found (not mined yet?)");
    if (receipt.status !== "success") return fail("payment transaction reverted");
    if (!tx.to || tx.to.toLowerCase() !== req.payTo.toLowerCase()) return fail("payment went to another address");
    if (tx.input !== "0x") return fail("payment is not a plain native transfer");
    if (tx.value < required) return fail(`payment of ${tx.value} wei is below the price ${required}`);
    if (tx.value < claimed) return fail("payment is smaller than the envelope says");
    if (tx.from.toLowerCase() !== signerEvm.toLowerCase()) return fail("payment was sent by someone other than the envelope's signer");
    const confirmations = head - receipt.blockNumber + 1n;
    const min = BigInt(req.extra.minConfirmations);
    if (confirmations < min) return fail(`payment has ${confirmations} of ${min} confirmations`);
    const minedAt = await ctx.chain.getBlockTimestamp(receipt.blockNumber);
    if (BigInt(ctx.now) - minedAt > BigInt(req.extra.maxPaymentAgeSeconds)) return fail(`payment is older than ${req.extra.maxPaymentAgeSeconds} s`);
    return { ok: true, payment: { txHash: txHash as Hex, payer: getAddress(tx.from), signer: env.from, amountWei: tx.value } };
  } catch (e) {
    return fail(`could not check the payment on chain: ${(e as Error).message}`);
  }
}
