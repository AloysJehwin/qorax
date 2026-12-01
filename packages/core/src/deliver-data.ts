import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex, decodeFunctionData, hexToBytes, isAddressEqual, parseAbi, type Address, type Hex } from "viem";
import type { UnifiedAccount } from "./accounts.ts";
import type { SealKeyPair } from "@qorechain/qoreseal";
import {
  openDeliverableFile,
  deliverablePublicClient,
  deliverableRegistryClientAbi,
  sendDeliverableTx,
  deliverableSha256,
  verifyDeliverable,
  deliverableWalletClient,
  type DeliverableDeps,
  type DeliverableVerification,
  type OpenedDeliverable,
  type VerifyDeliverableOptions,
} from "./deliver.ts";
import type { QoreNetwork } from "./network.ts";

/**
 * Where sealed deliverables live.
 *
 * On chain (default for anything up to MAX_ONCHAIN_SEALED_BYTES): DeliverableData.post(bytes)
 * takes the sealed envelope as calldata, hashes it with the sha256 precompile and records the
 * block that first carried it under that hash. Reading needs no log index: postedAt(hash) from
 * current state, then that block's transactions, then sha256 again. Anyone can fetch it.
 *
 * Off chain: a content-addressed blob store keyed by the same sha256 (a local folder here;
 * @qorax/store after the merge). Only the hash is anchored; the bytes need a holder.
 */

export const deliverableDataAbi = parseAbi([
  "function post(bytes data) returns (bytes32 sha256Hash)",
  "function postedAt(bytes32 sha256Hash) view returns (uint256 blockNumber)",
  "event Posted(bytes32 indexed sha256Hash, address indexed poster, uint256 size)",
  "error Empty()",
]);

/**
 * Largest sealed envelope posted as calldata in one transaction. Below the 128 KiB
 * transaction-size limit Ethereum nodes enforce, and about 1.6M gas (~0.18 test QOR at the
 * testnet's 112.5 gwei). A pptxgenjs deck seals to ~10 KB, a report to ~3 KB.
 */
export const MAX_ONCHAIN_SEALED_BYTES = 96 * 1024;

export interface SealedPostResult {
  sealedHash: Hex;
  /** Absent when the bytes were already on chain. */
  txHash?: Hex;
  gasUsed?: bigint;
  blockNumber: bigint;
  alreadyPosted: boolean;
}

/** Post sealed bytes to DeliverableData (once; a second post of the same bytes is skipped). */
export async function postSealedData(
  net: QoreNetwork,
  account: Pick<UnifiedAccount, "privateKey">,
  dataAddress: Address,
  sealed: Uint8Array,
  deps?: DeliverableDeps,
): Promise<SealedPostResult> {
  if (sealed.length > MAX_ONCHAIN_SEALED_BYTES) throw new Error(`sealed deliverable is ${sealed.length} bytes; the on-chain limit is ${MAX_ONCHAIN_SEALED_BYTES}`);
  const pub = deliverablePublicClient(net, deps);
  const sealedHash = deliverableSha256(sealed);
  const at = await pub.readContract({ address: dataAddress, abi: deliverableDataAbi, functionName: "postedAt", args: [sealedHash] });
  if (at > 0n) return { sealedHash, blockNumber: at, alreadyPosted: true };
  const r = await sendDeliverableTx(pub, deliverableWalletClient(net, account, deps), {
    address: dataAddress,
    abi: deliverableDataAbi,
    functionName: "post",
    args: [bytesToHex(sealed)],
  });
  return { sealedHash, txHash: r.transactionHash, gasUsed: r.gasUsed, blockNumber: r.blockNumber, alreadyPosted: false };
}

/**
 * Fetch sealed bytes back from the chain by their hash: the block DeliverableData recorded,
 * that block's transactions, the one that posted bytes hashing to `sealedHash`.
 */
