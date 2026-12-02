/**
 * The contracts the user's wallet talks to, and unsigned transactions for them.
 *
 * The backend PREPARES a transaction (target, calldata, value) and the user's own wallet
 * (QoreX, or any EIP-1193 wallet) signs and sends it. Nothing here holds or uses a key.
 * QoreX decodes the call data on its approval screen and opens the per-transaction EVM
 * window QoreChain requires (docs.qorechain.io/qorex/dapp-integration).
 *
 * Addresses come from, in order: QORAX_WALLET_CONTRACTS (JSON), then the L2 and DeFi
 * deployment tables @qorax/core exports once the rollup (l2.ts) and DeFi (defi.ts) modules
 * are merged, then the escrow the backend already uses.
 */
import { encodeFunctionData, getAddress, isAddress, keccak256, parseAbi, toHex, type Address, type Hex } from "viem";
import type { QoreNetwork } from "./network.ts";
import { taskEscrowAbi } from "./receipt.ts";

export const walletErc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function faucet() returns (uint256)",
  "function faucetRemaining(address account) view returns (uint256)",
]);

/** The L1 side of the Qorax rollup (AgentRollup): deposits credit an L2 account; withdrawals are claimed with a proof. */
export const walletRollupAbi = parseAbi([
  "function deposit(address account) payable",
  "function claim(uint256 batchIndex, uint256 withdrawalIndex, address account, address recipient, uint256 amount, uint256 nonce, bytes32[] proof)",
  "event Deposited(uint256 indexed index, address indexed from, address indexed account, uint256 amount)",
  "event Claimed(uint256 indexed batchIndex, uint256 indexed withdrawalIndex, address indexed recipient, uint256 amount)",
]);

export const walletVaultFactoryAbi = parseAbi([
  "function createVault() returns (address vault)",
  "function vaultsOf(address owner) view returns (address[])",
]);

export const WALLET_MANDATE_TUPLE =
  "(address executor, uint64 expiresAt, bytes32 pair, uint256 maxTradeQuotePerTx, uint256 maxTradeQuotePerDay, uint16 maxSlippageBps, uint256 cashOutBelowPrice, uint256 dataBudgetWei)";

export const walletVaultAbi = parseAbi([
  "function owner() view returns (address)",
  "function paused() view returns (bool)",
  "function remainingToday() view returns (uint256)",
  `function mandate() view returns ${WALLET_MANDATE_TUPLE}`,
  "function pools() view returns (address[])",
  "function deposit(address token, uint256 amount)",
  "function withdraw(address token, uint256 amount, address to)",
  `function setMandate(${WALLET_MANDATE_TUPLE} m, address[] pools)`,
  "function revokeExecutor()",
  "function setPaused(bool paused)",
  "event Rebalanced(address indexed executor, address indexed pool, bool zeroForOne, uint256 amountIn, uint256 amountOut, uint256 oraclePrice, uint256 executionPrice, uint64 round, uint256 tradeQuote, uint256 spentToday)",
  "event CashedOut(address indexed executor, address indexed pool, uint256 amountIn, uint256 amountOut, uint256 oraclePrice, uint256 threshold, uint64 round)",
]);

export interface WalletContracts {
  escrow?: Address;
  /** AgentRollup on L1 (deposit, claim). */
  rollup?: Address;
  qUSD?: Address;
  qETH?: Address;
  /** The qETH/qUSD AMM pool. */
  pool?: Address;
  oracle?: Address;
  vaultFactory?: Address;
  /** A single vault, when the deployment table names one instead of a factory. */
  vault?: Address;
  /** Where each address came from. */
  sources: Partial<Record<Exclude<keyof WalletContracts, "sources">, string>>;
}

type Key = Exclude<keyof WalletContracts, "sources">;

const KEY_PATTERNS: [Key, RegExp][] = [
  ["qUSD", /^q?usd(token)?$/i],
  ["qETH", /^q?eth(token)?$/i],
  ["vaultFactory", /factory/i],
  ["vault", /vault/i],
  ["pool", /pool|amm/i],
  ["oracle", /oracle/i],
  ["rollup", /rollup|settlement|bridge|l2/i],
];

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** The entry of a deployment table for this network: tables keyed by network name, chain id or EVM chain id, or flat. */
function tableFor(table: unknown, net: QoreNetwork): Record<string, unknown> | undefined {
  if (!isObj(table)) return undefined;
  for (const k of [net.name, net.chainId, String(net.evmChainId)]) if (isObj(table[k])) return table[k] as Record<string, unknown>;
  return table;
}

