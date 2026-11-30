import { randomBytes } from "node:crypto";
import { pqcSign, pqcVerify } from "@qorechain/sdk";
import type { MessageSigner } from "./accounts.ts";

/**
 * Authenticated agent messaging: every message between the owner, the agent and the
 * gateway is an envelope signed with the sender's ML-DSA-87 key. The receiver checks it
 * against the key the sender REGISTERED ON CHAIN, plus chain id, recipient, expiry and a
 * one-time nonce, so a message cannot be forged, redirected, replayed or kept alive.
 */

export const ENVELOPE_DOMAIN = "qorax:envelope:v1";
/** Longest lifetime a receiver accepts, seconds. */
export const MAX_ENVELOPE_TTL = 600;
/** Clock skew a receiver tolerates, seconds. */
export const CLOCK_SKEW = 30;

export interface Envelope<T = unknown> {
  v: 1;
  chainId: string;
  /** Sender's qor1 address. */
  from: string;
  /** Intended receiver: a qor1 address or a service name such as "gateway". */
  to: string;
  type: string;
  /** The task this message belongs to (binds messages to one grant). */
  taskId: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  body: T;
  /** Base64 ML-DSA-87 signature over envelopeSignBytes. */
  sig: string;
}

export type UnsignedEnvelope<T = unknown> = Omit<Envelope<T>, "sig">;

/** JSON with object keys sorted at every level, so both sides sign the same bytes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return JSON.stringify(value.toString());
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("non-finite number in signed message");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function envelopeSignBytes(env: UnsignedEnvelope): Uint8Array {
  return new TextEncoder().encode(`${ENVELOPE_DOMAIN}\n${canonicalJson(env)}`);
}

export function signEnvelope<T>(
  signer: MessageSigner,
  m: { chainId: string; to: string; type: string; taskId: string; body: T; ttlSeconds?: number; now?: number },
): Envelope<T> {
  const issuedAt = m.now ?? Math.floor(Date.now() / 1000);
  const unsigned: UnsignedEnvelope<T> = {
    v: 1,
    chainId: m.chainId,
    from: signer.cosmos,
    to: m.to,
    type: m.type,
    taskId: m.taskId,
    nonce: randomBytes(16).toString("hex"),
    issuedAt,
    expiresAt: issuedAt + Math.min(m.ttlSeconds ?? 120, MAX_ENVELOPE_TTL),
    body: m.body,
  };
  const sig = pqcSign(signer.pqc.secretKey, envelopeSignBytes(unsigned));
  return { ...unsigned, sig: Buffer.from(sig).toString("base64") };
}

/** Remembers nonces until their envelope expires. */
export class NonceStore {
  private readonly seen = new Map<string, number>();
  /** True the first time a (sender, nonce) is offered; false on a replay. */
  claim(from: string, nonce: string, expiresAt: number, now: number): boolean {
    for (const [k, exp] of this.seen) if (exp < now - CLOCK_SKEW) this.seen.delete(k);
    const k = `${from}|${nonce}`;
    if (this.seen.has(k)) return false;
    this.seen.set(k, expiresAt);
    return true;
  }
}

export interface VerifyEnvelopeOptions {
  chainId: string;
  /** Who this receiver is; the envelope's `to` must match. */
  expectedTo: string;
  /** The sender's registered ML-DSA-87 key (see chainKeyLookup). */
  publicKeyOf: (address: string) => Promise<Uint8Array | undefined>;
  nonces: NonceStore;
  /** Restrict the message type. */
  expectedType?: string;
  now?: number;
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

export async function verifyEnvelope(env: Envelope, o: VerifyEnvelopeOptions): Promise<VerifyResult> {
  const now = o.now ?? Math.floor(Date.now() / 1000);
  if (!env || env.v !== 1 || typeof env.sig !== "string" || typeof env.from !== "string") return { ok: false, reason: "malformed envelope" };
  if (env.chainId !== o.chainId) return { ok: false, reason: "wrong chain id" };
  if (env.to !== o.expectedTo) return { ok: false, reason: "addressed to someone else" };
  if (o.expectedType && env.type !== o.expectedType) return { ok: false, reason: `unexpected message type "${env.type}"` };
  if (env.issuedAt > now + CLOCK_SKEW) return { ok: false, reason: "issued in the future" };
  if (env.expiresAt < now - CLOCK_SKEW) return { ok: false, reason: "expired" };
  if (env.expiresAt - env.issuedAt > MAX_ENVELOPE_TTL) return { ok: false, reason: "lifetime too long" };

  const key = await o.publicKeyOf(env.from);
  if (!key) return { ok: false, reason: "sender has no ML-DSA-87 key registered on chain" };
  const { sig, ...unsigned } = env;
  const ok = pqcVerify(key, envelopeSignBytes(unsigned), Uint8Array.from(Buffer.from(sig, "base64")));
  if (!ok) return { ok: false, reason: "bad ML-DSA-87 signature" };
  // Claim the nonce only after the signature checks, so forged traffic cannot burn nonces.
  if (!o.nonces.claim(env.from, env.nonce, env.expiresAt, now)) return { ok: false, reason: "replayed nonce" };
  return { ok: true };
}
