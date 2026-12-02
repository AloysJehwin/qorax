/**
 * The authorization reference: the owner's ML-DSA-87 signature over one proposal hash,
 * produced only by the console's approval screen. A model can carry it, but cannot make
 * one, change what it covers, use it for another task, keep it alive, or use it twice.
 *
 * Signed bytes: "qorax:mcp-auth:v1\n" + canonical JSON of the unsigned fields. Bound to:
 * chain id, owner address, proposal hash, task id, nonce, issue and expiry times.
 *
 * Two ways to sign: the backend's own ML-DSA-87 key (the dev wallet it holds), or the owner's
 * wallet in the browser (QoreX signArbitrary, scheme "qoresign-msg-v1"). Both are checked
 * against the ML-DSA-87 key the owner registered on chain.
 */
import { randomBytes } from "node:crypto";
import { pqcSign, pqcVerify } from "@qorechain/sdk";
import type { Hex } from "viem";
import { canonicalJson, CLOCK_SKEW, QORESIGN_SCHEME, verifyQoreSignMessage, type MessageSigner } from "@qorax/core";

export const AUTH_DOMAIN = "qorax:mcp-auth:v1";
/** A run must start within this long of approval, seconds. */
export const AUTH_TTL = 30 * 60;
/** Longest lifetime run_task accepts, seconds. */
export const MAX_AUTH_TTL = 60 * 60;
const REF_PREFIX = "qxa1.";

export interface Authorization {
  v: 1;
  domain: typeof AUTH_DOMAIN;
  chainId: string;
  /** The owner's qor1 address; its ML-DSA-87 key is looked up on chain. */
  from: string;
  to: "qorax:connect";
  taskId: Hex;
  proposalHash: Hex;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  /**
   * How `sig` was made. Absent: the backend's own ML-DSA-87 signature over the sign bytes
   * (base64). "qoresign-msg-v1": the owner's wallet (QoreX signArbitrary) signed the sign
   * bytes in the browser, and `sig` is base64url JSON of that QoreSign signature (ADR-36 plus
   * ML-DSA-87 over "qorechain-msg-v1|" + chainId + "|" + sign bytes). The scheme is signed too.
   */
  scheme?: typeof QORESIGN_SCHEME;
  sig: string;
}

export type UnsignedAuthorization = Omit<Authorization, "sig">;

export function authorizationSignBytes(a: UnsignedAuthorization): Uint8Array {
  return new TextEncoder().encode(`${AUTH_DOMAIN}\n${canonicalJson(a)}`);
}

/** The fields an approval signs, with a fresh nonce. `scheme` is set for a browser (QoreX) signature. */
export function unsignedAuthorization(m: {
  chainId: string;
  from: string;
  taskId: Hex;
  proposalHash: Hex;
  ttlSeconds?: number;
  now?: number;
  scheme?: typeof QORESIGN_SCHEME;
}): UnsignedAuthorization {
  const issuedAt = m.now ?? Math.floor(Date.now() / 1000);
  return {
    v: 1,
    domain: AUTH_DOMAIN,
    chainId: m.chainId,
    from: m.from,
    to: "qorax:connect",
    taskId: m.taskId,
    proposalHash: m.proposalHash,
    nonce: randomBytes(16).toString("hex"),
    issuedAt,
    expiresAt: issuedAt + Math.min(m.ttlSeconds ?? AUTH_TTL, MAX_AUTH_TTL),
    ...(m.scheme ? { scheme: m.scheme } : {}),
  };
}

/** The text a wallet shows and signs for a browser approval: exactly the sign bytes, as UTF-8. */
export const authorizationSignText = (a: UnsignedAuthorization): string => new TextDecoder().decode(authorizationSignBytes(a));

export function signAuthorization(
  owner: MessageSigner,
  m: { chainId: string; taskId: Hex; proposalHash: Hex; ttlSeconds?: number; now?: number },
): Authorization {
  const unsigned = unsignedAuthorization({ ...m, from: owner.cosmos });
  return { ...unsigned, sig: Buffer.from(pqcSign(owner.pqc.secretKey, authorizationSignBytes(unsigned))).toString("base64") };
}

/** A browser approval: the unsigned fields plus the QoreSign signature the owner's wallet returned. */
export function walletSignedAuthorization(unsigned: UnsignedAuthorization, signature: unknown): Authorization {
  return { ...unsigned, scheme: QORESIGN_SCHEME, sig: Buffer.from(JSON.stringify(signature)).toString("base64url") };
}