/** Address fields of a table entry, mapped to wallet keys by name ("qUSD", "vaultFactory", "rollup", ...). */
function addressesIn(entry: Record<string, unknown> | undefined, prefer?: Key): Partial<Record<Key, Address>> {
  const out: Partial<Record<Key, Address>> = {};
  if (!entry) return out;
  for (const [name, value] of Object.entries(entry)) {
    const v = isObj(value) && typeof value.address === "string" ? value.address : value;
    if (typeof v !== "string" || !isAddress(v, { strict: false })) continue;
    const key = KEY_PATTERNS.find(([, re]) => re.test(name))?.[0] ?? (prefer && /^(address|contract)$/i.test(name) ? prefer : undefined);
    if (key && !out[key]) out[key] = getAddress(v);
  }
  return out;
}

/**
 * Resolve the wallet's contracts. `coreExports` is the @qorax/core module namespace: after
 * the rollup and DeFi modules merge it carries L2_DEPLOYMENTS and DEFI_DEPLOYMENTS.
 */
export function resolveWalletContracts(
  net: QoreNetwork,
  o: { escrow?: string; coreExports?: Record<string, unknown>; env?: NodeJS.ProcessEnv } = {},
): WalletContracts {
  const env = o.env ?? process.env;
  const out: WalletContracts = { sources: {} };
  const put = (k: Key, a: string | undefined, source: string) => {
    if (!a || out[k] || !isAddress(a, { strict: false })) return;
    out[k] = getAddress(a);
    out.sources[k] = source;
  };
  const raw = env.QORAX_WALLET_CONTRACTS?.trim();
  if (raw) {
    try {
      const j = JSON.parse(raw) as Record<string, string>;
      for (const [k, v] of Object.entries(addressesIn(j))) put(k as Key, v, "QORAX_WALLET_CONTRACTS");
    } catch {
      // ignored: the config endpoint reports what was found
    }
  }
  const ex = o.coreExports ?? {};
  for (const [k, v] of Object.entries(addressesIn(tableFor(ex.L2_DEPLOYMENTS, net), "rollup"))) put(k as Key, v, "@qorax/core L2_DEPLOYMENTS");
  for (const [k, v] of Object.entries(addressesIn(tableFor(ex.DEFI_DEPLOYMENTS, net)))) put(k as Key, v, "@qorax/core DEFI_DEPLOYMENTS");
  put("escrow", o.escrow, "ESCROW_ADDRESS");
  return out;
}

/** An unsigned EVM transaction for the user's wallet (eth_sendTransaction params, hex quantities). */
export interface PreparedTx {
  chainId: Hex;
  from?: Address;
  to: Address;
  data: Hex;
  value: Hex;
  /** Plain words for the UI, shown before the wallet's own approval screen. */
  description: string;
  /** Which contract and method, e.g. "AgentRollup.deposit". */
  call: string;
}

export type WalletAction =
  | { action: "fundAgentGas"; agent: string; amountWei: string }
  | { action: "l2Deposit"; account: string; amountWei: string }
  | { action: "l2Claim"; batchIndex: string; withdrawalIndex: string; account: string; recipient: string; amountWei: string; nonce: string; proof: string[] }
  | { action: "faucet"; token: "qUSD" | "qETH" }
  | { action: "vaultCreate" }
  | { action: "vaultDeposit"; vault: string; token: "qUSD" | "qETH"; amount: string }
  | { action: "vaultWithdraw"; vault: string; token: "qUSD" | "qETH"; amount: string; to: string }
  | { action: "setMandate"; vault: string; mandate: WalletMandateJson; pools: string[] }
  | { action: "revokeExecutor"; vault: string }
  | { action: "closeTask"; taskId: string };

export interface WalletMandateJson {
  executor: string;
  /** Unix seconds. */
  expiresAt: string;
  /** Oracle pair: bytes32 id, or a symbol such as "ETH/USD" (keccak256 of the text). */
  pair: string;
  maxTradeQuotePerTx: string;
  maxTradeQuotePerDay: string;
  maxSlippageBps: number;
  cashOutBelowPrice: string;
  dataBudgetWei: string;
}

export class PrepareError extends Error {}

