/**
 * The agent team's identities and the owner's task grant in PolicyManager.
 *
 * A child agent (research, analysis, presentation) gets a fresh ML-DSA-87 key per task. It
 * has no account and never sends a transaction: it only calls tools through the gateway.
 * Its key is committed in its PolicyManager grant: the grant's `agent` address is
 *
 *   childAgentAddress(pk) = last 20 bytes of keccak256("qorax:child-key:v1" || pk)
 *
 * so whoever reads the child grant from the chain knows which key may act under it. The
 * gateway authenticates a child by recomputing that address from the key the child
 * presents and comparing it with the on-chain grant; no certificate from the parent is
 * needed, and no secp256k1 key exists for the address, so the child cannot delegate
 * further on chain (PolicyManager.delegate needs msg.sender == the grant's agent).
 */
import { evmToQor, generatePqcKeypair, qorToEvm } from "@qorechain/sdk";
import { createHash, randomBytes } from "node:crypto";
import { concat, getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import type { MessageSigner, UnifiedAccount } from "./accounts.ts";
import type { QoreNetwork } from "./network.ts";
import { capabilityRegistryAbi } from "./registry-abi.ts";
import { registryAddresses, registryClient, type RegistryClient } from "./registry.ts";
import { sortCapabilityKeys, versionKey, type GrantTerms } from "./registry-messages.ts";

export const CHILD_KEY_DOMAIN = "qorax:child-key:v1";
/** ML-DSA-87 public key length in bytes. */
export const MLDSA87_PUBLIC_KEY_BYTES = 2592;

/** The address a child's ML-DSA-87 key is committed to in its PolicyManager grant. */
export function childAgentAddress(publicKey: Uint8Array): Address {
  if (publicKey.length !== MLDSA87_PUBLIC_KEY_BYTES) throw new Error(`an ML-DSA-87 public key is ${MLDSA87_PUBLIC_KEY_BYTES} bytes`);
  const h = keccak256(concat([toHex(CHILD_KEY_DOMAIN), toHex(publicKey)]));
  return getAddress(`0x${h.slice(-40)}`);
}

/** A child agent's signer: messages go out `from` the qor1 spelling of its committed address. */
export interface ChildSigner extends MessageSigner {
  evm: Address;
  /** Short fingerprint of the public key, for display (sha-256, first 8 bytes). */
  fingerprint: string;
}

/** A fresh child identity for one task. The secret key lives only in this process's memory. */
export function newChildSigner(): ChildSigner {
  const pqc = generatePqcKeypair();
  const evm = childAgentAddress(pqc.publicKey);
  return { cosmos: evmToQor(evm), evm, pqc, fingerprint: keyFingerprint(pqc.publicKey) };
}

export const keyFingerprint = (publicKey: Uint8Array): string => createHash("sha256").update(publicKey).digest("hex").slice(0, 16);

/** The 0x form of a qor1 address (same 20 bytes), or undefined when it is not one. */
export function evmOfQor(qor: string): Address | undefined {
  try {
    return getAddress(qorToEvm(qor));
  } catch {
    return undefined;
  }
}

/** A capability as the gateway lists it. */
export interface CapabilityRef {
  id: string;
  version: string;
}

/** The sorted version keys PolicyManager takes for a set of capabilities. */
export const capabilityVersionKeys = (caps: CapabilityRef[]): Hex[] => sortCapabilityKeys(caps.map((c) => versionKey(c.id, c.version)));

/** A random uint256 nonce: PolicyManager accepts each (issuer, nonce) once. */
export const randomGrantNonce = (): bigint => BigInt(toHex(randomBytes(32)));

/** The owner's root grant for a TaskEscrow task: never more than the escrow holds. */
export function taskGrantTerms(t: {
  taskId: Hex;
  agent: Address;
  capabilities: CapabilityRef[];
  budgetWei: bigint;
  perCallWei: bigint;
  maxCalls: number;
  /** Unix seconds; at most the escrow task's expiry. */
  expiresAt: number | bigint;
  nonce?: bigint;
}): GrantTerms {
  return {
    taskId: t.taskId,
    agent: getAddress(t.agent),
    capabilities: capabilityVersionKeys(t.capabilities),
    budget: t.budgetWei,
    perCallCap: t.perCallWei,
    maxCalls: t.maxCalls,
    expiresAt: BigInt(t.expiresAt),
    nonce: t.nonce ?? randomGrantNonce(),
  };
}

/** PolicyManager's address on `net` (built in for testnet, or POLICY_MANAGER_ADDRESS). */
export const policyManagerAddress = (net: QoreNetwork, env: NodeJS.ProcessEnv = process.env): Address => registryAddresses(net, env).policyManager;

/**
 * The owner records the task's root grant in PolicyManager, right after openEscrowTask.
 * Capabilities are pinned as version keys; any that CapabilityRegistry does not list as
 * usable are left out of the on-chain grant (PolicyManager would refuse the whole grant).
 * Needs a live owner window that admits PolicyManager.
 */
export async function recordTaskGrant(
  net: QoreNetwork,
  owner: UnifiedAccount,
  t: Omit<Parameters<typeof taskGrantTerms>[0], "capabilities"> & { capabilities: CapabilityRef[] },
): Promise<{ grantHash: Hex; url: string; txHash: Hex; capabilities: CapabilityRef[]; leftOut: CapabilityRef[] }> {
  const reg = registryClient(net);
  const { usable, unusable } = await usableCapabilities(reg, t.capabilities);
  if (!usable.length) throw new Error(`none of ${t.capabilities.map((c) => `${c.id}@${c.version}`).join(", ")} is published in CapabilityRegistry`);
  const { grantHash, tx } = await reg.recordGrant(owner, taskGrantTerms({ ...t, capabilities: usable }));
  return { grantHash, url: tx.url, txHash: tx.txHash, capabilities: usable, leftOut: unusable };
}

/** Which of `caps` CapabilityRegistry lists as usable now (PolicyManager refuses the others). */
export async function usableCapabilities(
  reg: Pick<RegistryClient, "pub" | "addresses">,
  caps: CapabilityRef[],
): Promise<{ usable: CapabilityRef[]; unusable: CapabilityRef[] }> {
  const ok = await Promise.all(
    caps.map((c) =>
      reg.pub.readContract({ address: reg.addresses.capabilityRegistry, abi: capabilityRegistryAbi, functionName: "isUsable", args: [versionKey(c.id, c.version)] }),
    ),
  );
  return { usable: caps.filter((_, i) => ok[i]), unusable: caps.filter((_, i) => !ok[i]) };
}