export async function fetchSealedFromChain(net: QoreNetwork, dataAddress: Address, sealedHash: Hex, deps?: DeliverableDeps): Promise<Uint8Array | undefined> {
  const pub = deliverablePublicClient(net, deps);
  const at = await pub.readContract({ address: dataAddress, abi: deliverableDataAbi, functionName: "postedAt", args: [sealedHash] });
  if (at === 0n) return undefined;
  const block = await pub.getBlock({ blockNumber: at, includeTransactions: true });
  for (const tx of block.transactions) {
    if (!tx.to || !isAddressEqual(tx.to, dataAddress)) continue;
    try {
      const d = decodeFunctionData({ abi: deliverableDataAbi, data: tx.input });
      if (d.functionName !== "post") continue;
      const bytes = hexToBytes(d.args[0]);
      if (deliverableSha256(bytes).toLowerCase() === sealedHash.toLowerCase()) return bytes;
    } catch {
      // not a post
    }
  }
  return undefined;
}

/** A content-addressed folder of sealed blobs: <dir>/<sha256 hex>. */
export interface SealedDeliverableStore {
  put(sealed: Uint8Array): Hex;
  get(sealedHash: Hex): Uint8Array | undefined;
}

/**
 * Minimal local stand-in for @qorax/store: a folder keyed by sha256, checked on read, so a
 * corrupted or swapped file is never returned.
 */
export function localSealedStore(dir: string): SealedDeliverableStore {
  const file = (h: Hex) => {
    if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error("not a sha256 hash");
    return join(dir, h.slice(2).toLowerCase());
  };
  return {
    put(sealed) {
      const h = deliverableSha256(sealed);
      mkdirSync(dir, { recursive: true });
      const target = file(h);
      if (!existsSync(target)) {
        const tmp = `${target}.${process.pid}.tmp`;
        writeFileSync(tmp, sealed);
        renameSync(tmp, target);
      }
      return h;
    },
    get(h) {
      const f = file(h);
      if (!existsSync(f)) return undefined;
      const bytes = new Uint8Array(readFileSync(f));
      return deliverableSha256(bytes).toLowerCase() === h.toLowerCase() ? bytes : undefined;
    },
  };
}

export interface SealedDeliverableSources {
  /** DeliverableData, for bytes posted on chain. */
  data?: Address;
  /** Content-addressed folder, for bytes kept off chain. */
  store?: SealedDeliverableStore;
}

/** The sealed bytes for a hash: from the chain first, then the store. Always hash-checked. */
export async function fetchSealedDeliverable(net: QoreNetwork, sources: SealedDeliverableSources, sealedHash: Hex, deps?: DeliverableDeps): Promise<Uint8Array | undefined> {
  if (sources.data) {
    const onChain = await fetchSealedFromChain(net, sources.data, sealedHash, deps).catch(() => undefined);
    if (onChain) return onChain;
  }
  return sources.store?.get(sealedHash);
}

export interface OpenedDeliverableToken {
  verification: DeliverableVerification;
  /** Present only when every check passed and the owner's keys opened the bytes. */
  file?: OpenedDeliverable;
  /** Why the file was not opened. */
  error?: string;
}

/**
 * The owner's whole path for one token: verify it from the chain, fetch the sealed bytes
 * (chain, then store), check them against the anchored sealedHash, decrypt with the owner's
 * keys and check the anchored contentHash. Nothing is returned unless all of it holds.
 */
export async function openAnchoredDeliverable(
  net: QoreNetwork,
  registry: Address,
  tokenId: bigint,
  ownerKeys: SealKeyPair,
  sources: SealedDeliverableSources,
  opts: VerifyDeliverableOptions = {},
): Promise<OpenedDeliverableToken> {
  let sealed: Uint8Array | undefined;
  const verification = await verifyDeliverable(
    net,
    registry,
    tokenId,
    async (r) => (sealed = await fetchSealedDeliverable(net, sources, r.sealedHash, opts)),
    opts,
  );
  if (!verification.ok || !verification.record || !sealed) {
    return { verification, error: verification.problems.join("; ") || "verification failed" };
  }
  try {
    const file = openDeliverableFile(ownerKeys, sealed, {
      contentHash: verification.record.contentHash,
      sealedHash: verification.record.sealedHash,
      chainId: net.chainId,
    });
    return { verification, file };
  } catch (e) {
    return { verification, error: e instanceof Error ? e.message : String(e) };
  }
}