const addr = (label: string, a: unknown): Address => {
  if (typeof a !== "string" || !isAddress(a, { strict: false })) throw new PrepareError(`${label} must be a 0x address`);
  return getAddress(a);
};
const uint = (label: string, v: unknown, { positive = false } = {}): bigint => {
  if (typeof v !== "string" && typeof v !== "number") throw new PrepareError(`${label} must be an integer`);
  const s = String(v).trim();
  if (!/^\d{1,78}$/.test(s)) throw new PrepareError(`${label} must be a non-negative integer in base units`);
  const n = BigInt(s);
  if (positive && n === 0n) throw new PrepareError(`${label} must be above 0`);
  return n;
};
const hex32 = (label: string, v: unknown): Hex => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw new PrepareError(`${label} must be a 32-byte hex value`);
  return v as Hex;
};
/** An oracle pair id: 32-byte hex, or a symbol like "ETH/USD" (hashed as QoreOracle does: keccak256 of the text). */
const pairId = (v: unknown): Hex => {
  if (typeof v === "string" && /^[A-Z0-9]{2,12}\/[A-Z0-9]{2,12}$/.test(v)) return keccak256(toHex(v));
  return hex32("pair", v);
};
const need = (c: WalletContracts, k: Key, what: string): Address => {
  const a = c[k];
  if (!a) throw new PrepareError(`${what} is not deployed in this build yet (no ${k} address)`);
  return a as Address;
};
const q = (n: bigint) => `0x${n.toString(16)}` as Hex;

/** Most a single prepared transfer may carry, as a guard against a typo in the amount (testnet: 50 QOR). */
export const MAX_PREPARED_VALUE_WEI = 50n * 10n ** 18n;

/**
 * Build the unsigned transaction(s) for one owner action. Steps run in order (an ERC-20
 * approve comes before the vault deposit that spends it). Throws PrepareError on bad input.
 */
