/**
 * Pay-per-call over HTTP, following x402's HTTP shapes (402 + PaymentRequirements, the
 * X-PAYMENT request header, the X-PAYMENT-RESPONSE answer header) with a custom QoreChain
 * scheme, "qorechain-exact". It is NOT the standard x402 "exact" scheme and does not work
 * with x402 facilitators: the payment is a native QOR transfer on the EVM lane, proven by
 * its transaction hash plus an ML-DSA-87 envelope from the payer's key registered on chain.
 *
 *   X-PAYMENT = base64(JSON { x402Version: 1, scheme: "qorechain-exact", network,
 *                             payload: { txHash, envelope } })
 *   envelope  = signEnvelope(payer, { type: "x402-payment", to: "gateway",
 *                 body: { resource, txHash, amount, payTo, bodyHash } })
 *
 * The envelope's own nonce and expiresAt are the payment's nonce and expiry; bodyHash
 * (SHA-256 of the exact request body) ties the payment to this one request.
 */
import { createHash } from "node:crypto";
import { MAX_EVM_WINDOW_TARGETS, toEvmAddress } from "@qorechain/evm";
import { createPublicClient, createWalletClient, getAddress, http, isAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { MessageSigner, UnifiedAccount } from "./accounts.ts";
import type { L2Client, L2Receipt } from "./l2.ts";
import { signEnvelope, type Envelope } from "./envelope.ts";
import { evmChain, txUrl, type QoreNetwork } from "./network.ts";
import { WEI_PER_UQOR } from "./units.ts";
import { openWindow, windowStatus } from "./window.ts";

export const X402_VERSION = 1;
export const QORECHAIN_EXACT = "qorechain-exact";
/**
 * The same terms paid on the QoreAgent L2 (see l2.ts): an instant, sequencer-signed receipt
 * for a payer-signed cumulative voucher, settled to L1 in batches.
 */
export const QORECHAIN_L2 = "qorechain-l2";
export const X402_ENVELOPE_TYPE = "x402-payment";
/** The envelope's `to`: the gateway, like every other agent-to-gateway message. */
export const X402_ENVELOPE_TO = "gateway";
/**
 * Written into x402 usage receipts where TaskEscrow's address would be: no contract has
 * this address, so an x402 receipt (already paid directly) can never be settled again.
 */
export const X402_RECEIPT_DOMAIN: Address = "0x0000000000000000000000000000000000000402";

/** What the server asks for, one entry of a 402 answer's `accepts`. */
export interface PaymentRequirements {
  scheme: typeof QORECHAIN_EXACT | typeof QORECHAIN_L2;
  /** The Cosmos chain id, e.g. "qorechain-diana". */
  network: string;
  /** Wei (18 decimals), as a decimal string. */
  maxAmountRequired: string;
  /** Path of the paid resource, e.g. /x402/research.competitors. */
  resource: string;
  description: string;
  mimeType: string;
  payTo: Address;
  maxTimeoutSeconds: number;
  asset: "native";
  extra: QoreExactExtra;
}

export interface QoreExactExtra {
  evmChainId: number;
  /** Blocks the payment must have, counting its own. */
  minConfirmations: number;
  /** Older payments are refused (bounds the in-memory replay ledger). */
  maxPaymentAgeSeconds: number;
  envelopeType: typeof X402_ENVELOPE_TYPE;
  envelopeTo: string;
  capability: { id: string; version: string };
  priceUqor: string;
  /**
   * Where the terms come from, when the gateway reads them from CapabilityRegistry: the
   * payer can run verifyManifestOnChain and compare x402TermsHash before paying.
   */
  capabilityId?: string;
  version?: string;
  versionKey?: Hex;
  manifestHash?: Hex;
  capabilityRegistry?: Address;
  /** On a "qorechain-l2" offer: where to pay and which bonded sequencer's receipt is accepted. */
  l2?: L2OfferExtra;
}

export interface L2OfferExtra {
  /** The AgentRollup settlement contract. */
  rollup: Address;
  /** Base URL of the sequencer API (POST {sequencerUrl}/l2/pay). */
  sequencerUrl: string;
  /** keccak256 of the sequencer's ML-DSA-87 public key, bonded in AgentRollup. */
  sequencerId: Hex;
  /** Receipts older than this are refused. */
  maxReceiptAgeSeconds: number;
}

/** The body of a 402 answer. */
export interface PaymentRequired {
  x402Version: typeof X402_VERSION;
  accepts: PaymentRequirements[];
  error?: string;
}

/** What the payer signs. */
export interface X402PaymentBody {
  resource: string;
  txHash: Hex;
  /** Wei paid, decimal string. */
  amount: string;
  payTo: Address;
  /** 0x SHA-256 of the exact request body. */
  bodyHash: Hex;
}

export interface QoreExactPayload {
  txHash: Hex;
  envelope: Envelope<X402PaymentBody>;
}

/** Decoded X-PAYMENT header. */
export interface PaymentPayload {
  x402Version: typeof X402_VERSION;
  scheme: typeof QORECHAIN_EXACT;
  network: string;
  payload: QoreExactPayload;
}

/** Decoded X-PAYMENT-RESPONSE header. */
export interface PaymentResponse {
  success: boolean;
  transaction: Hex;
  network: string;
  /** The payer's 0x address. */
  payer: Address;
}

/** The 0x address of an eth-native qor1 account: the same 20 bytes, checksummed. */
export const evmAddressOfQor = (qor1: string): Address => getAddress(toEvmAddress(qor1));

export const encodeX402Header = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

export function decodeX402Header<T>(header: string): T {
  const text = Buffer.from(header.trim(), "base64").toString("utf8");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("the header is not base64 JSON");
  }
}

