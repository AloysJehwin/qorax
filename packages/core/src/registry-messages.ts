/**
 * The exact bytes and hashes the Qorax registries sign and check on chain, rebuilt off
 * chain. Each function mirrors a Solidity view of the same name (see contracts/), and the
 * Hardhat tests assert that both sides agree byte for byte.
 *
 * This file depends on viem only, so the contract tests can import it directly.
 */
import { encodeAbiParameters, encodePacked, keccak256, toHex, type Address, type Hex } from "viem";

const ZERO32: Hex = `0x${"0".repeat(64)}`;

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function bech32Step(chk: number, v: number): number {
  const b = chk >>> 25;
  let c = ((chk & 0x1ffffff) << 5) ^ v;
  for (let i = 0; i < 5; i++) if ((b >>> i) & 1) c ^= BECH32_GEN[i]!;
  return c;
}

/**
 * The qor1 spelling of an EVM address (bech32, hrp "qor"), exactly as AgentRegistry derives
 * it on chain (QorAddress.sol). Same result as evmToQor in @qorechain/sdk.
 */
export function qorAddressOf(evm: Address): string {
  let chk = 1;
  for (const ch of "qor") chk = bech32Step(chk, ch.charCodeAt(0) >> 5);
  chk = bech32Step(chk, 0);
  for (const ch of "qor") chk = bech32Step(chk, ch.charCodeAt(0) & 31);
  const v = BigInt(evm);
  let out = "qor1";
  for (let i = 0; i < 32; i++) {
    const d = Number((v >> BigInt(155 - 5 * i)) & 31n);
    chk = bech32Step(chk, d);
    out += BECH32[d];
  }
  for (let i = 0; i < 6; i++) chk = bech32Step(chk, 0);
  chk ^= 1;
  for (let i = 0; i < 6; i++) out += BECH32[(chk >> (5 * (5 - i))) & 31];
  return out;
}

/**
 * A well-formed qor1 account address: bech32 with hrp "qor", a 20-byte payload, a valid
 * checksum and the canonical lowercase spelling. Checked before asking the chain for a key,
 * so a malformed sender is refused as "no key" instead of failing the lookup.
 */
export function isQorAccountAddress(a: unknown): a is string {
  if (typeof a !== "string" || !/^qor1[02-9ac-hj-np-z]{38}$/.test(a)) return false;
  let v = 0n;
  for (const ch of a.slice(4, 36)) v = (v << 5n) | BigInt(BECH32.indexOf(ch));
  return qorAddressOf(`0x${v.toString(16).padStart(40, "0")}` as Address) === a;
}

/** CapabilityRegistry.capabilityKey: keccak256 of the capability id. */
export const capabilityKey = (capabilityId: string): Hex => keccak256(toHex(capabilityId));

/** CapabilityRegistry.versionKey and PolicyManager's capability entries: keccak256(abi.encode(id, version)). */
export const versionKey = (capabilityId: string, version: string): Hex =>
  keccak256(encodeAbiParameters([{ type: "string" }, { type: "string" }], [capabilityId, version]));

export interface PublishFields {
  providerAgentId: bigint;
  capabilityId: string;
  version: string;
  /** sha-256 of the canonical manifest bytes. */
  manifestHash: Hex;
  priceWei: bigint;
  x402TermsHash: Hex;
}

/** CapabilityRegistry.publishMessage: what the provider signs (ML-DSA-87) to publish a version. */
export function publishMessage(chainId: number | bigint, registry: Address, p: PublishFields): Hex {
  return encodePacked(
    ["string", "uint256", "address", "uint256", "bytes32", "bytes32", "bytes32", "uint256", "bytes32"],
    [
      "qorax:capability:publish:v1",
      BigInt(chainId),
      registry,
      p.providerAgentId,
      keccak256(toHex(p.capabilityId)),
      keccak256(toHex(p.version)),
      p.manifestHash,
      p.priceWei,
      p.x402TermsHash,
    ],
  );
}

