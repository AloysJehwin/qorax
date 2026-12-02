/**
 * The Sentinel's configuration on the owner's machine (CLI and the local control API): the
 * public addresses from the root .env, the artifacts this checkout holds, and the gateway
 * code to compare with the published artifact hashes. It reads no secret.
 */
import { resolve } from "node:path";
import { getAddress, type Address } from "viem";
import { loadEnv, qoreNetwork } from "@qorax/core";
import { gatewayManifests } from "../../../scripts/lib/gateway-manifests.ts";
import type { SentinelConfig } from "./collect.ts";
import { gatewayAuditSource } from "./scan.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const DEFAULT_ESCROW = "0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0";

/** Where the runtime data lives: QORAX_DATA_ROOT when set (another checkout), else the code root. */
export const dataRoot = (root = REPO_ROOT, env: NodeJS.ProcessEnv = process.env) => env.QORAX_DATA_ROOT?.trim() || root;

/** The rollup watchtower's saved data: SENTINEL_ROLLUP_DATA, else <data root>/apps/rollup/data. */
export const rollupDataDir = (root = REPO_ROOT, env: NodeJS.ProcessEnv = process.env) =>
  env.SENTINEL_ROLLUP_DATA?.trim() || resolve(dataRoot(root, env), "apps/rollup/data");

/** Artifact hashes of the gateway code in `root`, by capability id. */
export function localArtifactHashes(root = REPO_ROOT): Map<string, string> {
  const warn = console.warn;
  console.warn = () => {}; // capabilities without a recipe are skipped quietly here
  try {
    const out = new Map<string, string>();
    for (const m of gatewayManifests("qor1sentinel", "0x0000000000000000000000000000000000000001", root)) out.set(m.capabilityId, m.artifactHash);
    return out;
  } finally {
    console.warn = warn;
  }
}

export function localConfig(root = REPO_ROOT, env: NodeJS.ProcessEnv = process.env): SentinelConfig {
  loadEnv(resolve(root, "apps/sentinel/.env"));
  loadEnv(resolve(root, ".env"));
  const net = qoreNetwork(env);
  const addr = (v: string | undefined): Address | undefined => (v && /^0x[0-9a-fA-F]{40}$/.test(v.trim()) ? getAddress(v.trim()) : undefined);
  const escrow = addr(env.ESCROW_ADDRESS) ?? (DEFAULT_ESCROW as Address);
  const gatewayUrl = env.GATEWAY_URL?.trim() || "http://localhost:8787";
  const hashes = localArtifactHashes(root);
  const agentHint = env.SENTINEL_AGENT_ADDRESS?.trim();
  const ownerHint = addr(env.SENTINEL_OWNER_ADDRESS);
  // Runtime data (task store, receipts, rollup evidence) may live in another checkout.
  const data = dataRoot(root, env);
  return {
    net,
    escrow,
    provider: addr(env.PROVIDER_ADDRESS),
    accounts: { gateway: addr(env.GATEWAY_EVM_ADDRESS), ...(agentHint ? { agent: agentHint } : {}), ...(ownerHint ? { owner: ownerHint } : {}) },
    // The Liquidity Guardian's data-budget check reads the agent's receipts from this sequencer.
    ...(env.L2_SEQUENCER_URL?.trim() ? { l2SequencerUrl: env.L2_SEQUENCER_URL.trim() } : {}),
    escrowFromBlock: env.SENTINEL_FROM_BLOCK ? BigInt(env.SENTINEL_FROM_BLOCK) : undefined,
    gatewayEvents: gatewayAuditSource(gatewayUrl, fetch, `gateway at ${gatewayUrl}`),
    localReceiptsDir: resolve(data, "apps/agent/.receipts"),
    controlTasksFile: resolve(data, "apps/control/data/tasks.json"),
    rollupDataDir: rollupDataDir(root, env),
    artifactHashOf: (id) => hashes.get(id),
  };
}
