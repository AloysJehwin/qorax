/**
 * The console's Guardian shapes, read from the chain: pools, the owner's mandates (one per
 * vault, its latest MandateSet), positions valued at the oracle price, and what the chain
 * alone can rebuild of the history (trades from vault events, ticks from oracle pushes).
 */
import { encodeAbiParameters, formatEther, getAddress, keccak256, type Address } from "viem";
import { AMM_FEE_BPS, formatE8, type DefiClient } from "@qorax/core";
import type { Decision, Hex, Mandate, OracleTick, PoolRef, Position } from "./types.ts";

export const DATA_PRICE_QOR = "0.002";

export function poolRef(dc: DefiClient): PoolRef {
  return {
    id: "qeth-qusd",
    address: getAddress(dc.addresses.amm) as Hex,
    token0: { symbol: "qETH", address: getAddress(dc.addresses.qeth) as Hex, decimals: 18 },
    token1: { symbol: "qUSD", address: getAddress(dc.addresses.qusd) as Hex, decimals: 18 },
    feeBps: Number(AMM_FEE_BPS),
    label: "QoreAMM qETH/qUSD (testnet test tokens, no value)",
  };
}

/** A mandate's id: keccak256(abi.encode(vault, mandateVersion)). */
export const mandateId = (vault: Address, version: bigint): Hex => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [vault, version]));

const dec = (wei: bigint, places = 6) => {
  const s = formatEther(wei);
  const [i, f = ""] = s.split(".");
  return f ? `${i}.${f.slice(0, places)}`.replace(/\.?0+$/, "") || "0" : i!;
};

interface Cached<T> {
  at: number;
  value: Promise<T>;
}

/** Chain reads behind GET /api/guardian/{pools,mandates,positions}, cached briefly. */
export class GuardianViews {
  private cache = new Map<string, Cached<unknown>>();

  constructor(
    readonly dc: DefiClient,
    readonly owner: Address,
    private readonly dataSpentWei: (vault: Address, sinceMs: number) => Promise<bigint> | bigint,
    private readonly ttlMs = 15_000,
  ) {}

