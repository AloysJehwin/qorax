/**
 * Messages signed in the browser by the user's QoreX wallet (`window.qorex.native.signArbitrary`).
 *
 * QoreX follows QoreSign message-signing-v1 (docs.qorechain.io/qorex/dapp-integration):
 *   - a classical ADR-36 signature with the account's secp256k1 key (eth_secp256k1 for a
 *     coin-60 account), and
 *   - an ML-DSA-87 signature over "qorechain-msg-v1|" + chainId + "|" + data.
 *
 * Both halves are checked here with @qorechain/qoresign, and the ML-DSA-87 half only against
 * the key the signer registered ON CHAIN, never a key the client sends. That is what makes a
 * browser approval as strong as the server's own ML-DSA-87 signature.
 */
import { classicalKeyTypeFor, verifyMessage, type MessageSignature } from "@qorechain/qoresign";

export type { MessageSignature };

/** The scheme id carried by authorizations and mandates signed this way. */
export const QORESIGN_SCHEME = "qoresign-msg-v1" as const;
/** QoreX refuses messages outside 1..4096 bytes. */
export const QORESIGN_MAX_BYTES = 4096;

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

/**
 * What QoreX returns, as a MessageSignature. It carries QoreSign's `classical` and `pq` fields
 * and also Keplr's `pub_key` and `signature`; older builds may send only the Keplr pair plus `pq`.
 * Returns undefined for anything that is not one of these shapes.
 */
export function normalizeQoreSignSignature(raw: unknown, signer: string): MessageSignature | undefined {
  if (!isObj(raw)) return undefined;
  const pq = isObj(raw.pq) && typeof raw.pq.signature === "string" && typeof raw.pq.algorithmId === "number" ? { algorithmId: raw.pq.algorithmId, signature: raw.pq.signature } : undefined;
  const signatureType = raw.signatureType === "secp256k1" ? "secp256k1" : "ml-dsa-87-hybrid";
  if (isObj(raw.classical) && typeof raw.classical.publicKey === "string" && typeof raw.classical.signature === "string") {
    const keyType = raw.classical.keyType === "secp256k1" ? "secp256k1" : raw.classical.keyType === "eth_secp256k1" ? "eth_secp256k1" : undefined;
    if (!keyType) return undefined;
    return { signatureType, classical: { keyType, publicKey: raw.classical.publicKey, signature: raw.classical.signature }, ...(pq ? { pq } : {}) };
  }
  // Keplr's StdSignature: { pub_key: { type, value: base64 }, signature: base64 }.
  if (isObj(raw.pub_key) && typeof raw.pub_key.value === "string" && typeof raw.signature === "string") {
    let keyType: "secp256k1" | "eth_secp256k1" | undefined;
    try {
      keyType = classicalKeyTypeFor(Uint8Array.from(Buffer.from(raw.pub_key.value, "base64")), signer);
    } catch {
      keyType = undefined;
    }
    if (!keyType) return undefined;
    return { signatureType, classical: { keyType, publicKey: raw.pub_key.value, signature: raw.signature }, ...(pq ? { pq } : {}) };
  }
  return undefined;
}

export type QoreSignCheck = { ok: true } | { ok: false; reason: string };

/**
 * Verify a QoreSign message signature: the classical key controls `signer`, its ADR-36
 * signature verifies, and the ML-DSA-87 half verifies under the key `publicKeyOf(signer)`
 * returns (the chain's registry). A classical-only signature is refused.
 */
export async function verifyQoreSignMessage(o: {
  chainId: string;
  /** qor1 address that signed. */
  signer: string;
  data: string | Uint8Array;
  signature: unknown;
  publicKeyOf: (address: string) => Promise<Uint8Array | undefined>;
}): Promise<QoreSignCheck> {
  const bytes = typeof o.data === "string" ? new TextEncoder().encode(o.data) : o.data;
  if (bytes.length < 1 || bytes.length > QORESIGN_MAX_BYTES) return { ok: false, reason: `a signed message must be 1 to ${QORESIGN_MAX_BYTES} bytes` };
  const sig = normalizeQoreSignSignature(o.signature, o.signer);
  if (!sig) return { ok: false, reason: "not a QoreSign message signature" };
  if (!sig.pq) return { ok: false, reason: "the signature has no ML-DSA-87 half (classical-only signatures are refused)" };
  let key: Uint8Array | undefined;
  try {
    key = await o.publicKeyOf(o.signer);
  } catch (e) {
    return { ok: false, reason: `could not read the signer's ML-DSA-87 key from the chain: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!key) return { ok: false, reason: "the signer has no ML-DSA-87 key registered on chain" };
  try {
    verifyMessage({ chainId: o.chainId, signer: o.signer, data: bytes, signature: sig, pqPublicKey: key, requirePq: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}