export function bodyHash(body: string | Uint8Array | undefined | null): Hex {
  return `0x${createHash("sha256").update(body ?? "").digest("hex")}`;
}

/** Sign the payment for one request and build its X-PAYMENT header. */
export function signX402Payment(
  signer: MessageSigner,
  chainId: string,
  req: Pick<PaymentRequirements, "resource" | "payTo" | "network" | "scheme">,
  payment: { txHash: Hex; amountWei: bigint },
  body: string,
  ttlSeconds = 300,
): { header: string; payload: PaymentPayload } {
  const envelope = signEnvelope<X402PaymentBody>(signer, {
    chainId,
    to: X402_ENVELOPE_TO,
    type: X402_ENVELOPE_TYPE,
    taskId: req.resource,
    body: { resource: req.resource, txHash: payment.txHash, amount: payment.amountWei.toString(), payTo: req.payTo, bodyHash: bodyHash(body) },
    ttlSeconds,
  });
  const payload: PaymentPayload = { x402Version: X402_VERSION, scheme: QORECHAIN_EXACT, network: req.network, payload: { txHash: payment.txHash, envelope } };
  return { header: encodeX402Header(payload), payload };
}

export function decodePaymentResponse(res: Response): PaymentResponse | undefined {
  const h = res.headers.get("x-payment-response");
  return h ? decodeX402Header<PaymentResponse>(h) : undefined;
}

export class X402Error extends Error {}

export type X402Event =
  | { type: "required"; requirement: PaymentRequirements }
  | { type: "window"; txHash: string; url: string }
  | { type: "paid"; txHash: Hex; url: string; amountWei: string; payTo: Address }
  | { type: "sent"; header: string; attempt: number }
  | { type: "retry"; reason: string }
  | { type: "paid-l2"; txId: Hex; amountWei: string; payTo: Address; cumulativeWei: string; sequencedAt: number };

