/**
 * The Guardian's ports against the real chain, gateway and L2 sequencer.
 *
 *   watcher   oracle.price and pool.snapshot bought over x402 on the QoreAgent L2, paid from
 *             the agent's L2 balance; terms checked against CapabilityRegistry; each answer's
 *             ML-DSA-87 signature checked against the oracle provider's key read from the chain
 *   executor  the vault's answer by eth_call first, then rebalance/cashOut from the agent's
 *             own account, inside its own EVM window (vault + DeliverableRegistry only)
 *   risk      data.analyze through the gateway (/v1/invoke under the owner's signed grant for
 *             the session's task): Docker locally, Vercel Sandbox hosted, never unsandboxed
 *   reporter  the session report sealed to the owner's ML-KEM key, posted to DeliverableData
 *             (owner pays), anchored and minted by DeliverableRegistry (the agent signs)
 *
 * Every transaction takes the shared testnet lock (QORAX_CHAIN_LOCK) for that one transaction.
 */
import { createPublicClient, getAddress, http, parseEventLogs, type Abi, type Address, type PublicClient } from "viem";
import {
  X402Error,
  agentVaultAbi,
  anchorDeliverable,
  defiClient,
  deliveryAddresses,
  deriveOwnerKemKeypair,
  discoverCapability,
  ensureWindowFor,
  evmChain,
  l2Client,
  openEscrowTask,
  openWindow,
  postSealedData,
  qorToUqor,
  readOwnerKemKey,
  registryClient,
  reportFromJson,
  requirementProblems,
  sealDeliverable,
  sendGrant,
  signEnvelope,
  txUrl,
  verifyPoolSnapshot,
  verifyPriceReport,
  windowStatus,
  x402Fetch,
  x402Url,
  type DefiClient,
  type Discovery,
  type L2Receipt,
  type PriceReportJson,
  type QoreNetwork,
  type UnifiedAccount,
} from "@qorax/core";
import { withChainLock } from "../../../apps/rollup/src/chain-lock.ts";
import type { ExecArgs, GuardianPorts, PriceTick, RiskRow, SealResult, SetupStep, SnapshotTick, TradeResult, VaultRead } from "./runner.ts";
import type { Hex, PaidCall } from "./types.ts";

export interface LiveConfig {
  net: QoreNetwork;
  owner: UnifiedAccount;
  agent: UnifiedAccount;
  /** The owner's recovery phrase: only to derive the seal key when none is published or configured. */
  ownerMnemonic?: string;
  ownerKemPublicKey?: string;
  /** Gateway base URL (local http://127.0.0.1:8787; hosted: the in-process gateway). */
  gatewayUrl: string;
  gatewayFetch?: typeof fetch;
  /** The gateway's EVM address (TaskEscrow's `gateway`). */
  gatewayEvm: Address;
  /** The provider address the capabilities pay (TaskEscrow's approved provider). */
  provider: Address;
  escrow: Address;
  /** Sequencer API base (http://127.0.0.1:8790, or the hosted /api). */
  sequencerUrl: string;
  sequencerFetch?: typeof fetch;
  /** Post pending L2 payments now (hosted: ctx.l2.seq.flush()). Default: POST /l2/flush. */
  flush?: () => Promise<void>;
  l2AdminToken?: string;
  vault?: Address;
  /** Most the owner deposits into the rollup for the agent per session (wei). Default 0.6 QOR. */
  maxTopUpWei?: bigint;
  /** Skip the sandboxed risk run (e.g. no grant possible). */
  risk?: boolean;
  /** false: no TaskEscrow task and no sealed report (dry runs). Default true. */
  sealReport?: boolean;
  log?: (s: string) => void;
  pub?: PublicClient;
}

