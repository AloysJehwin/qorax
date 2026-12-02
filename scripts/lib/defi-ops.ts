/**
 * Shared plumbing for the Liquidity Guardian CLIs (scripts/defi.ts, scripts/defi-market.ts):
 * accounts, scoped EVM windows, the shared testnet lock, and the evidence record in
 * contracts/deployments/<network>.defi.json.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPublicClient, http, type Address, type Hex, type PublicClient } from "viem";
import { evmChain, openWindow, qorToUqor, txUrl, windowStatus, type QoreNetwork, type UnifiedAccount } from "@qorax/core";

export interface DefiRecord {
  network: string;
  evmChainId: number;
  deployer?: Address;
  deployedAt?: string;
  compiler?: string;
  fromBlock?: string;
  pair?: string;
  oracleProviderAgentId?: string;
  oracleMaxAge?: number;
  contracts?: { qusd: Address; qeth: Address; amm: Address; oracle: Address; vaultFactory: Address };
  deployTxs?: Record<string, string>;
  ownerVault?: Address;
  marketBot?: Address;
  /** Every transaction this tooling sent, in order. */
  evidence: EvidenceRow[];
}

export interface EvidenceRow {
  at: string;
  step: string;
  account: "owner" | "agent" | "market-bot" | "gateway";
  tx: string;
  url: string;
  gasUsed?: string;
  /** Wei the account spent on it (gas, or the window fee). */
  costWei?: string;
  status?: "success" | "reverted" | "window";
  note?: string;
}

export const recordPath = (net: QoreNetwork): string => resolve(`contracts/deployments/${net.name}.defi.json`);

export function readRecord(net: QoreNetwork): DefiRecord {
  const p = recordPath(net);
  if (existsSync(p)) return JSON.parse(readFileSync(p, "utf8")) as DefiRecord;
  return { network: net.chainId, evmChainId: net.evmChainId, evidence: [] };
}

export function writeRecord(net: QoreNetwork, r: DefiRecord): void {
  mkdirSync(resolve("contracts/deployments"), { recursive: true });
  writeFileSync(recordPath(net), `${JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
}

export function addEvidence(net: QoreNetwork, row: Omit<EvidenceRow, "at">): void {
  const r = readRecord(net);
  r.evidence.push({ at: new Date().toISOString(), ...row });
  writeRecord(net, r);
}

export const publicClient = (net: QoreNetwork): PublicClient =>
  createPublicClient({ chain: evmChain(net), transport: http(net.evmRpc, { retryCount: 5, retryDelay: 800 }) }) as PublicClient;

/** Gas used times the effective gas price, from the receipt. */
export async function txCost(pub: PublicClient, hash: Hex): Promise<{ gasUsed: bigint; costWei: bigint; status: "success" | "reverted" }> {
  const r = await pub.getTransactionReceipt({ hash });
  return { gasUsed: r.gasUsed, costWei: r.gasUsed * r.effectiveGasPrice, status: r.status };
}

export const fmtQor = (wei: bigint): string => {
  const neg = wei < 0n;
  const a = neg ? -wei : wei;
  const s = `${a / 10n ** 18n}.${(a % 10n ** 18n).toString().padStart(18, "0").slice(0, 6)}`;
  return `${neg ? "-" : ""}${s} QOR`;
};

/**
 * Open a scoped EVM window for `acc` (or an unscoped one when `targets` is empty, which is
 * what contract creation needs) and wait until the chain reports it live.
 */
export async function openScopedWindow(
  net: QoreNetwork,
  acc: UnifiedAccount,
  o: { targets: Address[]; maxTxs: number; maxQor: string; blocks?: number; label: string; account: EvidenceRow["account"] },
): Promise<string> {
  const before = await publicClient(net).getBalance({ address: acc.evm as Address });
  const w = await openWindow(net, acc, {
    blocks: o.blocks ?? 400,
    maxTxs: o.maxTxs,
    maxValueUqor: qorToUqor(o.maxQor),
    ...(o.targets.length ? { allowedTargets: o.targets } : {}),
  });
  if (w.code !== 0) throw new Error(`the chain refused the ${o.account}'s window: ${w.rawLog}`);
  const url = txUrl(net, w.transactionHash);
  const scope = o.targets.length ? `targets ${o.targets.map((t) => `${t.slice(0, 8)}…`).join(", ")}` : "unscoped (contract creation)";
  console.log(`${o.account} window: ${scope}, ${o.maxTxs} txs, ${o.maxQor} QOR cap  ${url}`);
  for (let i = 0; i < 30; i++) {
    if ((await windowStatus(net, acc.cosmos)).live) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  const after = await publicClient(net).getBalance({ address: acc.evm as Address });
  addEvidence(net, { step: o.label, account: o.account, tx: w.transactionHash, url, costWei: (before - after).toString(), status: "window", note: scope });
  return url;
}

/** A live window of `acc` that admits every target and has `txs` left, or false. */
export async function windowAdmits(net: QoreNetwork, address: string, targets: Address[], txs: number): Promise<boolean> {
  const w = await windowStatus(net, address);
  if (!w.live || w.remainingTxs < BigInt(txs) || w.remainingBlocks < 20n || w.nativeOnly) return false;
  if (w.allowedTargets.length === 0) return true;
  const allowed = new Set(w.allowedTargets.map((t) => t.toLowerCase()));
  return targets.every((t) => allowed.has(t.toLowerCase()));
}

// ------------------------------------------------------------------ the shared testnet lock

/**
 * The mkdir lock the parallel agents use for every command that signs a testnet transaction
 * (QORAX_CHAIN_LOCK, default /tmp/qorax-chain.lock): a directory with the holder's pid, freed
 * when the holder exits. `withChainLock` takes it for one function call only, so a long-running
 * process (the market bot) holds it per transaction, never for its whole life.
 */
export const CHAIN_LOCK = process.env.QORAX_CHAIN_LOCK?.trim() || "/tmp/qorax-chain.lock";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export async function withChainLock<T>(fn: () => Promise<T>, o: { lock?: string; maxWaitMs?: number } = {}): Promise<T> {
  const lock = o.lock ?? CHAIN_LOCK;
  const started = Date.now();
  let announced = false;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(`${lock}/pid`, String(process.pid));
      break;
    } catch {
      let holder = 0;
      try {
        holder = Number(readFileSync(`${lock}/pid`, "utf8"));
      } catch {
        // Being created right now: try again.
      }
      if (holder === process.pid) break;
      if (holder && !alive(holder)) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - started > (o.maxWaitMs ?? 30 * 60_000)) throw new Error(`waited too long for the testnet lock ${lock}`);
      if (!announced) {
        console.log(`  waiting for the testnet lock (held by pid ${holder || "?"})...`);
        announced = true;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
