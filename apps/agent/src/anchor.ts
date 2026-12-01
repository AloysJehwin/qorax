import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Address, Hex } from "viem";
import {
  MAX_ONCHAIN_SEALED_BYTES,
  anchorDeliverable,
  deliveryAddresses,
  localSealedStore,
  postSealedData,
  qoreNetwork,
  readOwnerKemKey,
  sealDeliverable,
  txUrl,
  type DeliverableDeps,
  type QoreNetwork,
  type UnifiedAccount,
} from "@qorax/core";

/**
 * The agent's side of sealed delivery, shared by the CLI (apps/agent) and the hosted run
 * (apps/hosted). On by default: every deliverable is sealed to the owner's key, posted on
 * chain (or kept in the store when too large), signed with the agent's ML-DSA-87 key and
 * anchored as a token minted to the owner. The contracts come from the env, else the
 * testnet deployment built into @qorax/core; SEALED_DELIVERY=off writes plain files only.
 */

export interface DeliverConfig {
  /** DeliverableRegistry: anchors and mints. Its presence turns sealed delivery on. */
  registry: Address;
  /** DeliverableData: on-chain data availability. Without it, bytes stay in the store only. */
  data?: Address;
  /** AgentRegistry, where the owner publishes the key deliverables are sealed to. */
  agentRegistry?: Address;
  /** Fallback owner seal key (hex, 1,600 or 1,568 bytes) when AgentRegistry has none. */
  ownerKemKey?: string;
  /** Content-addressed folder every sealed blob is also written to. */
  storeDir: string;
  /** Largest sealed envelope posted on chain. */
  onchainMaxBytes: number;
}

/**
 * The sealed-delivery settings. On by default: DeliverableRegistry, DeliverableData and
 * AgentRegistry come from the env, else the deployment built into @qorax/core. Undefined
 * (plain files, as before) when SEALED_DELIVERY=off or no registry is known for the network.
 * DELIVERABLE_DATA_ADDRESS=off keeps sealed bytes off chain.
 */
export function deliverConfigFromEnv(env: NodeJS.ProcessEnv, defaults: { storeDir: string; net?: Pick<QoreNetwork, "name"> }): DeliverConfig | undefined {
  const a = deliveryAddresses(defaults.net ?? qoreNetwork(env), env);
  if (!a) return undefined;
  const max = Number(env.DELIVERABLE_ONCHAIN_MAX_BYTES?.trim() || MAX_ONCHAIN_SEALED_BYTES);
  return {
    registry: a.registry,
    data: a.data,
    agentRegistry: a.agentRegistry,
    ownerKemKey: env.OWNER_MLKEM_PUBLIC_KEY?.trim() || undefined,
    storeDir: env.DELIVERABLE_STORE_DIR?.trim() || defaults.storeDir,
    onchainMaxBytes: Math.min(Number.isFinite(max) && max >= 0 ? max : MAX_ONCHAIN_SEALED_BYTES, MAX_ONCHAIN_SEALED_BYTES),
  };
}

/** Every contract the agent's window must admit: TaskEscrow, plus the registry and DeliverableData when delivery is on. */
export function windowTargets(escrow: Address, cfg?: Pick<DeliverConfig, "registry" | "data">): Address[] {
  return [escrow, ...(cfg ? [cfg.registry, ...(cfg.data ? [cfg.data] : [])] : [])];
}

/** Whether a window's allowed targets cover all of `targets`. */
export const windowAdmits = (allowed: string[], targets: string[]): boolean => {
  const set = new Set(allowed.map((t) => t.toLowerCase()));
  return targets.every((t) => set.has(t.toLowerCase()));
};

/** Extra window transactions sealed delivery needs: one post and one anchor per file. */
export const deliveryTxs = (cfg: DeliverConfig | undefined, files: number): number => (cfg ? files * (cfg.data ? 2 : 1) : 0);

/** The key to seal to: the owner's entry in AgentRegistry, else OWNER_MLKEM_PUBLIC_KEY. */
export async function resolveOwnerKemKey(
  net: QoreNetwork,
  cfg: Pick<DeliverConfig, "agentRegistry" | "ownerKemKey">,
  owner: Address,
  deps?: DeliverableDeps,
): Promise<{ key: Uint8Array | string; source: "agent-registry" | "env" }> {
  if (cfg.agentRegistry) {
    const key = await readOwnerKemKey(net, cfg.agentRegistry, owner, deps).catch(() => undefined);
    if (key) return { key, source: "agent-registry" };
  }
  if (cfg.ownerKemKey) return { key: cfg.ownerKemKey, source: "env" };
  throw new Error(
    "the owner has not published a seal key: run `pnpm deliverable publish-key` (AgentRegistry) or set OWNER_MLKEM_PUBLIC_KEY (from `pnpm deliverable key`)",
  );
}

