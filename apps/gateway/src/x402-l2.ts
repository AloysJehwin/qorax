/**
 * Server side of the "qorechain-l2" x402 scheme: the same terms as "qorechain-exact", paid
 * on the QoreAgent L2. The 402 offers both; a payment over L2 is served only when:
 *
 *  1. the header is a qorechain-l2 payment for this network;
 *  2. its ML-DSA-87 envelope verifies against the payer's key REGISTERED ON CHAIN, is
 *     addressed to the gateway, unexpired and its nonce unused;
 *  3. the envelope binds this resource, this payTo, at least the price, the receipt's id
 *     and the SHA-256 of this exact request body;
 *  4. the receipt carries a valid ML-DSA-87 signature of a sequencer that is bonded (and
 *     not slashed) in AgentRollup, for this rollup and chain;
 *  5. the receipt pays payTo at least the price, from the envelope signer's EVM address,
 *     and is younger than maxReceiptAgeSeconds;
 *  6. the receipt id was not used before (the same in-memory ledger as L1 payments).
 *
 * The receipt is the sequencer's promise; the money is final on L1 once the batch holding
 * the payer's voucher is past its challenge window. A sequencer that signs a receipt and
 * never settles it loses nothing on chain today (see docs/l2.md, "trust"); the gateway can
 * bound that with maxReceiptAgeSeconds and its own exposure per sequencer.
 */
import { createPublicClient, getAddress, hexToBytes, http, isHex, keccak256, type Address, type Hex } from "viem";
import {
  QORECHAIN_L2,
  X402_ENVELOPE_TO,
  X402_ENVELOPE_TYPE,
  X402_VERSION,
  agentRollupAbi,
  bodyHash,
  decodeX402Header,
  evmAddressOfQor,
  evmChain,
  verifyEnvelope,
  verifyPaymentReceipt,
  type L2PaymentPayload,
  type L2Receipt,
  type NonceStore,
  type PaymentRequirements,
  type QoreNetwork,
} from "@qorax/core";
import type { PaymentLedger, VerifiedPayment } from "./x402.ts";

export interface L2PaymentConfig {
  rollup: Address;
  /** Where payers pay (the 402 tells them). */
  sequencerUrl: string;
  evmChainId: number;
  /** Default 300 s. */
  maxReceiptAgeSeconds?: number;
  /** The sequencer whose receipts are accepted, checked bonded in AgentRollup. Throws when there is none. */
  sequencer(): Promise<{ id: Hex; publicKey: Uint8Array }>;
  /**
   * The signed receipt for an id, from the sequencer (payers send receipts by reference).
   * Default: GET {sequencerUrl}/l2/tx/{id}. Its signature is checked here either way.
   */
  fetchReceipt?(txId: Hex): Promise<L2Receipt | undefined>;
}

/** GET {sequencerUrl}/l2/tx/{id}: undefined when the sequencer does not know it. */
export function receiptFetcher(sequencerUrl: string, fetchImpl: typeof fetch = fetch): (txId: Hex) => Promise<L2Receipt | undefined> {
  return async (txId) => {
    const res = await fetchImpl(`${sequencerUrl.replace(/\/+$/, "")}/l2/tx/${txId}`);
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`sequencer /l2/tx answered ${res.status}`);
    return (await res.json()) as L2Receipt;
  };
}

/** The L2 twin of an L1 requirement: same terms, scheme "qorechain-l2", plus where to pay. */
export function l2Requirement(base: PaymentRequirements, l2: L2PaymentConfig, sequencerId: Hex): PaymentRequirements {
  return {
    ...base,
    scheme: QORECHAIN_L2,
    extra: {
      ...base.extra,
      l2: { rollup: l2.rollup, sequencerUrl: l2.sequencerUrl, sequencerId, maxReceiptAgeSeconds: l2.maxReceiptAgeSeconds ?? 300 },
    },
  };
}

/** The scheme an X-PAYMENT header claims, without trusting anything else in it. */
export function paymentScheme(header: string): string | undefined {
  try {
    return decodeX402Header<{ scheme?: string }>(header)?.scheme;
  } catch {
    return undefined;
  }
}

export interface L2VerifyContext {
  chainId: string;
  publicKeyOf: (address: string) => Promise<Uint8Array | undefined>;
  nonces: NonceStore;
  ledger: PaymentLedger;
  now: number;
  l2: L2PaymentConfig;
}

type Verdict = { ok: true; payment: VerifiedPayment } | { ok: false; reason: string };