  private cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const c = this.cache.get(key) as Cached<T> | undefined;
    if (c && Date.now() - c.at < this.ttlMs) return c.value;
    const value = fn();
    this.cache.set(key, { at: Date.now(), value });
    value.catch(() => this.cache.delete(key));
    return value;
  }

  pools(): PoolRef[] {
    return [poolRef(this.dc)];
  }

  vaults(): Promise<Address[]> {
    return this.cached("vaults", () => this.dc.vaultsOf(this.owner));
  }

  /** The latest MandateSet of a vault, with its block time. */
  private lastMandateSet(vault: Address) {
    return this.cached(`ms:${vault}`, async () => {
      const evs = await this.dc.vaultEvents(vault);
      const ms = evs.filter((e) => e.event === "MandateSet").pop();
      if (!ms) return undefined;
      const block = await this.dc.pub.getBlock({ blockNumber: ms.blockNumber });
      return { blockNumber: ms.blockNumber, txHash: ms.txHash as Hex, time: Number(block.timestamp), events: evs };
    });
  }

  /** When the vault's current mandate was set (ms epoch; 0 when unknown). Data spend counts from here. */
  async mandateSince(vault: Address): Promise<number> {
    const ms = await this.lastMandateSet(vault).catch(() => undefined);
    return (ms?.time ?? 0) * 1000;
  }

  async mandates(): Promise<Mandate[]> {
    const out: Mandate[] = [];
    for (const vault of await this.vaults()) {
      const [v, ms] = await Promise.all([this.dc.readVault(vault), this.lastMandateSet(vault)]);
      const m = v.mandate;
      const nowS = Math.floor(Date.now() / 1000);
      const status: Mandate["status"] = /^0x0{40}$/i.test(m.executor) ? "revoked" : v.paused ? "paused" : Number(m.expiresAt) <= nowS ? "expired" : "active";
      const created = ms?.time ?? nowS;
      const spent = await this.dataSpentWei(vault, created * 1000);
      const perCall = 2_000_000_000_000_000n;
      out.push({
        id: mandateId(vault, v.mandateVersion),
        owner: getAddress(v.owner) as Hex,
        vault: getAddress(vault) as Hex,
        createdBlock: Number(ms?.blockNumber ?? 0n),
        expiresAt: Number(m.expiresAt),
        status,
        txHash: ms?.txHash ?? ("0x" as Hex),
        spentToday: dec(v.spentToday, 2),
        dataSpentQor: dec(spent),
        pool: getAddress(v.pools[0] ?? this.dc.addresses.amm),
        maxPerTx: dec(m.maxTradeQuotePerTx, 2),
        maxPerDay: dec(m.maxTradeQuotePerDay, 2),
        maxSlippageBps: m.maxSlippageBps,
        cashOut: m.cashOutBelowPrice > 0n ? { kind: "price-below", price: formatE8(m.cashOutBelowPrice) } : { kind: "none" },
        dataBudgetQor: dec(m.dataBudgetWei),
        dataPerCallQor: DATA_PRICE_QOR,
        maxDataCalls: Number(m.dataBudgetWei / perCall),
        expiryHours: Math.max(0, Math.round((Number(m.expiresAt) - created) / 360) / 10),
      });
    }
    return out;
  }

  async positions(): Promise<Position[]> {
    const pool = poolRef(this.dc);
    const oracle = await this.dc.readOracle().catch(() => undefined);
    const out: Position[] = [];
    for (const vault of await this.vaults()) {
      const v = await this.dc.readVault(vault);
      const block = Number(await this.dc.pub.getBlockNumber());
      const price = oracle?.price ?? 0n;
      const value = (v.balances.qeth * price) / 100_000_000n + v.balances.qusd;
      out.push({
        mandateId: mandateId(vault, v.mandateVersion),
        pool,
        amount0: dec(v.balances.qeth),
        amount1: dec(v.balances.qusd, 2),
        valueQusd: dec(value, 2),
        updatedBlock: block,
      });
    }
    return out;
  }

  /** Trades and cash-outs the vaults recorded on chain, as executor decisions (newest first). */
  async chainDecisions(): Promise<Decision[]> {
    const out: Decision[] = [];
    for (const vault of await this.vaults()) {
      const ms = await this.lastMandateSet(vault);
      for (const e of ms?.events ?? []) {
        if (e.event !== "Rebalanced" && e.event !== "CashedOut") continue;
        const a = e.args as Record<string, bigint | boolean | string>;
        const block = await this.dc.pub.getBlock({ blockNumber: e.blockNumber });
        out.push({
          id: `${e.txHash.slice(0, 12)}-${e.logIndex}`,
          at: Number(block.timestamp) * 1000,
          agent: "executor",
          action: e.event === "Rebalanced" ? "rebalance" : "cash-out",
          summary:
            e.event === "Rebalanced"
              ? `${a.zeroForOne ? "sold" : "bought"} qETH: ${dec(a.amountIn as bigint, 4)} in, ${dec(a.amountOut as bigint, 4)} out at ${formatE8(a.executionPrice as bigint)} (oracle ${formatE8(a.oraclePrice as bigint)}), from the vault's events`
              : `cashed out ${dec(a.amountIn as bigint, 4)} qETH for ${dec(a.amountOut as bigint, 2)} qUSD (oracle ${formatE8(a.oraclePrice as bigint)}), from the vault's events`,
          withinMandate: true,
          txHash: e.txHash as Hex,
        });
      }
    }
    return out.sort((x, y) => y.at - x.at);
  }

  /** Reports pushed to QoreOracle (verified on chain by pqcVerify), as ticks, newest last. */
  async chainTicks(limit: number): Promise<OracleTick[]> {
    const ups = await this.dc.oracleUpdates({ recent: 20_000n });
    const signer = (await this.dc.readOracle().catch(() => undefined))?.provider.evmAddress;
    return ups.slice(-limit).map((u) => ({
      id: `${u.txHash.slice(0, 12)}-${u.logIndex}`,
      at: Number(u.timestamp) * 1000,
      block: Number(u.blockNumber),
      pair: "ETH/USD",
      price: Number(u.price) / 1e8,
      signer: (signer ?? u.relayer) as Hex,
      verified: true,
      round: u.round.toString(),
    }));
  }
}