export interface DeliverableFile {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export const fileFromPath = (path: string): DeliverableFile => ({
  name: basename(path),
  mime: path.endsWith(".pptx")
    ? "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    : path.endsWith(".md")
      ? "text/markdown"
      : path.endsWith(".json")
        ? "application/json"
        : "application/octet-stream",
  bytes: new Uint8Array(readFileSync(path)),
});

/** A sealed file and where its bytes went. */
export interface SealedFile {
  name: string;
  contentHash: Hex;
  sealedHash: Hex;
  /** "chain": the sealed bytes are in DeliverableData; "store": only in the content-addressed store. */
  storage: "chain" | "store";
  dataTxHash?: Hex;
  dataUrl?: string;
  dataGas?: string;
  sealedBytes: number;
  plainBytes: number;
  keySource: "agent-registry" | "env";
}

/** What the run reports for each anchored file (the `deliverable` event). */
export interface AnchoredDeliverable extends SealedFile {
  tokenId: string;
  uri: string;
  txHash: Hex;
  /** Explorer link to the anchor transaction. */
  explorer: string;
  registry: Address;
  anchorGas: string;
}

export interface SealResult {
  anchored: AnchoredDeliverable[];
  /** Sealed and stored or posted, not anchored (`anchor: false`). */
  sealed: SealedFile[];
  failed: { name: string; reason: string }[];
}

/**
 * Seal, store, post and anchor each file, in order (one EVM nonce at a time). A file that
 * fails is reported and the others still go through. With `anchor: false` the files are
 * only sealed and posted (gas measurement, or before the registry is deployed).
 */
export async function sealAndAnchor(
  net: QoreNetwork,
  agent: UnifiedAccount,
  cfg: DeliverConfig,
  job: { taskId: Hex; owner: Address; files: DeliverableFile[]; anchor?: boolean },
  onStep: (kind: string, message: string, url?: string) => void = () => {},
  deps?: DeliverableDeps,
): Promise<SealResult> {
  const { key, source } = await resolveOwnerKemKey(net, cfg, job.owner, deps);
  onStep("sealing", `Sealing ${job.files.length} files to the owner's ML-KEM-1024 + X25519 key (from ${source === "env" ? "OWNER_MLKEM_PUBLIC_KEY" : "AgentRegistry"})`);
  const store = localSealedStore(cfg.storeDir);
  const out: SealResult = { anchored: [], sealed: [], failed: [] };
  for (const f of job.files) {
    try {
      const s = sealDeliverable(f.bytes, key, { chainId: net.chainId, name: f.name, mime: f.mime });
      store.put(s.sealed);
      let posted: Awaited<ReturnType<typeof postSealedData>> | undefined;
      if (cfg.data && s.sealed.length <= cfg.onchainMaxBytes) {
        posted = await postSealedData(net, agent, cfg.data, s.sealed, deps);
        onStep(
          "posted",
          `${f.name}: ${s.sealed.length} sealed bytes posted on chain to DeliverableData${posted.gasUsed ? ` (${posted.gasUsed} gas)` : " (already there)"}`,
          posted.txHash ? txUrl(net, posted.txHash) : undefined,
        );
      } else {
        onStep("stored", `${f.name}: ${s.sealed.length} sealed bytes kept in the content-addressed store (${cfg.data ? "over the on-chain limit" : "no DeliverableData configured"})`);
      }
      const base = {
        name: f.name,
        contentHash: s.contentHash,
        sealedHash: s.sealedHash,
        storage: posted ? ("chain" as const) : ("store" as const),
        ...(posted?.txHash ? { dataTxHash: posted.txHash, dataUrl: txUrl(net, posted.txHash), dataGas: String(posted.gasUsed) } : {}),
        sealedBytes: s.sealed.length,
        plainBytes: f.bytes.length,
        keySource: source,
      };
      if (job.anchor === false) {
        out.sealed.push(base);
        continue;
      }
      const a = await anchorDeliverable(net, agent, cfg.registry, { taskId: job.taskId, contentHash: s.contentHash, sealedHash: s.sealedHash }, deps);
      const d: AnchoredDeliverable = {
        ...base,
        tokenId: a.tokenId.toString(),
        uri: a.uri,
        txHash: a.txHash,
        explorer: txUrl(net, a.txHash),
        registry: cfg.registry,
        anchorGas: a.gasUsed.toString(),
      };
      out.anchored.push(d);
      onStep("anchored", `${f.name}: token #${d.tokenId} minted to the owner, agent's ML-DSA-87 signature verified on chain`, d.explorer);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      out.failed.push({ name: f.name, reason });
      onStep("anchor-failed", `${f.name}: ${reason}`);
    }
  }
  return out;
}