/** Check a qorechain-l2 X-PAYMENT. On success the receipt id is LOCKED in the ledger: commit or release it. */
export async function verifyX402L2Payment(header: string, req: PaymentRequirements, requestBody: string, ctx: L2VerifyContext): Promise<Verdict> {
  let p: L2PaymentPayload;
  try {
    p = decodeX402Header<L2PaymentPayload>(header);
  } catch {
    return { ok: false, reason: "X-PAYMENT is not base64 JSON" };
  }
  if (p?.x402Version !== X402_VERSION) return { ok: false, reason: "unsupported x402Version" };
  if (p.scheme !== QORECHAIN_L2) return { ok: false, reason: `unsupported scheme "${p.scheme}"` };
  if (p.network !== req.network) return { ok: false, reason: `wrong network "${p.network}"` };
  const txId = p.payload?.txId ?? p.payload?.receipt?.txId;
  const env = p.payload?.envelope;
  if (!env || typeof txId !== "string" || !isHex(txId) || txId.length !== 66) return { ok: false, reason: "payload needs a receipt id and an envelope" };

  // The signature first, so junk never costs a sequencer lookup or a ledger slot.
  const v = await verifyEnvelope(env, { chainId: ctx.chainId, expectedTo: X402_ENVELOPE_TO, expectedType: X402_ENVELOPE_TYPE, publicKeyOf: ctx.publicKeyOf, nonces: ctx.nonces, now: ctx.now });
  if (!v.ok) return { ok: false, reason: `payment envelope: ${v.reason}` };
  let receipt: L2Receipt | undefined = p.payload.receipt;
  if (!receipt) {
    try {
      receipt = await (ctx.l2.fetchReceipt ?? receiptFetcher(ctx.l2.sequencerUrl))(txId as Hex);
    } catch (e) {
      return { ok: false, reason: `could not fetch the L2 receipt from the sequencer: ${(e as Error).message}` };
    }
    if (!receipt) return { ok: false, reason: "the sequencer has no such L2 payment" };
  }
  if (receipt.txId.toLowerCase() !== txId.toLowerCase()) return { ok: false, reason: "the L2 receipt has another id" };
  const b = env.body;
  const required = BigInt(req.maxAmountRequired);
  let claimed: bigint;
  let paid: bigint;
  try {
    claimed = BigInt(b?.amount);
    paid = BigInt(receipt.amountWei);
  } catch {
    return { ok: false, reason: "amounts are not integers" };
  }
  if (b.resource !== req.resource) return { ok: false, reason: `envelope is for ${b.resource}, not ${req.resource}` };
  if (typeof b.payTo !== "string" || b.payTo.toLowerCase() !== req.payTo.toLowerCase()) return { ok: false, reason: "envelope pays someone else" };
  if (typeof b.txId !== "string" || b.txId.toLowerCase() !== receipt.txId.toLowerCase()) return { ok: false, reason: "envelope signs another receipt" };
  if (claimed < required) return { ok: false, reason: `envelope amount ${claimed} is below the price ${required}` };
  if (b.bodyHash !== bodyHash(requestBody)) return { ok: false, reason: "the request body is not the one the payment was signed for" };

  let seq: { id: Hex; publicKey: Uint8Array };
  try {
    seq = await ctx.l2.sequencer();
  } catch (e) {
    return { ok: false, reason: `no bonded L2 sequencer to check the receipt against: ${(e as Error).message}` };
  }
  const domain = { chainId: ctx.l2.evmChainId, rollup: ctx.l2.rollup };
  const sig = verifyPaymentReceipt(receipt, seq.publicKey, domain);
  if (!sig.ok) return { ok: false, reason: `L2 receipt: ${sig.reason}` };
  if (receipt.payee.toLowerCase() !== req.payTo.toLowerCase()) return { ok: false, reason: "the L2 payment went to another address" };
  if (paid < required) return { ok: false, reason: `L2 payment of ${paid} wei is below the price ${required}` };
  if (paid < claimed) return { ok: false, reason: "L2 payment is smaller than the envelope says" };
  let signerEvm: Address;
  try {
    signerEvm = evmAddressOfQor(env.from);
  } catch {
    return { ok: false, reason: "signer is not a qor1 address" };
  }
  if (receipt.payer.toLowerCase() !== signerEvm.toLowerCase()) return { ok: false, reason: "the L2 payment was made by someone other than the envelope's signer" };
  const maxAge = ctx.l2.maxReceiptAgeSeconds ?? 300;
  if (ctx.now - receipt.sequencedAt > maxAge) return { ok: false, reason: `L2 receipt is older than ${maxAge} s` };
  if (receipt.sequencedAt > ctx.now + 60) return { ok: false, reason: "L2 receipt is dated in the future" };

  const lock = ctx.ledger.lock(receipt.txId, ctx.now);
  if (lock === "used") return { ok: false, reason: "payment already used: this L2 receipt paid for an earlier request" };
  if (lock === "in-flight") return { ok: false, reason: "payment is being used by another request right now" };
  return { ok: true, payment: { txHash: receipt.txId as Hex, payer: getAddress(receipt.payer), signer: env.from, amountWei: paid } };
}

/**
 * The sequencer key to accept: read from the sequencer's /l2/info, and accepted only when
 * keccak256(key) is bonded and not slashed in AgentRollup. Cached for `ttlMs`.
 */
export function bondedSequencer(net: QoreNetwork, rollup: Address, sequencerUrl: string, o: { fetchImpl?: typeof fetch; ttlMs?: number } = {}): () => Promise<{ id: Hex; publicKey: Uint8Array }> {
  const pub = createPublicClient({ chain: evmChain(net), transport: http(net.evmRpc) });
  let hit: { at: number; v: { id: Hex; publicKey: Uint8Array } } | undefined;
  const ttl = o.ttlMs ?? 60_000;
  return async () => {
    if (hit && Date.now() - hit.at < ttl) return hit.v;
    const res = await (o.fetchImpl ?? fetch)(`${sequencerUrl.replace(/\/+$/, "")}/l2/info`);
    if (!res.ok) throw new Error(`sequencer /l2/info answered ${res.status}`);
    const info = (await res.json()) as { publicKey: Hex; rollup: Address };
    if (info.rollup.toLowerCase() !== rollup.toLowerCase()) throw new Error(`the sequencer serves rollup ${info.rollup}, not ${rollup}`);
    const publicKey = hexToBytes(info.publicKey);
    const id = keccak256(publicKey);
    const [[, bond, , slashed], minBond] = await Promise.all([
      pub.readContract({ address: rollup, abi: agentRollupAbi, functionName: "sequencers", args: [id] }),
      pub.readContract({ address: rollup, abi: agentRollupAbi, functionName: "minBond" }),
    ]);
    if (slashed) throw new Error(`sequencer ${id} is slashed`);
    if (bond < minBond) throw new Error(`sequencer ${id} is not bonded`);
    hit = { at: Date.now(), v: { id, publicKey } };
    return hit.v;
  };
}
