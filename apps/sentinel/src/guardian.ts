/**
 * Sentinel checks for the Liquidity Guardian and the QoreAgent L2 (docs/guardian.md):
 *
 *   vault     every Rebalanced / CashedOut event inside the mandate in force at that block
 *             (executor, per-trade and daily caps, slippage against the oracle price, the
 *             cash-out threshold), and its oracle report signed by the registered provider:
 *             the report and signature are taken from the transaction's calldata and checked
 *             off chain with ML-DSA-87 against the provider key the chain holds
 *   l2        no batch of ours rejected by a challenge; the agent's paid data under the current
 *             mandate within its data budget (from the sequencer's receipts); every exit claimed
 *             only after its batch was final
 */
import { createPublicClient, decodeFunctionData, getAddress, http, parseEventLogs, type Abi, type Address, type Hex, type PublicClient } from "viem";
import {
  BPS,
  agentRollupAbi,
  agentVaultAbi,
  defiClient,
  evmChain,
  fairOut,
  formatE8,
  l2RollupAddress,
  L2_DEPLOYMENTS,
  verifyPriceReport,
  type PriceReport,
  type QoreNetwork,
} from "@qorax/core";
import type { Area, Evidence, Severity } from "./types.ts";

export interface MandateAt {
  block: bigint;
  logIndex: number;
  executor: Address;
  maxTradeQuotePerTx: bigint;
  maxTradeQuotePerDay: bigint;
  maxSlippageBps: number;
  cashOutBelowPrice: bigint;
  dataBudgetWei: bigint;
  time: number;
}

export interface VaultTrade {
  vault: Address;
  kind: "rebalance" | "cash-out";
  tx: Hex;
  block: bigint;
  logIndex: number;
  executor: Address;
  zeroForOne: boolean;
  amountIn: bigint;
  amountOut: bigint;
  oraclePrice: bigint;
  round: bigint;
  tradeQuote: bigint;
  spentToday: bigint;
  /** The report the transaction carried, checked against the provider's key. */
  signature: "verified" | "failed" | "unchecked";
  sigDetail?: string;
}

export interface GuardianFacts {
  vaults: { address: Address; mandates: MandateAt[]; trades: VaultTrade[] }[];
  provider?: { evmAddress: Address; pubkey: Hex };
  l2?: {
    rollup: Address;
    batches: { index: number; sequencerId: Hex; finalAt: number; tx: Hex }[];
    rejected: { index: number; challengedIndex: number; tx: Hex }[];
    claims: { batchIndex: number; withdrawalIndex: number; tx: Hex; time: number; finalAt?: number }[];
    /** The agent's paid data since the current mandate was set (sequencer receipts), wei. */
    dataSpend?: { agent: Address; wei: bigint; calls: number; budgetWei: bigint; since: number; source: string };
  };
  notes: string[];
}

const CHUNK = 10_000n;

async function logsChunked(pub: PublicClient, address: Address, abi: Abi, from: bigint, to: bigint) {
  const out: Awaited<ReturnType<PublicClient["getLogs"]>> = [];
  for (let a = from; a <= to; a += CHUNK) {
    const b = a + CHUNK - 1n > to ? to : a + CHUNK - 1n;
    out.push(...(await pub.getLogs({ address, fromBlock: a, toBlock: b })));
  }
  return parseEventLogs({ abi, logs: out });
}