const QOR = (v: bigint) => `${Number(v / 10n ** 12n) / 1e6} QOR`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The risk computation sent to the sandbox: plain numpy over the session's ticks. */
export const RISK_PY = `p = df["oracle"].astype(float).to_numpy()
q = df["pool"].astype(float).to_numpy()
d = df["deviationBps"].astype(float)
r = np.diff(np.log(p)) if len(p) > 1 else np.array([0.0])
peak = np.maximum.accumulate(p)
result = {
  "ticks": int(len(p)),
  "volatilityBps": round(float(np.std(r, ddof=1)) * 1e4, 3) if len(r) > 1 else 0.0,
  "var95Bps": round(float(-np.percentile(r, 5)) * 1e4, 3) if len(r) > 1 else 0.0,
  "maxDrawdownBps": round(float(((p / peak) - 1).min()) * 1e4, 3),
  "poolVolatilityBps": round(float(np.std(np.diff(np.log(q)), ddof=1)) * 1e4, 3) if len(q) > 2 else 0.0,
  "deviationMeanBps": round(float(d.mean()), 2),
  "deviationMaxAbsBps": round(float(d.abs().max()), 2),
  "oracleMin": float(p.min()),
  "oracleMax": float(p.max()),
}`;

export function liveGuardianPorts(c: LiveConfig): GuardianPorts & { vaultAddress(): Promise<Address>; dc: DefiClient } {
  const { net, owner, agent } = c;
  const log = c.log ?? (() => {});
  const pub = c.pub ?? (createPublicClient({ chain: evmChain(net), transport: http(net.evmRpc, { retryCount: 4, retryDelay: 700 }) }) as PublicClient);
  const dc = defiClient(net, undefined, pub);
  const registry = registryClient(net);
  const delivery = deliveryAddresses(net);
  const l2 = l2Client(net, { sequencerUrl: c.sequencerUrl, ...(c.sequencerFetch ? { fetchImpl: c.sequencerFetch } : {}) });
  const gwFetch = c.gatewayFetch ?? fetch;
  const lock = <T>(fn: () => Promise<T>) => withChainLock(fn, process.env.QORAX_CHAIN_LOCK?.trim(), log);
  let vaultAddr: Address | undefined = c.vault;
  let providerKey: Promise<{ evmAddress: Address; pubkey: Hex }> | undefined;
  const discovered = new Map<string, Promise<Discovery>>();
  let sessionTask: Hex | undefined;
  let riskNote: string | undefined;

  const vaultAddress = async (): Promise<Address> => {
    if (vaultAddr) return vaultAddr;
    const vs = await dc.vaultsOf(getAddress(owner.evm));
    if (!vs.length) throw new Error("the owner has no vault: create one and set a mandate first");
    vaultAddr = vs[0]!;
    return vaultAddr;
  };
  const provider = () => (providerKey ??= dc.oracleProviderKey().then((k) => ({ evmAddress: k.evmAddress, pubkey: k.pubkey })));

  const costOf = async (hash: Hex): Promise<bigint> => {
    const r = await pub.getTransactionReceipt({ hash });
    return r.gasUsed * r.effectiveGasPrice;
  };

  /** Buy one capability over x402, on the L2 only (never an L1 transfer from the agent). */
  async function buy(id: string, input: Record<string, unknown>): Promise<{ result: Record<string, unknown>; receipt: PaidCall; priceWei: bigint }> {
    let d = discovered.get(id);
    if (!d) {
      d = discoverCapability(registry, id);
      discovered.set(id, d);
      d.catch(() => discovered.delete(id));
    }
    const disc = await d;
    let receipt: PaidCall | undefined;
    const url = x402Url(c.gatewayUrl, disc.manifest.x402.resource);
    const res = await x402Fetch(
      url,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) },
      {
        net,
        account: agent,
        maxAmountWei: disc.version.priceWei,
        fetchImpl: gwFetch,
        l2: { client: l2, prefer: "always" },
        pay: async () => {
          throw new X402Error(`the guardian pays over the L2 only, and ${url} did not offer qorechain-l2`);
        },
        verifyRequirement: (req) => {
          const problems = requirementProblems(req, disc.version, registry.addresses.capabilityRegistry);
          if (problems.length) throw new X402Error(`refusing to pay: ${problems.join("; ")}`);
        },
        onEvent: (e) => {
          if (e.type === "paid-l2") receipt = { capability: id, txId: e.txId, amountWei: e.amountWei, sequencedAt: e.sequencedAt, status: "sequenced" };
        },
      },
    );
    const text = await res.text();
    let body: { ok?: boolean; result?: Record<string, unknown>; reason?: string; error?: string } = {};
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON
    }
    if (res.status !== 200 || !body.result) throw new Error(`${id}: ${res.status} ${body.reason ?? body.error ?? text.slice(0, 160)}`);
    if (!receipt) throw new Error(`${id}: served without an L2 payment (unexpected)`);
    return { result: body.result, receipt, priceWei: BigInt(receipt.amountWei) };
  }

  async function agentWindow(): Promise<string | undefined> {
    const vault = await vaultAddress();
    const targets = [vault, ...(delivery ? [delivery.registry] : [])].map((a) => a.toLowerCase());
    const w = await windowStatus(net, agent.cosmos);
    const allowed = new Set(w.allowedTargets.map((t) => t.toLowerCase()));
    if (w.live && !w.nativeOnly && w.remainingTxs >= 1n && w.remainingBlocks > 30n && (allowed.size === 0 || targets.every((t) => allowed.has(t)))) return undefined;
    return lock(async () => {
      const r = await openWindow(net, agent, {
        blocks: 2_000,
        maxTxs: 6,
        // A cap on value plus each transaction's maximum fee, not a deposit: ~0.12 QOR of max fee per vault call.
        maxValueUqor: qorToUqor("0.9"),
        allowedTargets: [vault, ...(delivery ? [delivery.registry] : [])],
      });
      if (r.code !== 0) throw new Error(`the chain refused the agent's window: ${r.rawLog}`);
      for (let i = 0; i < 20 && !(await windowStatus(net, agent.cosmos)).live; i++) await sleep(1500);
      log(`agent window opened: ${txUrl(net, r.transactionHash)}`);
      return r.transactionHash;
    });
  }

  const tradeResult = async (tx: { txHash: Hex; url: string; gasUsed: bigint; logs: readonly unknown[] }, kind: "rebalance" | "cash-out", a: { amountIn: bigint }): Promise<TradeResult> => {
    const costWei = await costOf(tx.txHash);
    if (kind === "rebalance") {
      const [ev] = parseEventLogs({ abi: agentVaultAbi, logs: tx.logs as never, eventName: "Rebalanced" });
      if (!ev) throw new Error(`no Rebalanced event in ${tx.url}`);
      return { txHash: tx.txHash, url: tx.url, gasUsed: tx.gasUsed, costWei, amountIn: ev.args.amountIn, amountOut: ev.args.amountOut, oraclePrice: ev.args.oraclePrice, executionPrice: ev.args.executionPrice, spentToday: ev.args.spentToday };
    }
    const [ev] = parseEventLogs({ abi: agentVaultAbi, logs: tx.logs as never, eventName: "CashedOut" });
    const amountIn = ev?.args.amountIn ?? a.amountIn;
    const amountOut = ev?.args.amountOut ?? 0n;
    return { txHash: tx.txHash, url: tx.url, gasUsed: tx.gasUsed, costWei, amountIn, amountOut, oraclePrice: ev?.args.oraclePrice ?? 0n, executionPrice: amountIn > 0n ? (amountOut * 100_000_000n) / amountIn : 0n, spentToday: 0n };
  };

  return {
    dc,
    vaultAddress,
    priceWei: 2_000_000_000_000_000n,

    async readVault(): Promise<VaultRead> {
      const v = await dc.readVault(await vaultAddress());
      return {
        address: v.address as Hex,
        owner: v.owner as Hex,
        executor: v.mandate.executor as Hex,
        expiresAt: v.mandate.expiresAt,
        maxTradeQuotePerTx: v.mandate.maxTradeQuotePerTx,
        maxTradeQuotePerDay: v.mandate.maxTradeQuotePerDay,
        remainingToday: v.remainingToday,
        spentToday: v.spentToday,
        maxSlippageBps: v.mandate.maxSlippageBps,
        cashOutBelowPrice: v.mandate.cashOutBelowPrice,
        dataBudgetWei: v.mandate.dataBudgetWei,
        mandateVersion: v.mandateVersion,
        paused: v.paused,
        pool: (v.pools[0] ?? dc.addresses.amm) as Hex,
        balances: v.balances,
      };
    },

    async setup({ sessionId, vault, neededWei }): Promise<SetupStep[]> {
      const steps: SetupStep[] = [];
      if (vault.executor.toLowerCase() !== agent.evm.toLowerCase()) throw new Error(`the mandate's executor is ${vault.executor}, not this agent (${agent.evm})`);
      // 1. The agent's L2 balance: the owner deposits into the rollup for the agent when short.
      const have = (await l2.balance(getAddress(agent.evm))).pending;
      if (have < neededWei) {
        const cap = c.maxTopUpWei ?? 600_000_000_000_000_000n;
        const want = neededWei - have;
        const amount = want > cap ? cap : want;
        const { txHash } = await lock(() => l2.deposit(owner, getAddress(agent.evm), amount));
        steps.push({
          step: "l2-deposit",
          detail: `the agent's L2 balance was ${QOR(have)}, the session needs up to ${QOR(neededWei)}: the owner deposited ${QOR(amount)} into AgentRollup for the agent (credited on L2 once the sequencer includes it in its next batch)`,
          txHash,
          url: txUrl(net, txHash),
        });
        // Payments go on against the existing balance; the deposit lands with the next batch.
        for (let i = 0; i < 5; i++) {
          if ((await l2.balance(getAddress(agent.evm))).pending >= have + amount) break;
          await sleep(3000);
        }
      } else {
        steps.push({ step: "l2-balance", detail: `the agent's L2 balance ${QOR(have)} covers the session's data (up to ${QOR(neededWei)})` });
      }
      // 2. The session's TaskEscrow task (owner and agent): DeliverableRegistry mints the report under it. No budget.
      const taskId = sessionId as Hex;
      if (c.sealReport !== false) await lock(async () => {
        await ensureWindowFor(net, owner, c.escrow, 10n ** 17n);
        const r = await openEscrowTask(net, owner, {
          escrow: c.escrow,
          agent: getAddress(agent.evm),
          gateway: c.gatewayEvm,
          providers: [c.provider],
          budgetWei: 0n,
          perCallWei: 0n,
          expiresAt: BigInt(Math.floor(Date.now() / 1000) + 2 * 86_400),
          taskId,
        });
        steps.push({ step: "task", detail: "the session's TaskEscrow task (owner, agent), with no budget: it only names who may deliver the sealed report", txHash: r.txHash, url: txUrl(net, r.txHash) });
      });
      sessionTask = taskId;
      // 3. The owner's grant for the sandboxed risk run (off chain, ML-DSA-87 signed).
      if (c.risk !== false) {
        const g = await sendGrant(
          net,
          owner,
          c.gatewayUrl,
          taskId,
          { agent: agent.cosmos, capabilities: ["data.analyze"], maxCalls: 40, expiresAt: Math.floor(Date.now() / 1000) + 3 * 3600 },
          gwFetch,
        ).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));
        if (g.ok) steps.push({ step: "risk-grant", detail: "the owner granted data.analyze (sandboxed risk runs) to the agent for this session's task" });
        else {
          riskNote = `no sandboxed risk run: the gateway refused the grant (${g.reason})`;
          steps.push({ step: "risk-grant", detail: riskNote });
        }
      }
      return steps;
    },

    async buyPrice(): Promise<PriceTick> {
      const { result, receipt, priceWei } = await buy("oracle.price", { pair: "ETH/USD" });
      const report = reportFromJson(result.report as PriceReportJson);
      const signature = result.signature as Hex;
      const k = await provider();
      const verified = verifyPriceReport(report, signature, k.pubkey, net.evmChainId, dc.addresses.oracle);
      return { report, signature, priceE8: report.price, signer: k.evmAddress as Hex, verified, costWei: priceWei, receipt };
    },

    async buySnapshot(): Promise<SnapshotTick> {
      const { result, receipt, priceWei } = await buy("pool.snapshot", { sizes: ["1"], maxEvents: 0 });
      const snapshot = result.snapshot as Record<string, unknown> & { reserve0: string; reserve1: string; spotPriceE8: string; block: string; depthAtImpact?: { impactBps: number; sellQeth: string; sellQusd: string }[] };
      const k = await provider();
      const verified = verifyPoolSnapshot(snapshot, result.signature as Hex, k.pubkey);
      const d1 = snapshot.depthAtImpact?.find((d) => d.impactBps === 100);
      return {
        block: Number(snapshot.block),
        reserve0: BigInt(snapshot.reserve0),
        reserve1: BigInt(snapshot.reserve1),
        spotE8: BigInt(snapshot.spotPriceE8),
        verified,
        costWei: priceWei,
        receipt,
        ...(d1 ? { depth1pct: { sellQeth: d1.sellQeth, sellQusd: d1.sellQusd } } : {}),
      };
    },

    simulateRebalance: async (a: ExecArgs) => dc.simulateRebalance(getAddress(agent.evm), await vaultAddress(), a),

    simulateCashOut: async (a) =>
      dc.simulate(getAddress(agent.evm), { address: await vaultAddress(), abi: agentVaultAbi as Abi, functionName: "cashOut", args: [a.pool, a.minOut, a.report, a.signature] }),

    async rebalance(a: ExecArgs): Promise<TradeResult> {
      await agentWindow();
      const tx = await lock(async () => dc.rebalance(agent, await vaultAddress(), a));
      return tradeResult(tx, "rebalance", a);
    },

    async cashOut(a): Promise<TradeResult> {
      await agentWindow();
      const v = await dc.readVault(await vaultAddress());
      const tx = await lock(async () => dc.cashOut(agent, await vaultAddress(), a));
      return tradeResult(tx, "cash-out", { amountIn: v.balances.qeth });
    },

    async mineRefusal(a: ExecArgs) {
      await agentWindow();
      const vault = await vaultAddress();
      const tx = await lock(() =>
        dc.sendExpectingRevert(agent, { address: vault, abi: agentVaultAbi as Abi, functionName: "rebalance", args: [a.pool, a.zeroForOne, a.amountIn, a.minOut, a.report, a.signature] }, 400_000n),
      );
      return { txHash: tx.txHash, url: tx.url, gasUsed: tx.gasUsed, costWei: await costOf(tx.txHash), status: tx.status };
    },

    ...(c.risk === false
      ? {}
      : {
          async risk(rows: RiskRow[]) {
            if (riskNote) return { ok: false, note: riskNote };
            if (!sessionTask) return { ok: false, note: "no session task" };
            const csv = ["seq,at,oracle,pool,deviationBps", ...rows.map((r) => `${r.seq},${r.at},${r.oracle},${r.pool},${r.deviationBps}`)].join("\n");
            const envelope = signEnvelope(agent, {
              chainId: net.chainId,
              to: "gateway",
              type: "invoke",
              taskId: sessionTask,
              body: { capability: "data.analyze", input: { file: { name: "guardian-ticks.csv", text: csv }, code: RISK_PY } },
              ttlSeconds: 300,
            });
            const res = await gwFetch(`${c.gatewayUrl}/v1/invoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(envelope), signal: AbortSignal.timeout(90_000) });
            const body = (await res.json().catch(() => ({}))) as { ok?: boolean; reason?: string; result?: { result?: unknown; sandbox?: { backend?: string; durationMs?: number } } };
            if (!body.ok) {
              const note = `no sandbox here: ${body.reason ?? `HTTP ${res.status}`}`;
              // A missing sandbox does not change between ticks: stop asking.
              if (/sandbox|isolated|docker|vercel/i.test(note)) riskNote = note;
              return { ok: false, note };
            }
            return { ok: true, backend: body.result?.sandbox?.backend, result: body.result?.result };
          },
        }),

    async batches() {
      const bs = await l2.batches(10);
      return bs.map((b) => ({ index: b.index, postedTx: b.postedTx, postedAt: b.postedAt, status: b.status, ...(b.payments !== undefined ? { payments: b.payments } : {}), ...(b.feeWei ? { feeWei: b.feeWei } : {}), url: b.url ?? txUrl(net, b.postedTx) }));
    },

    async receipts(txIds: Hex[]) {
      const want = new Set(txIds.map((t) => t.toLowerCase()));
      const rs: L2Receipt[] = await l2.receipts(getAddress(agent.evm), 500);
      const m = new Map<string, { status: PaidCall["status"]; batchIndex?: number }>();
      for (const r of rs) if (want.has(r.txId.toLowerCase())) m.set(r.txId.toLowerCase(), { status: r.status, ...(r.batchIndex !== undefined ? { batchIndex: r.batchIndex } : {}) });
      return m;
    },

    async flush() {
      if (c.flush) return c.flush();
      const f = c.sequencerFetch ?? fetch;
      const res = await f(`${c.sequencerUrl.replace(/\/+$/, "")}/l2/flush`, { method: "POST", headers: { "content-type": "application/json", ...(c.l2AdminToken ? { "x-l2-admin": c.l2AdminToken } : {}) }, body: "{}" });
      if (!res.ok) throw new Error(`flush: HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
    },

    async seal(report, name): Promise<SealResult> {
      if (c.sealReport === false) throw new Error("sealing is off for this run (--no-seal): no report minted");
      if (!delivery) throw new Error("sealed delivery is off here (SEALED_DELIVERY=off or no DeliverableRegistry)");
      if (!sessionTask) throw new Error("no session task to deliver under");
      const kem =
        (delivery.agentRegistry ? await readOwnerKemKey(net, delivery.agentRegistry, getAddress(owner.evm)).catch(() => undefined) : undefined) ??
        c.ownerKemPublicKey ??
        (c.ownerMnemonic ? deriveOwnerKemKeypair(owner, c.ownerMnemonic).publicKey : undefined);
      if (!kem) throw new Error("no seal key for the owner: publish one (pnpm deliverable publish-key) or set OWNER_MLKEM_PUBLIC_KEY");
      const bytes = new TextEncoder().encode(JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
      const s = sealDeliverable(bytes, kem, { name, mime: "application/json" });
      let dataTx: Hex | undefined;
      if (delivery.data) {
        const data = delivery.data;
        const posted = await lock(async () => {
          await ensureWindowFor(net, owner, data, 10n ** 17n);
          return postSealedData(net, owner, data, s.sealed);
        });
        dataTx = posted.txHash;
      }
      await agentWindow();
      const a = await lock(() => anchorDeliverable(net, agent, delivery.registry, { taskId: sessionTask!, contentHash: s.contentHash, sealedHash: s.sealedHash }));
      return {
        tokenId: a.tokenId.toString(),
        registry: delivery.registry as Hex,
        txHash: a.txHash,
        url: txUrl(net, a.txHash),
        taskId: sessionTask,
        contentHash: s.contentHash,
        sealedHash: s.sealedHash,
        ...(dataTx ? { dataTx, dataUrl: txUrl(net, dataTx) } : {}),
        bytes: bytes.length,
        sealedBytes: s.sealed.length,
      };
    },
  };
}