/** A verification as plain JSON for APIs and MCP tools: bigints as strings, no null record. */
export function deliverableVerificationJson(v: DeliverableVerification) {
  const r = v.record;
  return {
    ok: v.ok,
    problems: v.problems,
    checks: v.checks,
    ...(r
      ? {
          record: {
            tokenId: r.tokenId.toString(),
            taskId: r.taskId as string,
            owner: r.owner as string,
            ...(r.holder ? { holder: r.holder as string } : {}),
            ...(r.agent ? { agent: r.agent as string } : {}),
            contentHash: r.contentHash as string,
            sealedHash: r.sealedHash as string,
            uri: r.uri,
            ...(r.accepted !== undefined ? { accepted: r.accepted } : {}),
            ...(r.anchoredAt !== undefined ? { anchoredAt: r.anchoredAt } : {}),
            ...(r.anchorTx ? { anchorTx: r.anchorTx as string } : {}),
          },
        }
      : {}),
  };
}

/**
 * The first token anchored for a task (DeliverableAnchored, taskId indexed), scanning back
 * from the head in 10,000-block steps to `fromBlock` (default 50,000 blocks), or undefined.
 */
export async function deliverableTokenForTask(
  net: QoreNetwork,
  registry: Address,
  taskId: Hex,
  deps?: DeliverableDeps,
): Promise<bigint | undefined> {
  const pub = deliverablePublicClient(net, deps);
  const event = deliverableRegistryClientAbi.find((x) => x.type === "event" && x.name === "DeliverableAnchored") as Extract<
    (typeof deliverableRegistryClientAbi)[number],
    { type: "event"; name: "DeliverableAnchored" }
  >;
  const latest = await pub.getBlockNumber();
  const floor = deps?.fromBlock ?? (latest > 50_000n ? latest - 50_000n : 0n);
  for (let to = latest; to >= floor; to -= 10_000n) {
    const from = to - 9_999n > floor ? to - 9_999n : floor;
    const logs = await pub.getLogs({ address: registry, event, args: { taskId }, fromBlock: from, toBlock: to });
    const ids = logs.map((l) => l.args.tokenId).filter((t): t is bigint => t !== undefined);
    if (ids.length) return ids.reduce((a, b) => (b < a ? b : a));
    if (from === floor) break;
  }
  return undefined;
}

/**
 * What Qore Connect (apps/mcp, `deliverableVerifier`) needs: verify a token from the chain,
 * sealed bytes included (DeliverableData, then the store), and find a task's token.
 */
export function deliverableConnectImpl(
  opts: { data?: Address; store?: SealedDeliverableStore; escrow?: Address; fromBlock?: bigint; deps?: DeliverableDeps } = {},
) {
  const sources: SealedDeliverableSources = { data: opts.data, store: opts.store };
  const deps: DeliverableDeps = { ...opts.deps, ...(opts.fromBlock !== undefined ? { fromBlock: opts.fromBlock } : {}) };
  return {
    verify: async (net: QoreNetwork, registry: Address, tokenId: bigint) =>
      deliverableVerificationJson(
        await verifyDeliverable(net, registry, tokenId, (r) => fetchSealedDeliverable(net, sources, r.sealedHash, deps), {
          ...deps,
          ...(opts.escrow ? { escrow: opts.escrow } : {}),
        }),
      ),
    tokenForTask: (net: QoreNetwork, registry: Address, taskId: Hex) => deliverableTokenForTask(net, registry, taskId, deps),
  };
}

/** A file name from a deliverable's (untrusted) metadata that is safe to write in one folder. */
export function safeDeliverableName(name: string | undefined, fallback: string): string {
  const base = (name ?? "").split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 120);
  return clean || fallback;
}
