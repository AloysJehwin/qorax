/**
 * Capability manifests: what a provider publishes about one version of a capability, and
 * the x402 terms an agent pays it under. A manifest is signed with the provider's ML-DSA-87
 * key under the domain "qorax:manifest:v1" and its sha-256 hash is anchored in
 * CapabilityRegistry, which also stores the canonical bytes.
 *
 * Canonical bytes: UTF-8 of the JSON with object keys sorted at every level (canonicalJson,
 * the same encoding the signed envelopes use).
 */
import { createHash } from "node:crypto";
import { pqcSign, pqcVerify } from "@qorechain/sdk";
import { bytesToHex, hexToBytes, type Hex } from "viem";
import type { MessageSigner } from "./accounts.ts";
import { canonicalJson } from "./envelope.ts";
import { WEI_PER_UQOR, qorToUqor } from "./units.ts";

export { canonicalJson };

export const MANIFEST_DOMAIN = "qorax:manifest:v1";
export const X402_SCHEME = "qorechain-exact";
export const X402_NETWORK = "qorechain-diana";

/** x402 payment terms for one capability (scheme "qorechain-exact"). */
export interface X402Terms {
  scheme: "qorechain-exact";
  network: "qorechain-diana";
  /** Gateway path, e.g. /x402/research.competitors. */
  resource: string;
  /** Who is paid, on the EVM lane. */
  payTo: `0x${string}`;
  /** Price per call in wei (18 decimals), as a decimal string. */
  maxAmountRequired: string;
  asset: "native";
}

export interface CapabilityManifest {
  capabilityId: string;
  version: string;
  /** The provider's qor1 address. */
  providerId: string;
  /** 0x sha-256 of the code that serves the capability. */
  artifactHash: Hex;
  /** 0x sha-256 of the canonical JSON schema of the input. */
  inputSchemaHash: Hex;
  requiredPermissions: string[];
  allowedDestinations: string[];
  pricing: { asset: "QOR"; unit: "call"; amount: string /* QOR decimal */ };
  runtimeProfile: string;
  signatureAlgorithm: "ML-DSA-87";
  x402: X402Terms;
}

/** 0x-prefixed sha-256 of bytes or a UTF-8 string. */
export const sha256Hex = (data: Uint8Array | string): Hex => `0x${createHash("sha256").update(data).digest("hex")}`;

/** UTF-8 of canonicalJson(value). */
export const canonicalBytes = (value: unknown): Uint8Array => new TextEncoder().encode(canonicalJson(value));

/** sha-256 of the manifest's canonical bytes: the hash CapabilityRegistry anchors. */
export const manifestHash = (m: CapabilityManifest): Hex => sha256Hex(canonicalBytes(m));

/** sha-256 of the canonical x402 terms: CapabilityRegistry's x402TermsHash. */
export const x402TermsHash = (t: X402Terms): Hex => sha256Hex(canonicalBytes(t));

/** The bytes a provider signs: "qorax:manifest:v1\n" followed by the canonical JSON. */
export const manifestSignBytes = (m: CapabilityManifest): Uint8Array =>
  new TextEncoder().encode(`${MANIFEST_DOMAIN}\n${canonicalJson(m)}`);

const toBytes = (v: Hex | Uint8Array): Uint8Array => (typeof v === "string" ? hexToBytes(v) : v);

/** Sign a manifest with the provider's ML-DSA-87 key. Returns the 4,627-byte signature as 0x hex. */
export function signManifest(signer: Pick<MessageSigner, "pqc">, m: CapabilityManifest): Hex {
  return bytesToHex(pqcSign(signer.pqc.secretKey, manifestSignBytes(m)));
}

/** Check a manifest signature against an ML-DSA-87 public key (use the key the chain holds). */
export function verifyManifest(m: CapabilityManifest, sig: Hex | Uint8Array, pubkey: Hex | Uint8Array): boolean {
  try {
    return pqcVerify(toBytes(pubkey), manifestSignBytes(m), toBytes(sig));
  } catch {
    return false;
  }
}

/** "0.5" QOR -> wei (at most 6 decimals, as on the native lane). */
export const qorAmountToWei = (amount: string): bigint => qorToUqor(amount) * WEI_PER_UQOR;