export async function collectGuardianFacts(
  net: QoreNetwork,
  o: { owner?: string; agent?: string; sequencerUrl?: string; pub?: PublicClient; env?: NodeJS.ProcessEnv } = {},
): Promise<GuardianFacts> {
  const notes: string[] = [];
  const pub = o.pub ?? (createPublicClient({ chain: evmChain(net), transport: http(net.evmRpc, { retryCount: 3 }) }) as PublicClient);
  const dc = defiClient(net, undefined, pub);
  const head = await pub.getBlockNumber();
  const provider = await dc.oracleProviderKey().then((k) => ({ evmAddress: k.evmAddress, pubkey: k.pubkey })).catch((e: unknown) => {
    notes.push(`oracle provider key unreadable: ${(e as Error).message}`);
    return undefined;
  });
  const blockTime = new Map<bigint, number>();
  const timeOf = async (b: bigint) => {
    if (!blockTime.has(b)) blockTime.set(b, Number((await pub.getBlock({ blockNumber: b })).timestamp));
    return blockTime.get(b)!;
  };

  const vaults: GuardianFacts["vaults"] = [];
  const owner = o.owner && /^0x[0-9a-fA-F]{40}$/.test(o.owner) ? getAddress(o.owner) : undefined;
  for (const vault of owner ? await dc.vaultsOf(owner) : []) {
    const evs = await dc.vaultEvents(vault);
    const mandates: MandateAt[] = [];
    const trades: VaultTrade[] = [];
    for (const e of evs) {
      const a = e.args as Record<string, unknown>;
      if (e.event === "MandateSet") {
        mandates.push({
          block: e.blockNumber,
          logIndex: e.logIndex,
          executor: a.executor as Address,
          maxTradeQuotePerTx: a.maxTradeQuotePerTx as bigint,
          maxTradeQuotePerDay: a.maxTradeQuotePerDay as bigint,
          maxSlippageBps: Number(a.maxSlippageBps),
          cashOutBelowPrice: a.cashOutBelowPrice as bigint,
          dataBudgetWei: a.dataBudgetWei as bigint,
          time: await timeOf(e.blockNumber),
        });
      } else if (e.event === "Rebalanced" || e.event === "CashedOut") {
        const t: VaultTrade = {
          vault,
          kind: e.event === "Rebalanced" ? "rebalance" : "cash-out",
          tx: e.txHash,
          block: e.blockNumber,
          logIndex: e.logIndex,
          executor: a.executor as Address,
          zeroForOne: e.event === "Rebalanced" ? Boolean(a.zeroForOne) : true,
          amountIn: a.amountIn as bigint,
          amountOut: a.amountOut as bigint,
          oraclePrice: a.oraclePrice as bigint,
          round: a.round as bigint,
          tradeQuote: (a.tradeQuote as bigint | undefined) ?? 0n,
          spentToday: (a.spentToday as bigint | undefined) ?? 0n,
          signature: "unchecked",
        };
        // The report the executor carried, from the calldata, checked against the provider's key.
        try {
          const tx = await pub.getTransaction({ hash: e.txHash });
          const call = decodeFunctionData({ abi: agentVaultAbi, data: tx.input });
          const args = call.args as readonly unknown[];
          const report = (call.functionName === "rebalance" ? args[4] : args[2]) as PriceReport;
          const signature = (call.functionName === "rebalance" ? args[5] : args[3]) as Hex;
          if (!provider) t.signature = "unchecked";
          else if (report.round !== t.round) {
            t.signature = "failed";
            t.sigDetail = `calldata round ${report.round} differs from the event's ${t.round}`;
          } else t.signature = verifyPriceReport(report, signature, provider.pubkey, net.evmChainId, dc.addresses.oracle) ? "verified" : "failed";
        } catch (err) {
          t.sigDetail = `calldata unreadable: ${(err as Error).message.split("\n")[0]}`;
        }
        trades.push(t);
      }
    }
    vaults.push({ address: vault, mandates, trades });
  }

  // ---------------------------------------------------------------- the L2
  let l2: GuardianFacts["l2"];
  const rollup = l2RollupAddress(net, o.env ?? process.env);
  if (rollup) {
    try {
      const from = BigInt(L2_DEPLOYMENTS[net.name]?.rollup.toLowerCase() === rollup.toLowerCase() ? L2_DEPLOYMENTS[net.name]!.fromBlock : 0);
      const evs = await logsChunked(pub, rollup, agentRollupAbi as Abi, from, head);
      const batches: NonNullable<GuardianFacts["l2"]>["batches"] = [];
      const rejected: NonNullable<GuardianFacts["l2"]>["rejected"] = [];
      const claims: NonNullable<GuardianFacts["l2"]>["claims"] = [];
      for (const e of evs) {
        const a = e.args as Record<string, unknown>;
        if (e.eventName === "BatchSubmitted") batches.push({ index: Number(a.index), sequencerId: a.sequencerId as Hex, finalAt: Number(a.finalAt), tx: e.transactionHash! });
        else if (e.eventName === "BatchRejected") rejected.push({ index: Number(a.index), challengedIndex: Number(a.challengedIndex), tx: e.transactionHash! });
        else if (e.eventName === "Claimed") claims.push({ batchIndex: Number(a.batchIndex), withdrawalIndex: Number(a.withdrawalIndex), tx: e.transactionHash!, time: await timeOf(e.blockNumber!) });
      }
      for (const c of claims) c.finalAt = batches.find((b) => b.index === c.batchIndex)?.finalAt;
      l2 = { rollup, batches, rejected, claims };
      // The agent's paid data under the current mandate, from the sequencer's receipts.
      const agent = o.agent && /^0x[0-9a-fA-F]{40}$/.test(o.agent) ? getAddress(o.agent) : undefined;
      const current = vaults.flatMap((v) => v.mandates.slice(-1).filter((m) => agent && m.executor.toLowerCase() === agent.toLowerCase()))[0];
      if (agent && current && o.sequencerUrl) {
        try {
          const rs = (await fetch(`${o.sequencerUrl.replace(/\/+$/, "")}/l2/receipts/${agent}?limit=500`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json())) as { memo: string; amountWei: string; sequencedAt: number }[];
          const data = rs.filter((r) => /oracle\.price|pool\.snapshot/.test(r.memo) && r.sequencedAt >= current.time);
          l2.dataSpend = { agent, wei: data.reduce((s, r) => s + BigInt(r.amountWei), 0n), calls: data.length, budgetWei: current.dataBudgetWei, since: current.time, source: o.sequencerUrl };
        } catch (e) {
          notes.push(`agent data spend unchecked: sequencer ${o.sequencerUrl} unreachable (${(e as Error).message})`);
        }
      } else if (agent && current) notes.push("agent data spend unchecked: no sequencer URL (L2_SEQUENCER_URL)");
    } catch (e) {
      notes.push(`L2 events unreadable: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  return { vaults, ...(provider ? { provider } : {}), ...(l2 ? { l2 } : {}), notes };
}

type Add = (severity: Severity, area: Area, id: string, title: string, detail: string, evidence?: Evidence[]) => void;
type CheckFn = (area: Area, name: string, ok: boolean, detail: string) => void;

const q = (v: bigint) => `${Number(v / 10n ** 14n) / 10_000}`;

/** Judge the facts: findings for every breach, one check line per invariant. */
export function guardianChecks(f: GuardianFacts, explorer: string, add: Add, check: CheckFn): void {
  const txUrl = (h: string) => `${explorer}/tx/${h}`;
  let trades = 0;
  let inMandate = 0;
  let signed = 0;
  let unchecked = 0;
  for (const v of f.vaults) {
    for (const t of v.trades) {
      trades++;
      // The mandate in force: the last MandateSet before the trade.
      const m = [...v.mandates].reverse().find((x) => x.block < t.block || (x.block === t.block && x.logIndex < t.logIndex));
      const ev: Evidence[] = [{ label: `${t.kind} ${t.tx.slice(0, 10)}…`, url: txUrl(t.tx) }];
      const problems: string[] = [];
      if (!m) problems.push("no mandate was set before it");
      else {
        if (t.executor.toLowerCase() !== m.executor.toLowerCase()) problems.push(`executor ${t.executor} is not the mandate's ${m.executor}`);
        if (t.kind === "rebalance") {
          if (t.tradeQuote > m.maxTradeQuotePerTx) problems.push(`trade ${q(t.tradeQuote)} qUSD over the per-trade cap ${q(m.maxTradeQuotePerTx)}`);
          if (t.spentToday > m.maxTradeQuotePerDay) problems.push(`day total ${q(t.spentToday)} qUSD over the daily cap ${q(m.maxTradeQuotePerDay)}`);
        } else if (!(m.cashOutBelowPrice > 0n && t.oraclePrice < m.cashOutBelowPrice)) {
          problems.push(`cash-out at oracle ${formatE8(t.oraclePrice)}, not below the threshold ${formatE8(m.cashOutBelowPrice)}`);
        }
        const floor = (fairOut(t.zeroForOne, t.amountIn, t.oraclePrice) * (BPS - BigInt(m.maxSlippageBps))) / BPS;
        if (t.amountOut < floor) problems.push(`paid ${q(t.amountOut)}, under the slippage floor ${q(floor)} (${m.maxSlippageBps} bps)`);
      }
      if (problems.length === 0) inMandate++;
      else add("critical", "guardian", `outside-mandate:${t.tx.toLowerCase()}`, `A vault ${t.kind} outside its mandate`, problems.join("; "), ev);
      if (t.signature === "verified") signed++;
      else if (t.signature === "failed") add("critical", "guardian", `oracle-sig:${t.tx.toLowerCase()}`, `A vault ${t.kind} carried a report not signed by the oracle provider`, t.sigDetail ?? "ML-DSA-87 verification failed against the provider key on chain", ev);
      else unchecked++;
    }
  }
  check("guardian", "vault trades within their mandate (executor, caps, slippage, cash-out threshold)", inMandate === trades, `${inMandate}/${trades} Rebalanced/CashedOut events`);
  check("guardian", "vault trades carried an oracle report signed by the registered provider (ML-DSA-87, off chain)", signed + unchecked === trades && signed === trades, `${signed}/${trades} verified${unchecked ? `, ${unchecked} unchecked` : ""}`);

  const l2 = f.l2;
  if (!l2) return;
  const ours = new Set(l2.batches.map((b) => b.sequencerId.toLowerCase()));
  const bad = l2.rejected;
  for (const r of bad) add("high", "l2", `rejected:${r.index}`, `L2 batch ${r.index} was rejected by a challenge`, `Challenged at batch ${r.challengedIndex}; its state and every later batch were rolled back.`, [{ label: "rejection", url: txUrl(r.tx) }]);
  check("l2", "no batch of the rollup rejected by a challenge", bad.length === 0, bad.length ? `${bad.length} rejected (batches ${bad.map((b) => b.index).join(", ")})` : `${l2.batches.length} batches from ${ours.size} sequencer(s), none rejected`);
  const early = l2.claims.filter((c) => c.finalAt === undefined || c.time < c.finalAt);
  for (const c of early) add("critical", "l2", `early-claim:${c.tx.toLowerCase()}`, `Exit ${c.batchIndex}:${c.withdrawalIndex} claimed before its batch was final`, `Claimed at ${c.time}, final at ${c.finalAt ?? "unknown"}.`, [{ label: "claim", url: txUrl(c.tx) }]);
  check("l2", "every exit claimed only after its batch was final", early.length === 0, `${l2.claims.length - early.length}/${l2.claims.length} claims after finality`);
  if (l2.dataSpend) {
    const d = l2.dataSpend;
    const ok = d.wei <= d.budgetWei;
    if (!ok) add("high", "guardian", `data-budget:${d.agent.toLowerCase()}:${d.since}`, "The agent's paid data is over the mandate's data budget", `${q(d.wei)} QOR in ${d.calls} calls since the mandate was set, budget ${q(d.budgetWei)} QOR (the vault does not enforce it; the agent must).`);
    check("guardian", "agent L2 data spend within the mandate's data budget", ok, `${q(d.wei)} of ${q(d.budgetWei)} QOR, ${d.calls} paid calls since the mandate (receipts from ${d.source})`);
  }
}