export interface X402Payer {
  net: QoreNetwork;
  account: UnifiedAccount;
  /** The most this payer pays for one request, in wei. A higher price is refused before paying. */
  maxAmountWei: bigint;
  fetchImpl?: typeof fetch;
  /** Makes the payment and returns its tx hash. Default: a native transfer (payOnChain). */
  pay?: (req: PaymentRequirements) => Promise<Hex>;
  /**
   * Last check before paying, e.g. that the terms are the ones the provider published on
   * chain. Throw (X402Error) to refuse; nothing has been paid at that point.
   */
  verifyRequirement?: (req: PaymentRequirements) => void | Promise<void>;
  onEvent?: (e: X402Event) => void;
  /**
   * Pay over the QoreAgent L2 when the server offers "qorechain-l2" and this payer's L2
   * balance covers the price ("auto", the default), whenever it is offered ("always"), or
   * never.
   */
  l2?: { client: L2Client; prefer?: "auto" | "always" | "never" };
  /** Retries when the server has not seen enough confirmations yet. Default 5, 2 s apart. */
  retries?: number;
  retryDelayMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The first requirement this payer can meet, or undefined. */
export function pickRequirement(required: PaymentRequired, net: QoreNetwork): PaymentRequirements | undefined {
  return required.accepts?.find((a) => a.scheme === QORECHAIN_EXACT && a.network === net.chainId && a.asset === "native" && isAddress(a.payTo, { strict: false }));
}

/** The "qorechain-l2" offer on this payer's network, if the server makes one. */
export function pickL2Requirement(required: PaymentRequired, net: QoreNetwork): PaymentRequirements | undefined {
  return required.accepts?.find(
    (a) => a.scheme === QORECHAIN_L2 && a.network === net.chainId && a.asset === "native" && isAddress(a.payTo, { strict: false }) && Boolean(a.extra?.l2?.rollup),
  );
}

/** The L2 offer to take: offered, allowed, and (in "auto") covered by the payer's L2 balance. */
async function chooseL2(required: PaymentRequired, payer: X402Payer): Promise<PaymentRequirements | undefined> {
  const l2 = payer.l2;
  if (!l2 || l2.prefer === "never") return undefined;
  const req = pickL2Requirement(required, payer.net);
  if (!req) return undefined;
  if (l2.prefer === "always") return req;
  try {
    const b = await l2.client.balance(getAddress(payer.account.evm));
    return b.pending >= BigInt(req.maxAmountRequired) ? req : undefined;
  } catch {
    return undefined; // sequencer unreachable: fall back to paying on L1
  }
}

/** What the payer signs for an L2 payment: the sequencer receipt's id instead of a tx hash. */
export interface X402L2PaymentBody {
  resource: string;
  txId: Hex;
  amount: string;
  payTo: Address;
  bodyHash: Hex;
}

/**
 * Decoded X-PAYMENT header of a "qorechain-l2" payment. The receipt travels by reference
 * (its id; the server fetches the signed receipt from the sequencer, as an L1 server looks
 * a payment up by tx hash) unless `receipt` is inlined: with two ML-DSA-87 signatures an
 * inlined header is about 21 KB, above common 16 KB header limits.
 */
export interface L2PaymentPayload {
  x402Version: typeof X402_VERSION;
  scheme: typeof QORECHAIN_L2;
  network: string;
  payload: { txId: Hex; receipt?: L2Receipt; envelope: Envelope<X402L2PaymentBody> };
}

/** Sign an L2 payment for one request and build its X-PAYMENT header. */
export function signX402L2Payment(
  signer: MessageSigner,
  chainId: string,
  req: Pick<PaymentRequirements, "resource" | "payTo" | "network">,
  receipt: L2Receipt,
  body: string,
  ttlSeconds = 300,
  o: { inlineReceipt?: boolean } = {},
): { header: string; payload: L2PaymentPayload } {
  const envelope = signEnvelope<X402L2PaymentBody>(signer, {
    chainId,
    to: X402_ENVELOPE_TO,
    type: X402_ENVELOPE_TYPE,
    taskId: req.resource,
    body: { resource: req.resource, txId: receipt.txId, amount: receipt.amountWei, payTo: req.payTo, bodyHash: bodyHash(body) },
    ttlSeconds,
  });
  const payload: L2PaymentPayload = {
    x402Version: X402_VERSION,
    scheme: QORECHAIN_L2,
    network: req.network,
    payload: { txId: receipt.txId, ...(o.inlineReceipt ? { receipt } : {}), envelope },
  };
  return { header: encodeX402Header(payload), payload };
}

async function payOverL2(url: string | URL, init: RequestInit, body: string, payer: X402Payer, req: PaymentRequirements, doFetch: typeof fetch): Promise<Response> {
  payer.onEvent?.({ type: "required", requirement: req });
  const amount = BigInt(req.maxAmountRequired);
  if (amount <= 0n) throw new X402Error("the server asked for a non-positive amount");
  if (amount > payer.maxAmountWei) throw new X402Error(`price ${amount} wei is above this payer's limit of ${payer.maxAmountWei} wei`);
  await payer.verifyRequirement?.(req);
  const receipt = await payer.l2!.client.pay(payer.account, getAddress(req.payTo), amount, `x402 ${req.resource}`);
  payer.onEvent?.({ type: "paid-l2", txId: receipt.txId, amountWei: receipt.amountWei, payTo: req.payTo, cumulativeWei: receipt.cumulativeWei ?? "", sequencedAt: receipt.sequencedAt });
  const { header } = signX402L2Payment(payer.account, payer.net.chainId, req, receipt, body);
  payer.onEvent?.({ type: "sent", header, attempt: 1 });
  const headers = new Headers(init.headers);
  headers.set("x-payment", header);
  return doFetch(url, { ...init, headers });
}

/**
 * fetch that pays: on a 402 offering "qorechain-exact" on this payer's network, it pays
 * (opening a scoped window for payTo when needed), signs the envelope and retries with
 * X-PAYMENT. Any other answer is returned as is. The request body must be a string.
 */
export async function x402Fetch(url: string | URL, init: RequestInit = {}, payer: X402Payer): Promise<Response> {
  if (init.body !== undefined && init.body !== null && typeof init.body !== "string") throw new X402Error("x402Fetch needs a string body (it is hashed into the payment)");
  const body = (init.body as string | undefined) ?? "";
  const doFetch = payer.fetchImpl ?? fetch;
  const first = await doFetch(url, init);
  if (first.status !== 402) return first;

  let required: PaymentRequired;
  try {
    required = (await first.clone().json()) as PaymentRequired;
  } catch {
    return first;
  }
  const l2Req = await chooseL2(required, payer);
  if (l2Req) return payOverL2(url, init, body, payer, l2Req, doFetch);
  const req = pickRequirement(required, payer.net);
  if (!req) return first;
  payer.onEvent?.({ type: "required", requirement: req });
  const amount = BigInt(req.maxAmountRequired);
  if (amount <= 0n) throw new X402Error("the server asked for a non-positive amount");
  if (amount > payer.maxAmountWei) throw new X402Error(`price ${amount} wei is above this payer's limit of ${payer.maxAmountWei} wei`);
  await payer.verifyRequirement?.(req);

  const txHash = await (payer.pay ?? ((r: PaymentRequirements) => payOnChain(payer.net, payer.account, r, payer.onEvent)))(req);
  payer.onEvent?.({ type: "paid", txHash, url: txUrl(payer.net, txHash), amountWei: amount.toString(), payTo: req.payTo });

  const tries = (payer.retries ?? 5) + 1;
  let last = first;
  for (let attempt = 1; attempt <= tries; attempt++) {
    const { header } = signX402Payment(payer.account, payer.net.chainId, req, { txHash, amountWei: amount }, body);
    payer.onEvent?.({ type: "sent", header, attempt });
    const headers = new Headers(init.headers);
    headers.set("x-payment", header);
    last = await doFetch(url, { ...init, headers });
    if (last.status !== 402 || attempt === tries) return last;
    const reason = ((await last.clone().json().catch(() => ({}))) as { error?: string }).error ?? "";
    // Only a payment the chain has not caught up with is worth retrying.
    if (!/confirmation|not found|not mined/i.test(reason)) return last;
    payer.onEvent?.({ type: "retry", reason });
    await sleep(payer.retryDelayMs ?? 2000);
  }
  return last;
}

/**
 * Make sure the account's EVM window admits one more transaction to `target` costing up to
 * `neededWei` (value plus maximum fee). Opens a new window when it does not, keeping the
 * targets, transactions and value the old one still allowed, so a live TaskEscrow scope
 * is not lost. Returns the window tx hash when one was opened.
 */
export async function ensureWindowFor(net: QoreNetwork, acc: UnifiedAccount, target: Address, neededWei: bigint): Promise<string | undefined> {
  const neededUqor = ((neededWei + WEI_PER_UQOR - 1n) / WEI_PER_UQOR) * 12n / 10n;
  const w = await windowStatus(net, acc.cosmos);
  const targets = w.allowedTargets.map((t) => t.toLowerCase());
  const t = target.toLowerCase();
  const allowed = targets.length === 0 || targets.includes(t);
  if (w.live && allowed && w.remainingTxs >= 1n && w.remainingValue >= neededUqor) return undefined;

  const keep = w.live && targets.length > 0;
  const nextTargets = keep ? [...new Set([...targets, t])].slice(-MAX_EVM_WINDOW_TARGETS) : [t];
  const res = await openWindow(net, acc, {
    blocks: keep && w.remainingBlocks > 300n ? (w.remainingBlocks > 17_280n ? 17_280n : w.remainingBlocks) : 300n,
    maxTxs: (keep ? w.remainingTxs : 0n) + 1n,
    maxValueUqor: (keep ? w.remainingValue : 0n) + neededUqor,
    allowedTargets: nextTargets,
  });
  if (res.code !== 0) throw new X402Error(`could not open an EVM window for the payment: ${res.rawLog}`);
  return res.transactionHash;
}

/**
 * Pay a requirement with a native QOR transfer from the account's EVM address: estimate,
 * open a window if needed, send with estimate x 1.3 (the chain bills at least half the
 * limit), wait for the receipt and the confirmations the server asks for.
 */
export async function payOnChain(net: QoreNetwork, acc: UnifiedAccount, req: PaymentRequirements, onEvent?: (e: X402Event) => void): Promise<Hex> {
  if (req.network !== net.chainId) throw new X402Error(`payment asked on ${req.network}, this payer is on ${net.chainId}`);
  const chain = evmChain(net);
  const account = privateKeyToAccount(acc.privateKey as Hex);
  const pub = createPublicClient({ chain, transport: http() });
  const wallet = createWalletClient({ account, chain, transport: http() });
  const to = getAddress(req.payTo);
  const value = BigInt(req.maxAmountRequired);

  let gas: bigint;
  try {
    gas = ((await pub.estimateGas({ account, to, value })) * 13n) / 10n;
  } catch {
    gas = 30_000n; // a plain transfer is 21,000
  }
  const fees = await pub.estimateFeesPerGas();
  const windowTx = await ensureWindowFor(net, acc, to, value + gas * fees.maxFeePerGas);
  if (windowTx) onEvent?.({ type: "window", txHash: windowTx, url: txUrl(net, windowTx) });

  const hash = await wallet.sendTransaction({ to, value, gas, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new X402Error(`the payment reverted: ${txUrl(net, hash)}`);
  const need = BigInt(Math.max(1, req.extra?.minConfirmations ?? 1));
  for (let i = 0; i < 30 && (await pub.getBlockNumber()) - receipt.blockNumber + 1n < need; i++) await sleep(1500);
  return hash;
}