/** 500000n uqor -> "0.5". */
export function uqorToQorAmount(uqor: bigint | string): string {
  const v = BigInt(uqor);
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** The gateway path a capability is sold at over x402. */
export const x402Resource = (capabilityId: string): string => `/x402/${capabilityId}`;

export interface ManifestInput {
  capabilityId: string;
  version: string;
  providerId: string;
  artifactHash: Hex;
  inputSchemaHash: Hex;
  requiredPermissions: string[];
  allowedDestinations: string[];
  /** Price per call in QOR, e.g. "0.5". */
  priceQor: string;
  runtimeProfile: string;
  /** 0x address the provider is paid at. */
  payTo: `0x${string}`;
}

/** A manifest whose x402 terms are derived from its price (pay-per-call, exact amount). */
export function buildManifest(i: ManifestInput): CapabilityManifest {
  return {
    capabilityId: i.capabilityId,
    version: i.version,
    providerId: i.providerId,
    artifactHash: i.artifactHash,
    inputSchemaHash: i.inputSchemaHash,
    requiredPermissions: [...i.requiredPermissions],
    allowedDestinations: [...i.allowedDestinations],
    pricing: { asset: "QOR", unit: "call", amount: i.priceQor },
    runtimeProfile: i.runtimeProfile,
    signatureAlgorithm: "ML-DSA-87",
    x402: {
      scheme: X402_SCHEME,
      network: X402_NETWORK,
      resource: x402Resource(i.capabilityId),
      payTo: i.payTo,
      maxAmountRequired: qorAmountToWei(i.priceQor).toString(),
      asset: "native",
    },
  };
}

const HASH = /^0x[0-9a-f]{64}$/;

/** Shape and consistency problems in a manifest (empty when it is well formed). */
export function manifestProblems(m: CapabilityManifest): string[] {
  const p: string[] = [];
  if (!m || typeof m !== "object") return ["not an object"];
  if (!m.capabilityId || m.capabilityId.length > 64) p.push("capabilityId must be 1-64 characters");
  if (!m.version || m.version.length > 32) p.push("version must be 1-32 characters");
  if (!/^qor1[0-9a-z]{38,}$/.test(m.providerId ?? "")) p.push("providerId must be a qor1 address");
  if (!HASH.test(m.artifactHash ?? "")) p.push("artifactHash must be a 0x sha-256 (lowercase)");
  if (!HASH.test(m.inputSchemaHash ?? "")) p.push("inputSchemaHash must be a 0x sha-256 (lowercase)");
  if (!Array.isArray(m.requiredPermissions) || !Array.isArray(m.allowedDestinations)) p.push("permissions and destinations must be lists");
  if (m.signatureAlgorithm !== "ML-DSA-87") p.push("signatureAlgorithm must be ML-DSA-87");
  if (m.pricing?.asset !== "QOR" || m.pricing?.unit !== "call") p.push("pricing must be QOR per call");
  let priceWei: bigint | undefined;
  try {
    priceWei = qorAmountToWei(m.pricing?.amount ?? "");
  } catch {
    p.push("pricing.amount must be a QOR decimal with at most 6 decimals");
  }
  const x = m.x402;
  if (!x) return [...p, "x402 terms missing"];
  if (x.scheme !== X402_SCHEME) p.push(`x402.scheme must be ${X402_SCHEME}`);
  if (x.network !== X402_NETWORK) p.push(`x402.network must be ${X402_NETWORK}`);
  if (x.asset !== "native") p.push("x402.asset must be native");
  if (x.resource !== x402Resource(m.capabilityId)) p.push(`x402.resource must be ${x402Resource(m.capabilityId)}`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(x.payTo ?? "")) p.push("x402.payTo must be a 0x address");
  if (!/^\d+$/.test(x.maxAmountRequired ?? "")) p.push("x402.maxAmountRequired must be wei as a decimal string");
  else if (priceWei !== undefined && BigInt(x.maxAmountRequired) !== priceWei) p.push("x402.maxAmountRequired must equal the price in wei");
  return p;
}