/** AgentRegistry.IdentityInput. */
export interface IdentityInput {
  qorAddress: string;
  evmAddress: Address;
  /** ML-KEM-1024 public key, or "0x" for none. */
  mlkemPublicKey: Hex;
  endpoint: string;
  metadataHash: Hex;
}

/**
 * AgentRegistry.registrationMessage: what `input.evmAddress` signs to consent to `owner`
 * registering it. `nonce` is registrationNonce(evmAddress) at the time of registration.
 */
export function identityRegistrationMessage(
  chainId: number | bigint,
  registry: Address,
  owner: Address,
  nonce: bigint,
  input: IdentityInput,
): Hex {
  return encodePacked(
    ["string", "uint256", "address", "address", "address", "uint256", "bytes32", "bytes32", "bytes32", "bytes32"],
    [
      "qorax:agent-identity:v1",
      BigInt(chainId),
      registry,
      owner,
      input.evmAddress,
      nonce,
      keccak256(toHex(input.qorAddress)),
      keccak256(input.mlkemPublicKey),
      keccak256(toHex(input.endpoint)),
      input.metadataHash,
    ],
  );
}

/** PolicyManager.GrantTerms. */
export interface GrantTerms {
  taskId: Hex;
  agent: Address;
  /** Version keys, strictly ascending (sortCapabilityKeys). */
  capabilities: Hex[];
  budget: bigint;
  perCallCap: bigint;
  maxCalls: number;
  /** Unix seconds. */
  expiresAt: bigint;
  nonce: bigint;
}

export const GRANT_DOMAIN: Hex = keccak256(toHex("qorax:grant:v1"));

const GRANT_TERMS_TUPLE = {
  type: "tuple",
  components: [
    { name: "taskId", type: "bytes32" },
    { name: "agent", type: "address" },
    { name: "capabilities", type: "bytes32[]" },
    { name: "budget", type: "uint256" },
    { name: "perCallCap", type: "uint256" },
    { name: "maxCalls", type: "uint32" },
    { name: "expiresAt", type: "uint64" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

/** PolicyManager.grantHash: owner is the task owner at the root, parent is 0x00..00 for a root grant. */
export function grantHash(chainId: number | bigint, policyManager: Address, owner: Address, parent: Hex, t: GrantTerms): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, GRANT_TERMS_TUPLE],
      [GRANT_DOMAIN, BigInt(chainId), policyManager, owner, parent, t],
    ),
  );
}

/** The capability list a grant needs: unique and strictly ascending as uint256. */
export function sortCapabilityKeys(keys: Hex[]): Hex[] {
  const unique = [...new Set(keys.map((k) => k.toLowerCase() as Hex))];
  return unique.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
}

export const ROOT_PARENT: Hex = ZERO32;

/** DeliverableRegistry.deliverableMessage: what the task's agent signs to anchor a deliverable. */
export function deliverableMessage(
  chainId: number | bigint,
  registry: Address,
  taskId: Hex,
  contentHash: Hex,
  sealedHash: Hex,
  uri: string,
): Hex {
  return encodePacked(
    ["string", "uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32"],
    ["qorax:deliverable:v1", BigInt(chainId), registry, taskId, contentHash, sealedHash, keccak256(toHex(uri))],
  );
}

/** ReceiptRegistry.batchRoot. */
export const receiptBatchRoot = (receiptIds: Hex[], commitments: Hex[]): Hex =>
  keccak256(encodeAbiParameters([{ type: "bytes32[]" }, { type: "bytes32[]" }], [receiptIds, commitments]));

/** ReceiptRegistry.batchMessage: what the signer signs (ML-DSA-87) for a batch. */
export function receiptBatchMessage(chainId: number | bigint, registry: Address, signer: Address, root: Hex): Hex {
  return encodePacked(
    ["string", "uint256", "address", "address", "bytes32"],
    ["qorax:receipt-batch:v1", BigInt(chainId), registry, signer, root],
  );
}
