/**
 * Where sealed delivery's contracts are, so it can be on by default: each address comes
 * from the environment first, then from the deployment built into this package.
 *
 *   DeliverableRegistry  env DELIVERABLE_REGISTRY_ADDRESS, else REGISTRY_DEPLOYMENTS
 *   DeliverableData      env DELIVERABLE_DATA_ADDRESS, else DELIVERABLE_DATA_DEPLOYMENTS
 *   AgentRegistry        env AGENT_REGISTRY_ADDRESS, else REGISTRY_DEPLOYMENTS
 *
 * Off switches: SEALED_DELIVERY=off (or DELIVERABLE_REGISTRY_ADDRESS=off) turns sealed
 * delivery off, and the agent writes plain files as before. DELIVERABLE_DATA_ADDRESS=off
 * keeps the sealed bytes in the off-chain store only (the token still anchors their hash).
 */
import { getAddress, type Address } from "viem";
import type { QoreNetwork } from "./network.ts";
import { REGISTRY_DEPLOYMENTS } from "./registry.ts";

/** DeliverableData deployments (`pnpm deliverable deploy-data`), see docs/deliverables.md. */
export const DELIVERABLE_DATA_DEPLOYMENTS: Partial<Record<QoreNetwork["name"], Address>> = {
  testnet: "0x9A9d641E03Bb98bd3fe78F64820A667B027bA606",
};

const OFF = /^(off|false|0|no|none|disabled)$/i;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export interface DeliveryAddresses {
  /** DeliverableRegistry: anchors each file and mints its token to the task owner. */
  registry: Address;
  /** DeliverableData: sealed bytes on chain. Absent when switched off or not deployed. */
  data?: Address;
  /** AgentRegistry: where owners publish the key deliverables are sealed to. */
  agentRegistry?: Address;
  /** Where each address came from. */
  source: { registry: "env" | "built-in"; data?: "env" | "built-in"; agentRegistry?: "env" | "built-in" };
}

/** True when the environment switches sealed delivery off. */
export function sealedDeliveryOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return OFF.test(env.SEALED_DELIVERY?.trim() ?? "") || OFF.test(env.DELIVERABLE_REGISTRY_ADDRESS?.trim() ?? "");
}

function pick(env: NodeJS.ProcessEnv, name: string, builtIn: Address | undefined): { address?: Address; source?: "env" | "built-in"; off?: boolean } {
  const v = env[name]?.trim();
  if (v) {
    if (OFF.test(v)) return { off: true };
    if (!ADDRESS.test(v)) throw new Error(`${name} must be a 0x address (or "off")`);
    return { address: getAddress(v.toLowerCase()), source: "env" };
  }
  return builtIn ? { address: getAddress(builtIn), source: "built-in" } : {};
}

/**
 * Sealed delivery's contracts on `net`, or undefined when it is switched off or no
 * DeliverableRegistry is known for this network. Throws on a malformed address.
 */
export function deliveryAddresses(net: Pick<QoreNetwork, "name">, env: NodeJS.ProcessEnv = process.env): DeliveryAddresses | undefined {
  if (sealedDeliveryOff(env)) return undefined;
  const dep = REGISTRY_DEPLOYMENTS[net.name];
  const registry = pick(env, "DELIVERABLE_REGISTRY_ADDRESS", dep?.deliverableRegistry);
  if (!registry.address) return undefined;
  const data = pick(env, "DELIVERABLE_DATA_ADDRESS", DELIVERABLE_DATA_DEPLOYMENTS[net.name]);
  const agentRegistry = pick(env, "AGENT_REGISTRY_ADDRESS", dep?.agentRegistry);
  return {
    registry: registry.address,
    ...(data.address ? { data: data.address } : {}),
    ...(agentRegistry.address ? { agentRegistry: agentRegistry.address } : {}),
    source: {
      registry: registry.source!,
      ...(data.source ? { data: data.source } : {}),
      ...(agentRegistry.source ? { agentRegistry: agentRegistry.source } : {}),
    },
  };
}
