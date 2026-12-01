/**
 * Deliverable verification for Qore Connect (verify_deliverable, and the deliverable record
 * in get_task_result).
 *
 * Each deliverable is sealed to the owner's ML-KEM-1024 + X25519 key, content-addressed
 * (qorax://<sealedHash>), signed by the task's agent with ML-DSA-87, checked on chain with
 * pqcVerify and minted to the owner as an ERC-721 by DeliverableRegistry (docs/deliverables.md).
 * The backends pass deliverableConnectImpl from @qorax/core as `impl`: it re-checks the token
 * from the chain alone (record, uri, TaskEscrow's owner and agent, the agent's signature taken
 * from the anchor transaction, and the sealed bytes against sealedHash).
 *
 * The registry is DELIVERABLE_REGISTRY_ADDRESS, else the deployment built into @qorax/core;
 * SEALED_DELIVERY=off switches sealed delivery off.
 */
import type { Hex } from "viem";
import { deliveryAddresses, sealedDeliveryOff, type QoreNetwork } from "@qorax/core";

export interface DeliverableRecord {
  taskId: string;
  owner: string;
  contentHash: string;
  sealedHash: string;
  uri: string;
}

export interface DeliverableCheck {
  ok: boolean;
  record?: DeliverableRecord;
  problems: string[];
}

/** verifyDeliverable(net, registryAddress, tokenId), as deliverableConnectImpl provides it. */
export type VerifyDeliverableFn = (net: QoreNetwork, registryAddress: `0x${string}`, tokenId: bigint) => Promise<DeliverableCheck>;

export interface DeliverableVerifier {
  /** False when no registry or no verifier is configured; `reason` says which. */
  readonly wired: boolean;
  readonly registry?: string;
  readonly reason?: string;
  verify(tokenId: bigint): Promise<DeliverableCheck>;
  /** The token minted for a task, when the registry can tell. */
  tokenForTask?(taskId: Hex): Promise<bigint | undefined>;
}

export function deliverableVerifier(
  net: QoreNetwork,
  env: NodeJS.ProcessEnv,
  impl?: { verify: VerifyDeliverableFn; tokenForTask?: (net: QoreNetwork, registry: `0x${string}`, taskId: Hex) => Promise<bigint | undefined> },
): DeliverableVerifier {
  let registry: `0x${string}` | undefined;
  let why: string | undefined;
  try {
    registry = deliveryAddresses(net, env)?.registry;
    if (!registry) why = sealedDeliveryOff(env) ? "sealed delivery is off on this backend (SEALED_DELIVERY=off)" : `no DeliverableRegistry is known for ${net.name}`;
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
  }
  if (registry && !impl) why = "this backend has no deliverable verifier configured";
  if (!registry || !impl) {
    const reason = why ?? "deliverable verification is not configured";
    return { wired: false, ...(registry ? { registry } : {}), reason, verify: async () => ({ ok: false, problems: [reason] }) };
  }
  const r = registry;
  return {
    wired: true,
    registry: r,
    verify: (tokenId) => impl.verify(net, r, tokenId),
    ...(impl.tokenForTask ? { tokenForTask: (taskId: Hex) => impl.tokenForTask!(net, r, taskId) } : {}),
  };
}