export function prepareWalletAction(net: QoreNetwork, c: WalletContracts, a: WalletAction, from?: string): PreparedTx[] {
  const chainId = q(BigInt(net.evmChainId));
  const sender = from ? addr("from", from) : undefined;
  const tx = (to: Address, data: Hex, value: bigint, call: string, description: string): PreparedTx => ({
    chainId,
    ...(sender ? { from: sender } : {}),
    to,
    data,
    value: q(value),
    call,
    description,
  });
  const valueGuard = (v: bigint) => {
    if (v > MAX_PREPARED_VALUE_WEI) throw new PrepareError("amount is above the 50 QOR limit for one prepared transfer");
    return v;
  };
  const token = (t: unknown): Address => {
    if (t !== "qUSD" && t !== "qETH") throw new PrepareError("token must be qUSD or qETH");
    return need(c, t, `the ${t} test token`);
  };
  switch (a.action) {
    case "fundAgentGas": {
      const v = valueGuard(uint("amountWei", a.amountWei, { positive: true }));
      return [tx(addr("agent", a.agent), "0x", v, "transfer", `Send ${formatUnits18(v)} QOR to the agent's account for gas`)];
    }
    case "l2Deposit": {
      const v = valueGuard(uint("amountWei", a.amountWei, { positive: true }));
      const account = addr("account", a.account);
      const data = encodeFunctionData({ abi: walletRollupAbi, functionName: "deposit", args: [account] });
      const whose = sender && sender === account ? "your L2 account" : `L2 account ${account}`;
      return [tx(need(c, "rollup", "the Qorax rollup"), data, v, "AgentRollup.deposit", `Deposit ${formatUnits18(v)} QOR into ${whose}`)];
    }
    case "l2Claim": {
      if (!Array.isArray(a.proof) || a.proof.length > 64) throw new PrepareError("proof must be a list of at most 64 hashes");
      const data = encodeFunctionData({
        abi: walletRollupAbi,
        functionName: "claim",
        args: [
          uint("batchIndex", a.batchIndex),
          uint("withdrawalIndex", a.withdrawalIndex),
          addr("account", a.account),
          addr("recipient", a.recipient),
          uint("amountWei", a.amountWei, { positive: true }),
          uint("nonce", a.nonce),
          a.proof.map((p, i) => hex32(`proof[${i}]`, p)),
        ],
      });
      return [tx(need(c, "rollup", "the Qorax rollup"), data, 0n, "AgentRollup.claim", `Claim ${formatUnits18(BigInt(a.amountWei))} QOR withdrawn from L2`)];
    }
    case "faucet": {
      const t = token(a.token);
      return [tx(t, encodeFunctionData({ abi: walletErc20Abi, functionName: "faucet" }), 0n, `${a.token}.faucet`, `Take test ${a.token} from its faucet (testnet only, no value)`)];
    }
    case "vaultCreate":
      return [tx(need(c, "vaultFactory", "the vault factory"), encodeFunctionData({ abi: walletVaultFactoryAbi, functionName: "createVault" }), 0n, "AgentVaultFactory.createVault", "Create your Qorax vault (you are its owner)")];
    case "vaultDeposit": {
      const t = token(a.token);
      const vault = addr("vault", a.vault);
      const amount = uint("amount", a.amount, { positive: true });
      return [
        tx(t, encodeFunctionData({ abi: walletErc20Abi, functionName: "approve", args: [vault, amount] }), 0n, `${a.token}.approve`, `Allow your vault to take exactly ${formatUnits18(amount)} ${a.token}`),
        tx(vault, encodeFunctionData({ abi: walletVaultAbi, functionName: "deposit", args: [t, amount] }), 0n, "AgentVault.deposit", `Deposit ${formatUnits18(amount)} ${a.token} into your vault`),
      ];
    }
    case "vaultWithdraw": {
      const t = token(a.token);
      const amount = uint("amount", a.amount, { positive: true });
      const to = addr("to", a.to);
      return [tx(addr("vault", a.vault), encodeFunctionData({ abi: walletVaultAbi, functionName: "withdraw", args: [t, amount, to] }), 0n, "AgentVault.withdraw", `Withdraw ${formatUnits18(amount)} ${a.token} from your vault to ${to}`)];
    }
    case "setMandate": {
      const m = a.mandate;
      if (!m || typeof m !== "object") throw new PrepareError("mandate is required");
      const bps = Number(m.maxSlippageBps);
      if (!Number.isInteger(bps) || bps < 0 || bps > 2000) throw new PrepareError("maxSlippageBps must be 0 to 2000");
      if (!Array.isArray(a.pools) || a.pools.length === 0 || a.pools.length > 8) throw new PrepareError("name 1 to 8 pools");
      const mandate = {
        executor: addr("executor", m.executor),
        expiresAt: uint("expiresAt", m.expiresAt, { positive: true }),
        pair: pairId(m.pair),
        maxTradeQuotePerTx: uint("maxTradeQuotePerTx", m.maxTradeQuotePerTx, { positive: true }),
        maxTradeQuotePerDay: uint("maxTradeQuotePerDay", m.maxTradeQuotePerDay, { positive: true }),
        maxSlippageBps: bps,
        cashOutBelowPrice: uint("cashOutBelowPrice", m.cashOutBelowPrice),
        dataBudgetWei: uint("dataBudgetWei", m.dataBudgetWei),
      };
      if (mandate.maxTradeQuotePerDay < mandate.maxTradeQuotePerTx) throw new PrepareError("the daily cap must be at least the per-trade cap");
      const data = encodeFunctionData({ abi: walletVaultAbi, functionName: "setMandate", args: [mandate, a.pools.map((p, i) => addr(`pools[${i}]`, p))] });
      return [tx(addr("vault", a.vault), data, 0n, "AgentVault.setMandate", `Sign the mandate: executor ${mandate.executor}, at most ${formatUnits18(mandate.maxTradeQuotePerTx)} per trade and ${formatUnits18(mandate.maxTradeQuotePerDay)} per day, ${bps / 100}% max slippage`)];
    }
    case "revokeExecutor":
      return [tx(addr("vault", a.vault), encodeFunctionData({ abi: walletVaultAbi, functionName: "revokeExecutor" }), 0n, "AgentVault.revokeExecutor", "Revoke the agent's right to trade in your vault")];
    case "closeTask": {
      const data = encodeFunctionData({ abi: taskEscrowAbi, functionName: "close", args: [hex32("taskId", a.taskId)] });
      return [tx(need(c, "escrow", "TaskEscrow"), data, 0n, "TaskEscrow.close", "Close the task: TaskEscrow refunds what was not spent to the task's owner")];
    }
    default:
      throw new PrepareError(`unknown action ${(a as { action?: unknown }).action}`);
  }
}

/** 18-decimal base units as a short decimal string. */
export function formatUnits18(v: bigint, decimals = 18): string {
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = (v % base).toString().padStart(decimals, "0").slice(0, 6).replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""}`;
}