/** What run_task receives: the sealed proposal travels with its approval, so no server state is needed. */
export function encodeReference(proposalToken: string, auth: Authorization): string {
  return `${REF_PREFIX}${Buffer.from(JSON.stringify({ p: proposalToken, a: auth })).toString("base64url")}`;
}

export type DecodedReference = { ok: true; proposalToken: string; auth: Authorization } | { ok: false; reason: string };

export function decodeReference(ref: unknown): DecodedReference {
  if (ref === undefined || ref === null || ref === "") {
    return { ok: false, reason: "authorization_reference is required: the owner must approve this task in the Qorax console first" };
  }
  if (typeof ref !== "string" || !ref.startsWith(REF_PREFIX) || ref.length > 40_000) return { ok: false, reason: "not a Qorax authorization reference" };
  try {
    const { p, a } = JSON.parse(Buffer.from(ref.slice(REF_PREFIX.length), "base64url").toString("utf8")) as { p?: unknown; a?: Authorization };
    if (typeof p !== "string" || !a || typeof a !== "object") return { ok: false, reason: "malformed authorization reference" };
    return { ok: true, proposalToken: p, auth: a };
  } catch {
    return { ok: false, reason: "malformed authorization reference" };
  }
}

export interface VerifyAuthorizationOptions {
  chainId: string;
  /** The only account whose approval counts (the escrow owner). */
  owner: string;
  /** The task and proposal run_task is about to fund. */
  taskId: Hex;
  proposalHash: Hex;
  /** The proposal's own approval deadline. */
  approveBy: number;
  /** ML-DSA-87 key registered on chain for an address. */
  publicKeyOf: (address: string) => Promise<Uint8Array | undefined>;
  now?: number;
}

export type AuthCheck = { ok: true } | { ok: false; reason: string };

/** Everything except replay, which needs the store or the chain (see backend.ts). */
export async function verifyAuthorization(a: Authorization, o: VerifyAuthorizationOptions): Promise<AuthCheck> {
  const now = o.now ?? Math.floor(Date.now() / 1000);
  if (a.v !== 1 || a.domain !== AUTH_DOMAIN || a.to !== "qorax:connect" || typeof a.sig !== "string" || typeof a.nonce !== "string") {
    return { ok: false, reason: "malformed authorization" };
  }
  if (a.scheme !== undefined && a.scheme !== QORESIGN_SCHEME) return { ok: false, reason: "unknown authorization scheme" };
  if (a.chainId !== o.chainId) return { ok: false, reason: "the authorization is for another chain" };
  if (a.taskId !== o.taskId || a.proposalHash !== o.proposalHash) return { ok: false, reason: "the authorization is for another proposal" };
  if (a.from !== o.owner) return { ok: false, reason: "the authorization is not from the task owner" };
  if (a.issuedAt > now + CLOCK_SKEW) return { ok: false, reason: "the authorization is dated in the future" };
  if (a.expiresAt - a.issuedAt > MAX_AUTH_TTL) return { ok: false, reason: "the authorization lifetime is too long" };
  if (a.expiresAt < now) return { ok: false, reason: "the authorization has expired: ask the owner to approve again" };
  if (a.issuedAt > o.approveBy + CLOCK_SKEW) return { ok: false, reason: "the authorization was issued after the proposal's approval deadline" };

  if (a.scheme === QORESIGN_SCHEME) {
    // Signed in the owner's own wallet: both QoreSign halves, the ML-DSA-87 one against the key on chain.
    const { sig, ...unsigned } = a;
    let signature: unknown;
    try {
      signature = JSON.parse(Buffer.from(sig, "base64url").toString("utf8"));
    } catch {
      return { ok: false, reason: "malformed wallet signature" };
    }
    const check = await verifyQoreSignMessage({ chainId: a.chainId, signer: a.from, data: authorizationSignBytes(unsigned), signature, publicKeyOf: o.publicKeyOf });
    return check.ok ? { ok: true } : { ok: false, reason: `the owner's wallet signature does not verify: ${check.reason}` };
  }

  const key = await o.publicKeyOf(a.from);
  if (!key) return { ok: false, reason: "the owner has no ML-DSA-87 key registered on chain" };
  const { sig, ...unsigned } = a;
  let valid = false;
  try {
    valid = pqcVerify(key, authorizationSignBytes(unsigned), Uint8Array.from(Buffer.from(sig, "base64")));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "bad ML-DSA-87 signature: not signed by the owner's registered key" };
  return { ok: true };
}
