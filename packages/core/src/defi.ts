/**
 * Qorax Liquidity Guardian: typed clients for the DeFi primitives on QoreChain's EVM lane.
 *
 *   QoraxTestToken (qUSD, qETH)  TESTNET TEST TOKENS with no value, with a capped faucet
 *   QoreAMM                      constant-product qETH/qUSD pool, 0.3% fee, LP token
 *   QoreOracle                   post-quantum pull oracle: ML-DSA-87 reports checked with pqcVerify
 *   AgentVaultFactory, AgentVault  per-owner vaults that trade only inside an on-chain mandate
 *
 * Reads need only an RPC endpoint. Every write is simulated first (a refusal comes back as
 * the contract's own error without spending gas), estimated, and sent with the estimate x1.3,
 * because the chain bills at least half the gas limit. The sender needs a live EVM window
 * that admits the contract (see openWindow). A sender is either a UnifiedAccount (CLIs,
 * agents) or a viem WalletClient with an account (a browser wallet).
 */
import { pqcSign, pqcVerify } from "@qorechain/sdk";
import {
  BaseError,
  ContractFunctionRevertedError,
  bytesToHex,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  encodeFunctionData,
  getAddress,
  hexToBytes,
  http,
  parseEventLogs,
  type Abi,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { MessageSigner } from "./accounts.ts";
import { canonicalJson } from "./envelope.ts";
import { agentVaultAbi, agentVaultFactoryAbi, qoraxTestTokenAbi, qoreAmmAbi, qoreOracleAbi } from "./defi-abi.ts";
import { PRICE_SCALE, oracleReportMessage, pairId, type PriceReport } from "./defi-messages.ts";
import { evmChain, txUrl, type QoreNetwork } from "./network.ts";
import type { TxResult } from "./registry.ts";
import { classifyEvmWindowRejection } from "./window.ts";

export * from "./defi-messages.ts";
export { agentVaultAbi, agentVaultFactoryAbi, qoraxTestTokenAbi, qoreAmmAbi, qoreOracleAbi };

// ------------------------------------------------------------------ addresses

export interface DefiAddresses {
  /** Qorax Test USD: a testnet test token with no value. */
  qusd: Address;
  /** Qorax Test ETH: a testnet test token with no value. */
  qeth: Address;
  /** QoreAMM qETH/qUSD (token0 = qETH, token1 = qUSD). */
  amm: Address;
  oracle: Address;
  vaultFactory: Address;
}

export interface DefiDeployment extends DefiAddresses {
  /** First block to scan for events. */
  fromBlock: bigint;
  /** The pair the oracle and the pool quote. */
  pair: string;
  /** AgentRegistry identity whose ML-DSA-87 key signs oracle reports (the gateway). */
  oracleProviderAgentId: bigint;
}

/** Env names that override the deployed addresses. */
export const DEFI_ENV: Record<keyof DefiAddresses, string> = {
  qusd: "QUSD_ADDRESS",
  qeth: "QETH_ADDRESS",
  amm: "QORE_AMM_ADDRESS",
  oracle: "QORE_ORACLE_ADDRESS",
  vaultFactory: "AGENT_VAULT_FACTORY_ADDRESS",
};

export const DEFI_PAIR = "ETH/USD";

/** Deployments made with `pnpm defi deploy` (see contracts/deployments/<network>.defi.json). */
export const DEFI_DEPLOYMENTS: Partial<Record<QoreNetwork["name"], DefiDeployment>> = {
  testnet: {
    qusd: "0x9B2C181a2d2790292C21b248237b131AfDd7ebE1",
    qeth: "0x752645E62F049D17a95eba7A6E5c38D50dd14090",
    amm: "0xA0b6DDF5900D983BcEC923198244c4c46B5a4505",
    oracle: "0x8537015645c1e47F36038d13199093a39aD92Ea4",
    vaultFactory: "0xE38758E5711f8e50125A94e5eEE47152f95eBC77",
    fromBlock: 11_109_066n,
    pair: "ETH/USD",
    oracleProviderAgentId: 2n,
  },
};

/** The DeFi addresses for `net`: env overrides first, then the recorded deployment. */
export function defiAddresses(net: QoreNetwork, env: NodeJS.ProcessEnv = process.env): DefiAddresses {
  const base = DEFI_DEPLOYMENTS[net.name];
  const out: Partial<DefiAddresses> = {};
  const missing: string[] = [];
  for (const [k, name] of Object.entries(DEFI_ENV) as [keyof DefiAddresses, string][]) {
    const v = env[name]?.trim() || base?.[k];
    if (v && /^0x[0-9a-fA-F]{40}$/.test(v)) out[k] = getAddress(v);
    else missing.push(name);
  }
  if (missing.length) throw new Error(`DeFi addresses missing on ${net.name}: set ${missing.join(", ")} (pnpm defi deploy prints them).`);
  return out as DefiAddresses;
}

// ------------------------------------------------------------------ errors

const DEFI_ERRORS = [...qoraxTestTokenAbi, ...qoreAmmAbi, ...qoreOracleAbi, ...agentVaultAbi, ...agentVaultFactoryAbi].filter(
  (e) => e.type === "error",
) as Abi;

const fmtError = (name: string, args?: readonly unknown[]) => `${name}(${(args ?? []).map(String).join(", ")})`;

/** Decode revert data with the errors of every DeFi contract (vault calls bubble oracle errors). */
export function decodeDefiRevert(data: Hex): string {
  try {
    const d = decodeErrorResult({ abi: DEFI_ERRORS, data });
    return fmtError(d.errorName, d.args as readonly unknown[] | undefined);
  } catch {
    return `unknown error ${data.slice(0, 10)}`;
  }
}

/** The contract's custom error, e.g. "OverPerTxCap(6000..., 5000...)", from a viem error. */
export function defiRevertReason(e: unknown): string | undefined {
  const isRevert = (x: unknown): x is ContractFunctionRevertedError =>
    x instanceof ContractFunctionRevertedError || (x as Error | null)?.name === "ContractFunctionRevertedError";
  if (!(e instanceof BaseError) && typeof (e as { walk?: unknown } | null)?.walk !== "function") return undefined;
  const r = (e as BaseError).walk(isRevert);
  if (isRevert(r)) {
    if (r.data?.errorName) return fmtError(r.data.errorName, r.data.args);
    if (r.raw) return decodeDefiRevert(r.raw);
    return r.reason ?? r.shortMessage;
  }
  const raw = (e as BaseError).walk((x) => {
    const d = (x as { data?: unknown }).data;
    return typeof d === "string" && /^0x[0-9a-fA-F]{8}/.test(d);
  }) as { data?: Hex } | null;
  return raw?.data ? decodeDefiRevert(raw.data) : undefined;
}

/** A write the contract (or the EVM window) refused. `reason` is the custom error. */
export class DefiRefusal extends Error {
  constructor(
    readonly reason: string,
    readonly cause?: unknown,
  ) {
    super(`refused: ${reason}`);
  }
}

// ------------------------------------------------------------------ signed price reports

/** ML-DSA-87 signature (hex, 4,627 bytes) over QoreOracle.reportMessage. */
export function signPriceReport(signer: Pick<MessageSigner, "pqc">, chainId: number | bigint, oracle: Address, report: PriceReport): Hex {
  return bytesToHex(pqcSign(signer.pqc.secretKey, hexToBytes(oracleReportMessage(chainId, oracle, report))));
}

/** Check a report's ML-DSA-87 signature off chain, against a public key the caller trusts (read it from the chain). */
export function verifyPriceReport(report: PriceReport, signature: Hex, publicKey: Hex | Uint8Array, chainId: number | bigint, oracle: Address): boolean {
  try {
    const key = typeof publicKey === "string" ? hexToBytes(publicKey) : publicKey;
    return pqcVerify(key, hexToBytes(oracleReportMessage(chainId, oracle, report)), hexToBytes(signature));
  } catch {
    return false;
  }
}

/** A report as JSON (bigints as decimal strings). */
export interface PriceReportJson {
  pair: Hex;
  price: string;
  timestamp: string;
  round: string;
  sourcesHash: Hex;
}

export const reportToJson = (r: PriceReport): PriceReportJson => ({
  pair: r.pair,
  price: r.price.toString(),
  timestamp: r.timestamp.toString(),
  round: r.round.toString(),
  sourcesHash: r.sourcesHash,
});

export function reportFromJson(j: PriceReportJson): PriceReport {
  if (!/^0x[0-9a-fA-F]{64}$/.test(j.pair) || !/^0x[0-9a-fA-F]{64}$/.test(j.sourcesHash)) throw new Error("malformed price report");
  return { pair: j.pair, price: BigInt(j.price), timestamp: BigInt(j.timestamp), round: BigInt(j.round), sourcesHash: j.sourcesHash };
}

// ------------------------------------------------------------------ signed pool snapshots

/** Domain of the gateway's signature over a pool.snapshot result (checked off chain). */
export const POOL_SNAPSHOT_DOMAIN = "qorax:pool-snapshot:v1";

/** The bytes the gateway signs for a snapshot: the domain, a newline and its canonical JSON (no bigints). */
export const poolSnapshotSignBytes = (snapshot: unknown): Uint8Array =>
  new TextEncoder().encode(`${POOL_SNAPSHOT_DOMAIN}\n${canonicalJson(snapshot)}`);

export function signPoolSnapshot(signer: Pick<MessageSigner, "pqc">, snapshot: unknown): Hex {
  return bytesToHex(pqcSign(signer.pqc.secretKey, poolSnapshotSignBytes(snapshot)));
}

export function verifyPoolSnapshot(snapshot: unknown, signature: Hex, publicKey: Hex | Uint8Array): boolean {
  try {
    const key = typeof publicKey === "string" ? hexToBytes(publicKey) : publicKey;
    return pqcVerify(key, poolSnapshotSignBytes(snapshot), hexToBytes(signature));
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ records

export interface DepthPoint {
  zeroForOne: boolean;
  amountIn: bigint;
  amountOut: bigint;
  /** token1 per token0 at 1e8. */
  executionPrice: bigint;
  priceImpactBps: number;
  spotAfter: bigint;
}

export interface PoolState {
  address: Address;
  block: bigint;
  token0: Address;
  token1: Address;
  reserve0: bigint;
  reserve1: bigint;
  /** token1 per token0 at 1e8. */
  spotPrice: bigint;
  lpSupply: bigint;
  lastUpdated: number;
  swapCount: bigint;
  /** What selling each size returns now, both ways. */
  depth: DepthPoint[];
  /** The input it takes to move the price by each impact, both ways. */
  depthAtImpact: { impactBps: number; sellToken0: bigint; sellToken1: bigint }[];
}

export interface OracleState {
  address: Address;
  pair: string;
  pairId: Hex;
  /** 0 when nothing was pushed yet. */
  price: bigint;
  timestamp: number;
  round: bigint;
  sourcesHash: Hex;
  maxAge: number;
  /** The stored price is younger than maxAge at the latest block. */
  fresh: boolean;
  provider: { agentId: bigint; evmAddress: Address; active: boolean; qorAddress: string };
}

export interface MandateInput {
  executor: Address;
  /** Unix seconds. */
  expiresAt: bigint;
  /** Pair symbol (e.g. "ETH/USD") or its id. */
  pair: string | Hex;
  maxTradeQuotePerTx: bigint;
  maxTradeQuotePerDay: bigint;
  maxSlippageBps: number;
  /** 1e8; 0n turns the cash-out rule off. */
  cashOutBelowPrice: bigint;
  dataBudgetWei: bigint;
}

export interface VaultState {
  address: Address;
  owner: Address;
  mandate: Omit<MandateInput, "pair"> & { pair: Hex };
  mandateVersion: bigint;
  pools: Address[];
  paused: boolean;
  spentToday: bigint;
  remainingToday: bigint;
  tradeCount: bigint;
  /** Balances of the pool tokens the vault holds. */
  balances: { qeth: bigint; qusd: bigint };
}

export interface RebalanceArgs {
  pool: Address;
  /** true: sell qETH (token0) for qUSD; false: sell qUSD for qETH. */
  zeroForOne: boolean;
  amountIn: bigint;
  minOut: bigint;
  report: PriceReport;
  signature: Hex;
}

export type DefiSender = { privateKey: string } | WalletClient;

type Call = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] };

const DEFAULT_SIZES = [10n ** 17n, 10n ** 18n, 5n * 10n ** 18n];
const DEFAULT_IMPACTS = [50, 100, 200];
/** eth_getLogs on the public node: at most this many blocks per call. */
export const DEFI_LOG_CHUNK = 10_000n;

/** Every DeFi error, appended to each call's ABI so bubbled errors (oracle via vault) decode. */
const withErrors = (abi: Abi): Abi => [...abi, ...DEFI_ERRORS.filter((e) => !abi.some((a) => a.type === "error" && "name" in a && "name" in e && a.name === e.name))];

// ------------------------------------------------------------------ client

export class DefiClient {
  readonly pub: PublicClient;
  readonly chainId: number;

  constructor(
    readonly net: QoreNetwork,
    readonly addresses: DefiAddresses,
    pub?: PublicClient,
    readonly fromBlock: bigint = DEFI_DEPLOYMENTS[net.name]?.fromBlock ?? 0n,
  ) {
    this.pub = pub ?? createPublicClient({ chain: evmChain(net), transport: http(net.evmRpc) });
    this.chainId = net.evmChainId;
  }

  // ---------------------------------------------------------------- writes

  private wallet(sender: DefiSender): WalletClient {
    if ("privateKey" in sender && typeof sender.privateKey === "string") {
      return createWalletClient({ account: privateKeyToAccount(sender.privateKey as Hex), chain: evmChain(this.net), transport: http(this.net.evmRpc) });
    }
    return sender as WalletClient;
  }

  private call(c: Call): Call {
    return { ...c, abi: withErrors(c.abi) };
  }

  /** Simulate a call from `from`: the contract's refusal, or null when it would succeed. */
  async simulate(from: Address, c: Call): Promise<string | null> {
    try {
      await this.pub.simulateContract({ ...this.call(c), account: from } as Parameters<PublicClient["simulateContract"]>[0]);
      return null;
    } catch (e) {
      return defiRevertReason(e) ?? (e instanceof Error ? e.message : String(e));
    }
  }

  /** Simulate, estimate, send with estimate x1.3 and wait. Throws DefiRefusal on a refusal. */
  async send(sender: DefiSender, c: Call): Promise<TxResult> {
    const wallet = this.wallet(sender);
    const account = wallet.account;
    if (!account) throw new Error("the wallet client has no account");
    const req = { ...this.call(c), account } as Parameters<PublicClient["simulateContract"]>[0];
    try {
      await this.pub.simulateContract(req);
    } catch (e) {
      throw new DefiRefusal(defiRevertReason(e) ?? (e instanceof Error ? e.message : String(e)), e);
    }
    const gas = ((await this.pub.estimateContractGas(req as Parameters<PublicClient["estimateContractGas"]>[0])) * 13n) / 10n;
    let txHash: Hex;
    try {
      txHash = await wallet.writeContract({ ...(req as object), chain: evmChain(this.net), gas } as Parameters<WalletClient["writeContract"]>[0]);
    } catch (e) {
      const w = classifyEvmWindowRejection(e);
      throw new DefiRefusal(w ? `EVM window: ${w}` : e instanceof Error ? e.message : String(e), e);
    }
    const r = await this.pub.waitForTransactionReceipt({ hash: txHash });
    const url = txUrl(this.net, txHash);
    if (r.status !== "success") throw new Error(`reverted on chain: ${url}`);
    return { txHash, url, gasUsed: r.gasUsed, blockNumber: r.blockNumber, logs: r.logs };
  }

  /**
   * Send without simulating, with a fixed gas limit, to record a refusal on chain (the
   * transaction is mined and reverts). Costs at least half of `gas`.
   */
  async sendExpectingRevert(sender: DefiSender, c: Call, gas: bigint): Promise<TxResult & { status: "success" | "reverted" }> {
    const wallet = this.wallet(sender);
    const txHash = await wallet.writeContract({ ...this.call(c), account: wallet.account!, chain: evmChain(this.net), gas } as Parameters<WalletClient["writeContract"]>[0]);
    const r = await this.pub.waitForTransactionReceipt({ hash: txHash });
    return { txHash, url: txUrl(this.net, txHash), gasUsed: r.gasUsed, blockNumber: r.blockNumber, logs: r.logs, status: r.status };
  }

  // ---------------------------------------------------------------- test tokens

  tokenBalance(token: Address, who: Address): Promise<bigint> {
    return this.pub.readContract({ address: token, abi: qoraxTestTokenAbi, functionName: "balanceOf", args: [who] });
  }

  allowance(token: Address, owner: Address, spender: Address): Promise<bigint> {
    return this.pub.readContract({ address: token, abi: qoraxTestTokenAbi, functionName: "allowance", args: [owner, spender] });
  }

  approve(sender: DefiSender, token: Address, spender: Address, amount: bigint): Promise<TxResult> {
    return this.send(sender, { address: token, abi: qoraxTestTokenAbi, functionName: "approve", args: [spender, amount] });
  }

  /** Approve only when the current allowance is short. Returns null when no transaction was needed. */
  async ensureAllowance(sender: DefiSender, owner: Address, token: Address, spender: Address, amount: bigint): Promise<TxResult | null> {
    if ((await this.allowance(token, owner, spender)) >= amount) return null;
    return this.approve(sender, token, spender, amount);
  }

  /** Take test tokens from the faucet (capped per address per UTC day). */
  faucet(sender: DefiSender, token: Address): Promise<TxResult> {
    return this.send(sender, { address: token, abi: qoraxTestTokenAbi, functionName: "faucet", args: [] });
  }

  /** The deployer mints test tokens. */
  mint(sender: DefiSender, token: Address, to: Address, amount: bigint): Promise<TxResult> {
    return this.send(sender, { address: token, abi: qoraxTestTokenAbi, functionName: "mint", args: [to, amount] });
  }

  // ---------------------------------------------------------------- pool

  /** Reserves, spot price, LP supply and depth of the pool, read at one block. */
  async readPool(o: { pool?: Address; sizes?: bigint[]; impactsBps?: number[]; blockNumber?: bigint } = {}): Promise<PoolState> {
    const address = o.pool ?? this.addresses.amm;
    const blockNumber = o.blockNumber ?? (await this.pub.getBlockNumber());
    const read = <T>(functionName: string, args: readonly unknown[] = []) =>
      this.pub.readContract({ address, abi: qoreAmmAbi, functionName, args, blockNumber } as never) as Promise<T>;
    const [token0, token1, [reserve0, reserve1, lastUpdated], spotPrice, lpSupply, swapCount] = await Promise.all([
      read<Address>("token0"),
      read<Address>("token1"),
      read<readonly [bigint, bigint, bigint]>("getReserves"),
      read<bigint>("spotPrice"),
      read<bigint>("totalSupply"),
      read<bigint>("swapCount"),
    ]);
    const depth: DepthPoint[] = [];
    const depthAtImpact: PoolState["depthAtImpact"] = [];
    if (reserve0 > 0n && reserve1 > 0n) {
      const sizes = o.sizes ?? DEFAULT_SIZES;
      for (const zeroForOne of [true, false]) {
        for (const base of sizes) {
          // Sizes are in token0 units; selling token1, the same size is valued at the spot price.
          const amountIn = zeroForOne ? base : (base * spotPrice) / PRICE_SCALE;
          if (amountIn === 0n) continue;
          const [amountOut, executionPrice, impact, spotAfter] = await read<readonly [bigint, bigint, bigint, bigint]>("quote", [zeroForOne, amountIn]);
          depth.push({ zeroForOne, amountIn, amountOut, executionPrice, priceImpactBps: Number(impact), spotAfter });
        }
      }
      for (const impactBps of o.impactsBps ?? DEFAULT_IMPACTS) {
        const [sellToken0, sellToken1] = await Promise.all([read<bigint>("depth", [true, BigInt(impactBps)]), read<bigint>("depth", [false, BigInt(impactBps)])]);
        depthAtImpact.push({ impactBps, sellToken0, sellToken1 });
      }
    }
    return { address, block: blockNumber, token0, token1, reserve0, reserve1, spotPrice, lpSupply, lastUpdated: Number(lastUpdated), swapCount, depth, depthAtImpact };
  }

  quoteSwap(zeroForOne: boolean, amountIn: bigint, pool: Address = this.addresses.amm): Promise<bigint> {
    return this.pub.readContract({ address: pool, abi: qoreAmmAbi, functionName: "getAmountOut", args: [zeroForOne, amountIn] });
  }

  addLiquidity(sender: DefiSender, a: { amount0: bigint; amount1: bigint; min0?: bigint; min1?: bigint; to: Address; pool?: Address }): Promise<TxResult> {
    return this.send(sender, {
      address: a.pool ?? this.addresses.amm,
      abi: qoreAmmAbi,
      functionName: "addLiquidity",
      args: [a.amount0, a.amount1, a.min0 ?? 0n, a.min1 ?? 0n, a.to],
    });
  }

  removeLiquidity(sender: DefiSender, a: { liquidity: bigint; min0?: bigint; min1?: bigint; to: Address; pool?: Address }): Promise<TxResult> {
    return this.send(sender, {
      address: a.pool ?? this.addresses.amm,
      abi: qoreAmmAbi,
      functionName: "removeLiquidity",
      args: [a.liquidity, a.min0 ?? 0n, a.min1 ?? 0n, a.to],
    });
  }

  swap(sender: DefiSender, a: { zeroForOne: boolean; amountIn: bigint; minOut: bigint; to: Address; pool?: Address }): Promise<TxResult> {
    return this.send(sender, { address: a.pool ?? this.addresses.amm, abi: qoreAmmAbi, functionName: "swap", args: [a.zeroForOne, a.amountIn, a.minOut, a.to] });
  }

  // ---------------------------------------------------------------- oracle

  async readOracle(pair: string = DEFI_PAIR, blockNumber?: bigint): Promise<OracleState> {
    const address = this.addresses.oracle;
    const id = pairId(pair);
    const bn = blockNumber ?? (await this.pub.getBlockNumber());
    const read = <T>(functionName: string, args: readonly unknown[] = []) =>
      this.pub.readContract({ address, abi: qoreOracleAbi, functionName, args, blockNumber: bn } as never) as Promise<T>;
    const [latest, maxAge, agentId, provider, block] = await Promise.all([
      read<readonly [bigint, bigint, bigint, Hex, Hex]>("latest", [id]),
      read<bigint>("maxAge"),
      read<bigint>("providerAgentId"),
      read<readonly [Address, boolean, string]>("provider"),
      this.pub.getBlock({ blockNumber: bn }),
    ]);
    const [price, timestamp, round, sourcesHash] = latest;
    return {
      address,
      pair,
      pairId: id,
      price,
      timestamp: Number(timestamp),
      round,
      sourcesHash,
      maxAge: Number(maxAge),
      fresh: round > 0n && Number(block.timestamp) <= Number(timestamp) + Number(maxAge),
      provider: { agentId, evmAddress: provider[0], active: provider[1], qorAddress: provider[2] },
    };
  }

  /** QoreOracle.reportMessage, read from the contract (to check the off-chain bytes). */
  reportMessageOnChain(report: PriceReport): Promise<Hex> {
    return this.pub.readContract({ address: this.addresses.oracle, abi: qoreOracleAbi, functionName: "reportMessage", args: [report] });
  }

  /** QoreOracle.verifyReport as an eth_call: the price, or the contract's refusal. */
  async verifyReportOnChain(report: PriceReport, signature: Hex): Promise<{ ok: true; price: bigint } | { ok: false; reason: string }> {
    try {
      const price = await this.pub.readContract({ address: this.addresses.oracle, abi: withErrors(qoreOracleAbi as Abi), functionName: "verifyReport", args: [report, signature] } as never);
      return { ok: true, price: price as bigint };
    } catch (e) {
      return { ok: false, reason: defiRevertReason(e) ?? (e instanceof Error ? e.message : String(e)) };
    }
  }

  /** Store a provider-signed report as the oracle's latest (anyone can relay one). */
  pushReport(sender: DefiSender, report: PriceReport, signature: Hex): Promise<TxResult> {
    return this.send(sender, { address: this.addresses.oracle, abi: qoreOracleAbi, functionName: "push", args: [report, signature] });
  }

  /** The provider's ML-DSA-87 public key as the oracle reads it (pqcKeyStatus of its EVM address). */
  async oracleProviderKey(): Promise<{ evmAddress: Address; pubkey: Hex; registered: boolean; proven: boolean }> {
    const [evmAddress] = await this.pub.readContract({ address: this.addresses.oracle, abi: qoreOracleAbi, functionName: "provider", args: [] });
    const [registered, , pubkey, proven] = await this.pub.readContract({
      address: "0x0000000000000000000000000000000000000a02",
      abi: [
        {
          type: "function",
          name: "pqcKeyStatus",
          stateMutability: "view",
          inputs: [{ name: "account", type: "address" }],
          outputs: [
            { name: "registered", type: "bool" },
            { name: "algorithmId", type: "uint8" },
            { name: "pubkey", type: "bytes" },
            { name: "possessionProven", type: "bool" },
          ],
        },
      ] as const,
      functionName: "pqcKeyStatus",
      args: [evmAddress],
    });
    return { evmAddress, pubkey, registered, proven };
  }

  // ---------------------------------------------------------------- vaults

  /** The owner creates a vault (deployed by the factory, owned by the sender). */
  async createVault(owner: DefiSender): Promise<{ vault: Address; tx: TxResult }> {
    const tx = await this.send(owner, { address: this.addresses.vaultFactory, abi: agentVaultFactoryAbi, functionName: "createVault", args: [] });
    const [ev] = parseEventLogs({ abi: agentVaultFactoryAbi, logs: tx.logs, eventName: "VaultCreated" });
    if (!ev) throw new Error(`no VaultCreated event in ${tx.url}`);
    return { vault: getAddress(ev.args.vault), tx };
  }

  async vaultsOf(owner: Address): Promise<Address[]> {
    return [...(await this.pub.readContract({ address: this.addresses.vaultFactory, abi: agentVaultFactoryAbi, functionName: "vaultsOf", args: [owner] }))];
  }

  async readVault(vault: Address): Promise<VaultState> {
    const read = <T>(functionName: string, args: readonly unknown[] = []) =>
      this.pub.readContract({ address: vault, abi: agentVaultAbi, functionName, args } as never) as Promise<T>;
    const [owner, m, mandateVersion, pools, paused, spentToday, currentDay, remainingToday, tradeCount, qeth, qusd, block] = await Promise.all([
      read<Address>("owner"),
      read<{
        executor: Address;
        expiresAt: bigint;
        pair: Hex;
        maxTradeQuotePerTx: bigint;
        maxTradeQuotePerDay: bigint;
        maxSlippageBps: number;
        cashOutBelowPrice: bigint;
        dataBudgetWei: bigint;
      }>("mandate"),
      read<bigint>("mandateVersion"),
      read<readonly Address[]>("pools"),
      read<boolean>("paused"),
      read<bigint>("spentToday"),
      read<bigint>("currentDay"),
      read<bigint>("remainingToday"),
      read<bigint>("tradeCount"),
      this.tokenBalance(this.addresses.qeth, vault),
      this.tokenBalance(this.addresses.qusd, vault),
      this.pub.getBlock(),
    ]);
    const today = block.timestamp / 86_400n;
    return {
      address: vault,
      owner,
      mandate: { ...m, maxSlippageBps: Number(m.maxSlippageBps) },
      mandateVersion,
      pools: [...pools],
      paused,
      spentToday: currentDay === today ? spentToday : 0n,
      remainingToday,
      tradeCount,
      balances: { qeth, qusd },
    };
  }

  /** Approve (when short) and deposit `amount` of `token` from the owner into the vault. */
  async deposit(owner: DefiSender, ownerAddress: Address, vault: Address, token: Address, amount: bigint): Promise<{ approve: TxResult | null; deposit: TxResult }> {
    const approve = await this.ensureAllowance(owner, ownerAddress, token, vault, amount);
    const deposit = await this.send(owner, { address: vault, abi: agentVaultAbi, functionName: "deposit", args: [token, amount] });
    return { approve, deposit };
  }

  setMandate(owner: DefiSender, vault: Address, m: MandateInput, pools: Address[] = [this.addresses.amm]): Promise<TxResult> {
    return this.send(owner, { address: vault, abi: agentVaultAbi, functionName: "setMandate", args: [mandateTuple(m), pools] });
  }

  /** The executor trades inside the mandate. */
  rebalance(executor: DefiSender, vault: Address, a: RebalanceArgs): Promise<TxResult> {
    return this.send(executor, { address: vault, abi: agentVaultAbi, functionName: "rebalance", args: rebalanceArgs(a) });
  }

  /** What the vault would answer `from` for this rebalance: null if it would execute, else the refusal. */
  simulateRebalance(from: Address, vault: Address, a: RebalanceArgs): Promise<string | null> {
    return this.simulate(from, { address: vault, abi: agentVaultAbi, functionName: "rebalance", args: rebalanceArgs(a) });
  }

  cashOut(executor: DefiSender, vault: Address, a: { pool: Address; minOut: bigint; report: PriceReport; signature: Hex }): Promise<TxResult> {
    return this.send(executor, { address: vault, abi: agentVaultAbi, functionName: "cashOut", args: [a.pool, a.minOut, a.report, a.signature] });
  }

  withdraw(owner: DefiSender, vault: Address, token: Address, amount: bigint, to: Address): Promise<TxResult> {
    return this.send(owner, { address: vault, abi: agentVaultAbi, functionName: "withdraw", args: [token, amount, to] });
  }

  revokeExecutor(owner: DefiSender, vault: Address): Promise<TxResult> {
    return this.send(owner, { address: vault, abi: agentVaultAbi, functionName: "revokeExecutor", args: [] });
  }

  setPaused(owner: DefiSender, vault: Address, paused: boolean): Promise<TxResult> {
    return this.send(owner, { address: vault, abi: agentVaultAbi, functionName: "setPaused", args: [paused] });
  }

  // ---------------------------------------------------------------- events (for the UI)

  /** The block range [from, to], defaulting to the last `recent` blocks (never before the deployment). */
  private async range(o: { fromBlock?: bigint; toBlock?: bigint; recent?: bigint }): Promise<[bigint, bigint]> {
    const to = o.toBlock ?? (await this.pub.getBlockNumber());
    let from = o.fromBlock ?? (o.recent !== undefined ? to - o.recent : this.fromBlock);
    if (from < this.fromBlock) from = this.fromBlock;
    if (from < 0n) from = 0n;
    return [from, to];
  }

  /** eth_getLogs for one contract in windows of at most 10,000 blocks, decoded. */
  private async logs<A extends Abi>(address: Address, abi: A, o: { fromBlock?: bigint; toBlock?: bigint; recent?: bigint }) {
    const [from, to] = await this.range(o);
    const out: Log[] = [];
    for (let start = from; start <= to; start += DEFI_LOG_CHUNK) {
      const end = start + DEFI_LOG_CHUNK - 1n < to ? start + DEFI_LOG_CHUNK - 1n : to;
      out.push(...(await this.pub.getLogs({ address, fromBlock: start, toBlock: end })));
    }
    return parseEventLogs({ abi, logs: out });
  }

  /** Swaps, Syncs, Mints and Burns of the pool. Default: the last 5,000 blocks. */
  async poolEvents(o: { pool?: Address; fromBlock?: bigint; toBlock?: bigint; recent?: bigint } = {}) {
    const events = await this.logs(o.pool ?? this.addresses.amm, qoreAmmAbi, { recent: 5_000n, ...o });
    return {
      swaps: events.filter((e) => e.eventName === "Swap").map((e) => ({ ...(e.args as object), blockNumber: e.blockNumber, txHash: e.transactionHash, logIndex: e.logIndex })) as Array<
        { sender: Address; to: Address; zeroForOne: boolean; amountIn: bigint; amountOut: bigint; reserve0: bigint; reserve1: bigint; spotPrice: bigint } & EventMeta
      >,
      syncs: events.filter((e) => e.eventName === "Sync").map((e) => ({ ...(e.args as object), blockNumber: e.blockNumber, txHash: e.transactionHash, logIndex: e.logIndex })) as Array<
        { reserve0: bigint; reserve1: bigint; spotPrice: bigint } & EventMeta
      >,
      mints: events.filter((e) => e.eventName === "Mint").map((e) => ({ ...(e.args as object), blockNumber: e.blockNumber, txHash: e.transactionHash, logIndex: e.logIndex })) as Array<
        { sender: Address; to: Address; amount0: bigint; amount1: bigint; liquidity: bigint } & EventMeta
      >,
      burns: events.filter((e) => e.eventName === "Burn").map((e) => ({ ...(e.args as object), blockNumber: e.blockNumber, txHash: e.transactionHash, logIndex: e.logIndex })) as Array<
        { sender: Address; to: Address; amount0: bigint; amount1: bigint; liquidity: bigint } & EventMeta
      >,
    };
  }

  /** PriceUpdated events of the oracle. Default: the last 5,000 blocks. */
  async oracleUpdates(o: { fromBlock?: bigint; toBlock?: bigint; recent?: bigint } = {}) {
    const events = await this.logs(this.addresses.oracle, qoreOracleAbi, { recent: 5_000n, ...o });
    return events
      .filter((e) => e.eventName === "PriceUpdated")
      .map((e) => ({ ...(e.args as object), blockNumber: e.blockNumber, txHash: e.transactionHash, logIndex: e.logIndex })) as Array<
      { pair: Hex; price: bigint; timestamp: bigint; round: bigint; sourcesHash: Hex; relayer: Address } & EventMeta
    >;
  }

  /** Everything a vault did: mandates, trades, cash-outs, deposits, withdrawals, revocations, pauses. Default: since deployment. */
  async vaultEvents(vault: Address, o: { fromBlock?: bigint; toBlock?: bigint; recent?: bigint } = {}) {
    const events = await this.logs(vault, agentVaultAbi, o);
    return events.map((e) => ({ event: e.eventName, args: e.args as Record<string, unknown>, blockNumber: e.blockNumber, txHash: e.transactionHash, logIndex: e.logIndex }));
  }
}

interface EventMeta {
  blockNumber: bigint;
  txHash: Hex;
  logIndex: number;
}

/** AgentVault.Mandate as the contract takes it. */
export function mandateTuple(m: MandateInput) {
  return {
    executor: m.executor,
    expiresAt: m.expiresAt,
    pair: /^0x[0-9a-fA-F]{64}$/.test(m.pair) ? (m.pair as Hex) : pairId(m.pair),
    maxTradeQuotePerTx: m.maxTradeQuotePerTx,
    maxTradeQuotePerDay: m.maxTradeQuotePerDay,
    maxSlippageBps: m.maxSlippageBps,
    cashOutBelowPrice: m.cashOutBelowPrice,
    dataBudgetWei: m.dataBudgetWei,
  };
}

const rebalanceArgs = (a: RebalanceArgs) => [a.pool, a.zeroForOne, a.amountIn, a.minOut, a.report, a.signature] as const;

/**
 * Calldata for each write, for a wallet that sends transactions itself (a browser wallet:
 * eth_sendTransaction with `to` = the contract and `data` = this). The `to` is noted on each.
 */
export const defiCalldata = {
  /** to: the token. */
  approve: (spender: Address, amount: bigint): Hex => encodeFunctionData({ abi: qoraxTestTokenAbi, functionName: "approve", args: [spender, amount] }),
  /** to: the token. */
  faucet: (): Hex => encodeFunctionData({ abi: qoraxTestTokenAbi, functionName: "faucet", args: [] }),
  /** to: the vault factory. */
  createVault: (): Hex => encodeFunctionData({ abi: agentVaultFactoryAbi, functionName: "createVault", args: [] }),
  /** to: the vault. */
  deposit: (token: Address, amount: bigint): Hex => encodeFunctionData({ abi: agentVaultAbi, functionName: "deposit", args: [token, amount] }),
  /** to: the vault. */
  withdraw: (token: Address, amount: bigint, to: Address): Hex => encodeFunctionData({ abi: agentVaultAbi, functionName: "withdraw", args: [token, amount, to] }),
  /** to: the vault. */
  setMandate: (m: MandateInput, pools: Address[]): Hex => encodeFunctionData({ abi: agentVaultAbi, functionName: "setMandate", args: [mandateTuple(m), pools] }),
  /** to: the vault. */
  revokeExecutor: (): Hex => encodeFunctionData({ abi: agentVaultAbi, functionName: "revokeExecutor", args: [] }),
  /** to: the vault. */
  setPaused: (paused: boolean): Hex => encodeFunctionData({ abi: agentVaultAbi, functionName: "setPaused", args: [paused] }),
  /** to: the vault (sent by the executor). */
  rebalance: (a: RebalanceArgs): Hex => encodeFunctionData({ abi: agentVaultAbi, functionName: "rebalance", args: rebalanceArgs(a) }),
  /** to: the vault (sent by the executor). */
  cashOut: (a: { pool: Address; minOut: bigint; report: PriceReport; signature: Hex }): Hex =>
    encodeFunctionData({ abi: agentVaultAbi, functionName: "cashOut", args: [a.pool, a.minOut, a.report, a.signature] }),
  /** to: the oracle (anyone can relay a provider-signed report). */
  pushReport: (report: PriceReport, signature: Hex): Hex => encodeFunctionData({ abi: qoreOracleAbi, functionName: "push", args: [report, signature] }),
};

/** Plain-language meaning of each refusal, for logs and the UI. Keyed by error name. */
export const DEFI_REFUSALS: Record<string, string> = {
  NotOwner: "only the vault's owner can do this",
  NotExecutor: "this account is not the mandate's executor",
  MandateExpired: "the mandate has expired",
  VaultPaused: "the owner paused the vault",
  PoolNotAllowed: "the mandate does not allow this pool",
  WrongPair: "the price report is for another pair than the mandate's",
  ZeroAmount: "the amount is zero",
  OverPerTxCap: "the trade is larger than the mandate's per-transaction cap",
  OverDailyCap: "the trade would exceed the mandate's daily cap",
  SlippageTooHigh: "the pool pays less than the oracle price allows (slippage bound)",
  NoCashOutRule: "the mandate has no cash-out rule",
  CashOutNotTriggered: "the oracle price is not below the cash-out threshold",
  BadMandate: "the mandate is invalid",
  BadPqcSignature: "the price report is not signed by the oracle provider's ML-DSA-87 key",
  SignerKeyNotRegistered: "the oracle provider has no ML-DSA-87 key on chain",
  SignerKeyNotProven: "the oracle provider's ML-DSA-87 key is not proven",
  StaleReport: "the price report is too old",
  ReportFromFuture: "the price report is dated in the future",
  OldRound: "the price report is older than the oracle's latest round (replay)",
  OlderThanLatest: "the price report is older than the oracle's latest price",
  RoundConflict: "another report was already stored for this round",
  ProviderInactive: "the oracle provider's identity is revoked",
  ProviderKeyRotated: "the oracle provider rotated its key without refreshing its identity",
  ZeroPrice: "the price report has a zero price",
  ZeroRound: "the price report has round zero",
  InsufficientOutput: "the pool would pay less than the minimum asked",
  NoLiquidity: "the pool has no liquidity",
  FaucetDailyCapReached: "this address took its faucet allowance for today",
  NotMinter: "only the deployer mints test tokens",
};

/** "OverPerTxCap(…)" -> "the trade is larger than the mandate's per-transaction cap". */
export const describeRefusal = (reason: string): string => DEFI_REFUSALS[reason.split("(")[0]!.replace(/^EVM window: .*/, "")] ?? reason;

/** A client for `net` with the deployed (or env-overridden) addresses. */
export function defiClient(net: QoreNetwork, addresses: DefiAddresses = defiAddresses(net), pub?: PublicClient): DefiClient {
  return new DefiClient(net, addresses, pub);
}
