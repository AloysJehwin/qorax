/**
 * The user's wallet, backend side: /api/wallet/* on the local control API and the hosted
 * function. Every route here is a READ of the chain (and the rollup's sequencer), or a
 * PREPARED, unsigned transaction for the user's own wallet to sign, except the two marked
 * "server-signed": those are the Demo wallet, which signs with the backend's dev-wallet key
 * and needs the same guard as every other owner write (loopback locally, the access code online).
 *
 *   GET  /wallet/config              network, chain parameters for wallets, contracts, who signs what
 *   GET  /wallet/balances?address=   L1 QOR, L2 (pending, finalized), qUSD, qETH, vaults, the agent's gas
 *   GET  /wallet/ledger?address=     every charge the address's money paid, aggregated
 *   POST /wallet/prepare             {action, ..., from}: unsigned transaction(s) for the user's wallet
 *   POST /wallet/verify-signed       {signer, text, signature}: check a QoreX-signed message against the chain
 *   POST /wallet/demo/execute        server-signed: run a prepared action with the dev wallet
 *   POST /wallet/l2/withdraw         server-signed: withdraw the dev wallet's L2 balance (needs the L2 client)
 *   POST /wallet/l2/claim            server-signed: claim a final withdrawal (needs the L2 client)
 *
 * Chain reads go through the Sentinel's ChainReader: at most 3 at once, backoff on 429 and
 * 5xx, finalized log chunks cached for the life of the process. Results are cached per address.
 */
import { Hono } from "hono";
import { createPublicClient, createWalletClient, getAddress, http, isAddress, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { evmToQor, qorToEvm } from "@qorechain/sdk";
import {
  aggregateLedger,
  capabilityByPrice,
  entriesFromEscrow,
  entriesFromL2,
  entriesFromRestTx,
  entriesFromVault,
  evmChain,
  openWindow,
  prepareWalletAction,
  PrepareError,
  taskEscrowAbi,
  txUrl,
  verifyQoreSignMessage,
  walletErc20Abi,
  walletVaultAbi,
  walletVaultFactoryAbi,
  type L2ReceiptLike,
  type LedgerEntry,
  type LedgerSummary,
  type PreparedTx,
  type QoreNetwork,
  type RestTx,
  type UnifiedAccount,
  type VaultTrade,
  type WalletAction,
  type WalletContracts,
} from "@qorax/core";
import { ESCROW_FROM_BLOCK } from "../../sentinel/src/collect.ts";
import { ChainReader } from "../../sentinel/src/rpc.ts";

/* ------------------------------------------------------------------ L2 (agent A's client) */

/** What the wallet needs from the rollup client (packages/core/src/l2.ts once merged). */
export interface L2Reader {
  balance(addr: string): Promise<{ pending: bigint | string; finalized: bigint | string }>;
  receipts(addr: string, limit: number): Promise<L2ReceiptLike[]>;
}
export interface L2Writer {
  withdraw(from: UnifiedAccount, amountWei: bigint): Promise<{ exitId: string | number | bigint; claimableAt: number | string | bigint }>;
  claim(from: UnifiedAccount, exitId: string): Promise<unknown>;
}

/**
 * The rollup client, if this build has one: `l2Client` from @qorax/core (agent A's l2.ts) with
 * the sequencer at L2_SEQUENCER_URL. Undefined until both exist; the wallet then says so.
 */
export function l2FromCore(net: QoreNetwork, coreExports: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): (L2Reader & Partial<L2Writer>) | undefined {
  const make = coreExports.l2Client;
  if (typeof make !== "function") return undefined;
  const sequencerUrl = env.L2_SEQUENCER_URL?.trim();
  try {
    return (make as (n: QoreNetwork, o: Record<string, unknown>) => L2Reader & Partial<L2Writer>)(net, sequencerUrl ? { sequencerUrl } : {});
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ chain reads */

export interface VaultView {
  address: Address;
  owner: Address | null;
  paused: boolean | null;
  qUSD: string | null;
  qETH: string | null;
  mandate: {
    executor: Address;
    expiresAt: number;
    maxTradeQuotePerTx: string;
    maxTradeQuotePerDay: string;
    maxSlippageBps: number;
    cashOutBelowPrice: string;
    dataBudgetWei: string;
  } | null;
  remainingToday: string | null;
}

/** The chain facts the wallet reads; a fake replaces it in tests. */
export interface WalletChain {
  head(): Promise<bigint>;
  balance(addr: Address): Promise<bigint>;
  erc20Balance(token: Address, addr: Address): Promise<bigint>;
  vaultsOf(factory: Address, owner: Address): Promise<Address[]>;
  vault(vault: Address, c: WalletContracts): Promise<VaultView>;
  escrowEvents(escrow: Address, head: bigint): Promise<{ opened: { taskId: string; owner: string; agent: string }[]; charges: { taskId: string; receiptId: string; provider: string; amount: bigint; block: bigint; tx: string }[]; complete: boolean }>;
  vaultTrades(vaults: Address[], head: bigint): Promise<VaultTrade[]>;
  blockTimes(blocks: bigint[]): Promise<Map<bigint, number>>;
  restTxs(qor: string): Promise<RestTx[]>;
  stats(): { calls: number; rateLimited: number };
}

const BLOCK_TIMES = new Map<string, number>();

/**
 * Two readers: `rb` for the balance reads the console polls every few seconds, `r` for the
 * ledger's log and index scans, so a cold ledger scan never starves the live balances.
 */
export function chainReads(net: QoreNetwork, r: ChainReader = new ChainReader(net), rb: ChainReader = new ChainReader(net)): WalletChain {
  const soft = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  };
  return {
    head: () => rb.latestBlock(),
    balance: (a) => rb.call((p) => p.getBalance({ address: a })),
    erc20Balance: (t, a) => rb.call((p) => p.readContract({ address: t, abi: walletErc20Abi, functionName: "balanceOf", args: [a] })),
    vaultsOf: (f, o) => rb.call((p) => p.readContract({ address: f, abi: walletVaultFactoryAbi, functionName: "vaultsOf", args: [o] })).then((x) => [...x]),
    async vault(v, c) {
      const read = <T>(functionName: "owner" | "paused" | "mandate" | "remainingToday") =>
        soft(() => rb.call((p) => p.readContract({ address: v, abi: walletVaultAbi, functionName }) as Promise<T>), null);
      type Mandate = { executor: Address; expiresAt: bigint; maxTradeQuotePerTx: bigint; maxTradeQuotePerDay: bigint; maxSlippageBps: number; cashOutBelowPrice: bigint; dataBudgetWei: bigint };
      // The getter has several outputs, so viem returns them as an array in ABI order:
      // executor, expiresAt, pair, maxTradeQuotePerTx, maxTradeQuotePerDay, maxSlippageBps, cashOutBelowPrice, dataBudgetWei.
      const asMandate = (m: unknown): Mandate | null => {
        if (!m) return null;
        if (!Array.isArray(m)) return m as Mandate;
        const [executor, expiresAt, , maxTradeQuotePerTx, maxTradeQuotePerDay, maxSlippageBps, cashOutBelowPrice, dataBudgetWei] = m as [Address, bigint, unknown, bigint, bigint, number, bigint, bigint];
        return { executor, expiresAt, maxTradeQuotePerTx, maxTradeQuotePerDay, maxSlippageBps, cashOutBelowPrice, dataBudgetWei };
      };
      const [owner, paused, rawMandate, remaining, qUSD, qETH] = await Promise.all([
        read<Address>("owner"),
        read<boolean>("paused"),
        read<unknown>("mandate"),
        read<bigint>("remainingToday"),
        c.qUSD ? soft(() => this.erc20Balance(c.qUSD!, v), null) : Promise.resolve(null),
        c.qETH ? soft(() => this.erc20Balance(c.qETH!, v), null) : Promise.resolve(null),
      ]);
      const mandate = asMandate(rawMandate);
      return {
        address: v,
        owner,
        paused,
        qUSD: qUSD?.toString() ?? null,
        qETH: qETH?.toString() ?? null,
        remainingToday: remaining?.toString() ?? null,
        mandate:
          mandate && mandate.executor !== "0x0000000000000000000000000000000000000000"
            ? {
                executor: mandate.executor,
                expiresAt: Number(mandate.expiresAt),
                maxTradeQuotePerTx: mandate.maxTradeQuotePerTx.toString(),
                maxTradeQuotePerDay: mandate.maxTradeQuotePerDay.toString(),
                maxSlippageBps: Number(mandate.maxSlippageBps),
                cashOutBelowPrice: mandate.cashOutBelowPrice.toString(),
                dataBudgetWei: mandate.dataBudgetWei.toString(),
              }
            : null,
      };
    },
    async escrowEvents(escrow, head) {
      const scan = await r.logs([escrow], ESCROW_FROM_BLOCK, head, 30);
      const logs = parseEventLogs({
        abi: taskEscrowAbi,
        logs: scan.logs.map((l) => ({ ...l, blockHash: null, transactionIndex: null, removed: false })) as never,
        strict: false,
      }) as unknown as { eventName: string; args: Record<string, unknown>; blockNumber: bigint; transactionHash: Hex }[];
      return {
        complete: scan.complete,
        opened: logs.filter((l) => l.eventName === "TaskOpened").map((l) => ({ taskId: l.args.taskId as string, owner: l.args.owner as string, agent: l.args.agent as string })),
        charges: logs
          .filter((l) => l.eventName === "Charged")
          .map((l) => ({ taskId: l.args.taskId as string, receiptId: l.args.receiptId as string, provider: l.args.provider as string, amount: l.args.amount as bigint, block: l.blockNumber, tx: l.transactionHash })),
      };
    },
    async vaultTrades(vaults, head) {
      if (!vaults.length) return [];
      // Vaults are new: the last 100,000 blocks (10 chunks) cover them.
      const from = head > 100_000n ? head - 100_000n : 0n;
      const scan = await r.logs(vaults, from, head, 10);
      const logs = parseEventLogs({
        abi: walletVaultAbi,
        logs: scan.logs.map((l) => ({ ...l, blockHash: null, transactionIndex: null, removed: false })) as never,
        strict: false,
      }) as unknown as { address: Address; eventName: string; args: Record<string, unknown>; blockNumber: bigint; transactionHash: Hex }[];
      return logs
        .filter((l) => l.eventName === "Rebalanced" || l.eventName === "CashedOut")
        .map((l) => {
          const a = l.args as Record<string, bigint | boolean | Address>;
          const cashOut = l.eventName === "CashedOut";
          const oracle = a.oraclePrice as bigint;
          // CashedOut sells base for quote; its quote value is amountOut, its execution price is out/in.
          const exec = cashOut ? ((a.amountOut as bigint) * 10n ** 8n) / ((a.amountIn as bigint) || 1n) : (a.executionPrice as bigint);
          return {
            vault: l.address,
            executor: a.executor as Address,
            pool: a.pool as Address,
            amountIn: a.amountIn as bigint,
            amountOut: a.amountOut as bigint,
            oraclePrice: oracle,
            executionPrice: exec,
            tradeQuote: cashOut ? ((a.amountIn as bigint) * oracle) / 10n ** 8n : (a.tradeQuote as bigint),
            ...(cashOut ? { sellsBase: true, cashOut: true } : {}),
            block: l.blockNumber,
            tx: l.transactionHash,
          };
        });
    },
    async blockTimes(blocks) {
      const out = new Map<bigint, number>();
      const missing = [...new Set(blocks.map(String))].filter((b) => !BLOCK_TIMES.has(`${net.chainId}|${b}`)).slice(0, 40);
      await Promise.all(
        missing.map((b) =>
          soft(async () => {
            const blk = await r.call((p) => p.getBlock({ blockNumber: BigInt(b) }));
            BLOCK_TIMES.set(`${net.chainId}|${b}`, Number(blk.timestamp));
          }, undefined),
        ),
      );
      for (const b of blocks) {
        const t = BLOCK_TIMES.get(`${net.chainId}|${b}`);
        if (t) out.set(b, t);
      }
      return out;
    },
    async restTxs(qor) {
      const q = encodeURIComponent(`message.sender='${qor}'`);
      const body = await r.rest<{ tx_responses?: RestTx[] }>(`/cosmos/tx/v1beta1/txs?query=${q}&pagination.limit=100&order_by=ORDER_BY_DESC`);
      return body.tx_responses ?? [];
    },
    stats: () => ({ ...r.stats }),
  };
}

/* ------------------------------------------------------------------ the service */

export interface WalletDeps {
  net: QoreNetwork;
  mode: "local" | "hosted";
  escrow: Address;
  /** The approved provider, which is also the gateway's x402 payTo. */
  provider: Address;
  /** The backend's own dev wallet: the "Demo wallet (server-signed)". */
  owner: { evm: string; cosmos: string };
  agent: () => Promise<{ evm: string; cosmos: string } | null>;
  capabilities: () => Promise<{ id: string; priceUqor: string }[]>;
  contracts: WalletContracts;
  chain: WalletChain;
  l2?: (L2Reader & Partial<L2Writer>) | undefined;
  /** Server-signed: the dev wallet runs prepared steps (the Demo wallet). */
  execute?: (steps: PreparedTx[]) => Promise<{ windowUrl: string; txs: { hash: string; url: string; call: string }[] }>;
  /** The dev wallet itself, for the server-signed L2 withdraw and claim. */
  ownerAccount?: UnifiedAccount;
  /** ML-DSA-87 key registered on chain for a qor1 address (chainKeyLookup), for /wallet/verify-signed. */
  publicKeyOf?: (address: string) => Promise<Uint8Array | undefined>;
  /** Warn when the agent's gas balance is below this (wei). Default 0.5 QOR. */
  lowGasWei?: bigint;
  now?: () => number;
}

const qorOf = (a: string) => (a.startsWith("qor1") ? a : evmToQor(getAddress(a)));
const evmOf = (a: string) => getAddress(a.startsWith("qor1") ? qorToEvm(a) : a);

/** Parse an address in either spelling, or undefined. */
export function parseAccount(raw: string | undefined): { evm: Address; cosmos: string } | undefined {
  const a = raw?.trim() ?? "";
  try {
    if (/^qor1[02-9ac-hj-np-z]{38}$/.test(a)) return { evm: evmOf(a), cosmos: a };
    if (isAddress(a, { strict: false })) return { evm: getAddress(a), cosmos: qorOf(a) };
  } catch {
    // fall through
  }
  return undefined;
}

/** Parameters for wallet_addEthereumChain (EIP-3085) on this network. */
export const addEthereumChainParams = (net: QoreNetwork) => ({
  chainId: `0x${net.evmChainId.toString(16)}`,
  chainName: net.name === "testnet" ? "QoreChain Diana (testnet)" : "QoreChain",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: [net.evmRpc],
  blockExplorerUrls: [net.explorer],
});

/** Who can sign each owner action, from the QoreX documentation and the contracts' rules. */
export const SIGNING_MATRIX = [
  { action: "Fund the agent's gas (QOR transfer)", user: "your wallet", note: "eth_sendTransaction; QoreX opens the per-transaction EVM window" },
  { action: "Deposit QOR into the L2 (yours or the agent's L2 budget)", user: "your wallet", note: "AgentRollup.deposit on L1" },
  {
    action: "Withdraw from the L2",
    user: "your wallet (QoreX signArbitrary)",
    note: "AgentRollup v2 accepts the QoreSign form: QoreX signs the withdraw message with ML-DSA-87 and the console posts it to /l2/withdraw. The Demo wallet's withdrawals are server-signed",
  },
  {
    action: "Claim a final L2 withdrawal",
    user: "your wallet",
    note: "AgentRollup.claim with the Merkle proof from GET /l2/exit/<id>; anyone may relay a claim and the money goes to the signed recipient. Demo wallet: server-signed",
  },
  { action: "Mandate: create the vault, deposit, setMandate, cash in the agent's data budget", user: "your wallet", note: "New mandate runs each step through /wallet/prepare; the Demo wallet signs them on the server" },
  { action: "Vault: create, deposit, withdraw, set mandate, revoke", user: "your wallet", note: "plain EVM calls by the vault owner" },
  { action: "Test-token faucet (qUSD, qETH)", user: "your wallet", note: "faucet() on the token" },
  { action: "Close a task (refund)", user: "your wallet if you own the task", note: "TaskEscrow.close; console tasks are owned by the dev wallet" },
  { action: "Approve an MCP task", user: "your wallet (QoreX signArbitrary)", note: "ML-DSA-87 + ADR-36, verified against the owner's key on chain; only the task owner's wallet counts" },
  { action: "Open or close an EVM window, register a PQC key, link the agent's spending key", user: "QoreX's own screens, or the server", note: "QoreX refuses these from any website" },
] as const;

interface Cached<T> {
  at: number;
  value: T;
}

export function walletService(d: WalletDeps) {
  const now = d.now ?? Date.now;
  const lowGas = d.lowGasWei ?? 5n * 10n ** 17n;
  const balanceCache = new Map<string, Cached<unknown>>();
  const ledgerCache = new Map<string, Cached<unknown>>();
  const inflight = new Map<string, Promise<unknown>>();

  const once = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const hit = inflight.get(key) as Promise<T> | undefined;
    if (hit) return hit;
    const p = fn().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };

  async function config() {
    const agent = await d.agent().catch(() => null);
    return {
      mode: d.mode,
      network: { name: d.net.name, chainId: d.net.chainId, evmChainId: d.net.evmChainId, evmRpc: d.net.evmRpc, explorer: d.net.explorer },
      addEthereumChain: addEthereumChainParams(d.net),
      contracts: { ...d.contracts },
      demoWallet: { evm: getAddress(d.owner.evm), cosmos: d.owner.cosmos, label: "Demo wallet (server-signed)", serverSigned: true, canExecute: Boolean(d.execute) },
      agent,
      l2: { available: Boolean(d.l2), note: d.l2 ? "rollup client and sequencer configured" : "the rollup client is not in this build (or L2_SEQUENCER_URL is unset)" },
      lowGasWei: lowGas.toString(),
      signing: SIGNING_MATRIX,
    };
  }

  async function balances(addr: { evm: Address; cosmos: string }) {
    const key = addr.evm.toLowerCase();
    const hit = balanceCache.get(key);
    if (hit && now() - hit.at < 4000) return { ...(hit.value as object), cached: true };
    return once(`bal|${key}`, async () => {
      const c = d.contracts;
      const soft = async <T>(fn: () => Promise<T>): Promise<T | null> => {
        try {
          return await fn();
        } catch {
          return null;
        }
      };
      const agent = await d.agent().catch(() => null);
      const [head, qor, qUSD, qETH, l2, vaultAddrs, agentGas] = await Promise.all([
        d.chain.head(),
        soft(() => d.chain.balance(addr.evm)),
        c.qUSD ? soft(() => d.chain.erc20Balance(c.qUSD!, addr.evm)) : null,
        c.qETH ? soft(() => d.chain.erc20Balance(c.qETH!, addr.evm)) : null,
        d.l2 ? soft(() => d.l2!.balance(addr.evm)) : null,
        c.vaultFactory ? soft(() => d.chain.vaultsOf(c.vaultFactory!, addr.evm)) : null,
        agent ? soft(() => d.chain.balance(getAddress(agent.evm))) : null,
      ]);
      const vaultList = [...(vaultAddrs ?? []), ...(c.vault ? [c.vault] : [])];
      const vaults = (await Promise.all(vaultList.map((v) => soft(() => d.chain.vault(v, c))))).filter(
        (v): v is VaultView => Boolean(v && (!v.owner || v.owner.toLowerCase() === key)),
      );
      const value = {
        address: addr,
        block: head.toString(),
        at: new Date(now()).toISOString(),
        l1: { qorWei: qor?.toString() ?? null },
        l2: d.l2 ? (l2 ? { pendingWei: String(l2.pending), finalizedWei: String(l2.finalized) } : { error: "the sequencer did not answer" }) : { unavailable: true },
        tokens: { qUSD: c.qUSD ? (qUSD?.toString() ?? null) : undefined, qETH: c.qETH ? (qETH?.toString() ?? null) : undefined },
        vaults,
        agent: agent ? { ...agent, gasWei: agentGas?.toString() ?? null, low: agentGas !== null && agentGas < lowGas, lowGasWei: lowGas.toString() } : null,
      };
      balanceCache.set(key, { at: now(), value });
      return value;
    });
  }

  async function ledger(addr: { evm: Address; cosmos: string }, fresh = false) {
    const key = addr.evm.toLowerCase();
    const hit = ledgerCache.get(key);
    if (hit && now() - hit.at < (fresh ? 20_000 : 60_000)) return { ...(hit.value as object), cache: { hit: true, ageMs: now() - hit.at } };
    return once(`ledger|${key}`, async () => {
      const notes: string[] = [];
      const soft = async <T>(label: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
        try {
          return await fn();
        } catch (e) {
          notes.push(`${label}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
          return fallback;
        }
      };
      const caps = await soft("capability prices", () => d.capabilities(), []);
      const capabilityOf = capabilityByPrice(caps);
      const head = await d.chain.head();
      const escrow = await soft("TaskEscrow events", () => d.chain.escrowEvents(d.escrow, head), { opened: [], charges: [], complete: false });
      if (!escrow.complete) notes.push("TaskEscrow: the log scan stopped before the escrow's first block; older charges are not listed");

      // The agents that spent for this user: the agent of every task they opened, and the configured agent.
      const configured = await d.agent().catch(() => null);
      const agents = new Set<string>(escrow.opened.filter((o) => o.owner.toLowerCase() === key).map((o) => getAddress(o.agent)));
      if (configured) agents.add(getAddress(configured.evm));
      agents.delete(addr.evm);

      const charges = escrow.charges.filter((ch) => escrow.opened.some((o) => o.taskId === ch.taskId && o.owner.toLowerCase() === key));
      const times = await soft("block times", () => d.chain.blockTimes(charges.map((ch) => ch.block)), new Map<bigint, number>());
      const entries: LedgerEntry[] = entriesFromEscrow(
        addr.evm,
        escrow.opened,
        charges.map((ch) => ({ ...ch, ...(times.get(ch.block) ? { at: new Date(times.get(ch.block)! * 1000).toISOString() } : {}) })),
        { capabilityOf, explorer: d.net.explorer },
      );

      // Fees and x402 payments: the latest 100 indexed transactions of the user and of each agent.
      const payTo = new Map<string, string>([[d.provider.toLowerCase(), "Qorax gateway (x402 payTo)"]]);
      const payers = [{ evm: addr.evm, cosmos: addr.cosmos, agent: undefined as string | undefined }, ...[...agents].map((a) => ({ evm: a, cosmos: qorOf(a), agent: a }))];
      for (const p of payers) {
        const txs = await soft(`transactions of ${p.cosmos}`, () => d.chain.restTxs(p.cosmos), []);
        if (txs.length >= 100) notes.push(`${p.cosmos}: only its latest 100 transactions are read`);
        for (const tx of txs) entries.push(...entriesFromRestTx(tx, { payer: p, ...(p.agent ? { agent: p.agent } : {}), payTo, capabilityOf, explorer: d.net.explorer }));
      }

      // Vault trades.
      const vaults = d.contracts.vaultFactory ? await soft("vaults", () => d.chain.vaultsOf(d.contracts.vaultFactory!, addr.evm), []) : [];
      if (vaults.length) {
        const trades = await soft("vault trades", () => d.chain.vaultTrades(vaults, head), []);
        const tt = await soft("block times", () => d.chain.blockTimes(trades.map((t) => t.block)), new Map<bigint, number>());
        entries.push(
          ...entriesFromVault(
            addr.evm,
            trades.map((t) => ({ ...t, ...(tt.get(t.block) ? { at: new Date(tt.get(t.block)! * 1000).toISOString() } : {}) })),
            { quoteAsset: "qUSD", explorer: d.net.explorer },
          ),
        );
      }

      // L2 micro-payments.
      if (d.l2) {
        const who = new Map<string, { agent?: string }>([[key, {}], ...[...agents].map((a) => [a.toLowerCase(), { agent: a }] as [string, { agent?: string }])]);
        for (const p of payers) {
          const rs = await soft(`L2 receipts of ${p.evm}`, () => d.l2!.receipts(p.evm, 200), []);
          entries.push(...entriesFromL2(who, rs, { capabilityOf }));
        }
      } else notes.push("L2 micro-payments: the rollup client is not in this build yet");

      const summary: LedgerSummary = aggregateLedger(dedupe(entries));
      const value = {
        address: addr,
        agents: [...agents],
        block: head.toString(),
        at: new Date(now()).toISOString(),
        ...summary,
        notes,
        rpc: d.chain.stats(),
      };
      ledgerCache.set(key, { at: now(), value });
      return { ...value, cache: { hit: false, ageMs: 0 } };
    });
  }

  return { config, balances, ledger };
}

const dedupe = (es: LedgerEntry[]) => [...new Map(es.map((e) => [e.id, e])).values()];

/* ------------------------------------------------------------------ server-signed (Demo wallet) */

/**
 * The dev wallet runs prepared steps: one window scoped to exactly their targets, sized to
 * their value plus fees, then each call simulated, estimated (+30%) and sent in order.
 */
export function ownerExecutor(net: QoreNetwork, owner: UnifiedAccount) {
  return async (steps: PreparedTx[]) => {
    const targets = [...new Set(steps.map((s) => s.to))];
    const valueWei = steps.reduce((s, x) => s + BigInt(x.value), 0n);
    const w = await openWindow(net, owner, {
      blocks: 300,
      maxTxs: steps.length,
      allowedTargets: targets,
      maxValueUqor: valueWei / 1_000_000_000_000n + 500_000n * BigInt(steps.length),
    });
    if (w.code !== 0) throw new Error(`the chain refused the dev wallet's window: ${w.rawLog}`);
    const chain = evmChain(net);
    const wallet = createWalletClient({ account: privateKeyToAccount(owner.privateKey as Hex), chain, transport: http() });
    const pub = createPublicClient({ chain, transport: http() });
    const txs: { hash: string; url: string; call: string }[] = [];
    for (const s of steps) {
      const req = { account: wallet.account, to: s.to, data: s.data, value: BigInt(s.value) };
      const gas = ((await pub.estimateGas(req)) * 13n) / 10n;
      const hash = await wallet.sendTransaction({ ...req, gas });
      const r = await pub.waitForTransactionReceipt({ hash });
      if (r.status !== "success") throw new Error(`${s.call} reverted: ${hash}`);
      txs.push({ hash, url: txUrl(net, hash), call: s.call });
    }
    return { windowUrl: txUrl(net, w.transactionHash), txs };
  };
}

/* ------------------------------------------------------------------ routes */

/** POST routes that sign nothing and spend nothing: the hosted function lets them through without the access code. */
export const PUBLIC_WALLET_POSTS = ["/api/wallet/prepare", "/api/wallet/verify-signed"];

export function walletRoutes(getDeps: () => Promise<WalletDeps> | WalletDeps) {
  const app = new Hono();
  let svc: { deps: WalletDeps; s: ReturnType<typeof walletService> } | undefined;
  const get = async () => {
    if (!svc) {
      const deps = await getDeps();
      svc = { deps, s: walletService(deps) };
    }
    return svc;
  };
  const fail = (e: unknown) => ({ ok: false, reason: e instanceof Error ? e.message : String(e) });

  app.get("/wallet/config", async (c) => c.json(await (await get()).s.config()));

  app.get("/wallet/balances", async (c) => {
    const a = parseAccount(c.req.query("address"));
    if (!a) return c.json({ ok: false, reason: "address must be a 0x or qor1 address" }, 400);
    c.header("cache-control", "no-store");
    return c.json(await (await get()).s.balances(a));
  });

  app.get("/wallet/ledger", async (c) => {
    const a = parseAccount(c.req.query("address"));
    if (!a) return c.json({ ok: false, reason: "address must be a 0x or qor1 address" }, 400);
    c.header("cache-control", "no-store");
    return c.json(await (await get()).s.ledger(a, c.req.query("fresh") === "1"));
  });

  app.post("/wallet/prepare", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as WalletAction & { from?: string };
    const { deps } = await get();
    try {
      const from = body.from ? parseAccount(body.from)?.evm : undefined;
      if (body.from && !from) return c.json({ ok: false, reason: "from must be a 0x or qor1 address" }, 400);
      if (body.action === "fundAgentGas") {
        const agent = await deps.agent();
        if (!agent || getAddress(agent.evm) !== getAddress(String(body.agent))) return c.json({ ok: false, reason: "that is not this backend's agent" }, 400);
      }
      const steps = prepareWalletAction(deps.net, deps.contracts, body, from);
      return c.json({ ok: true, steps });
    } catch (e) {
      return c.json(fail(e), e instanceof PrepareError ? 400 : 500);
    }
  });

  app.post("/wallet/verify-signed", async (c) => {
    const { signer, text, signature } = (await c.req.json().catch(() => ({}))) as { signer?: string; text?: string; signature?: unknown };
    const a = parseAccount(signer);
    if (!a || typeof text !== "string") return c.json({ ok: false, reason: "send signer (qor1 or 0x), text and signature" }, 400);
    const { deps } = await get();
    if (!deps.publicKeyOf) return c.json({ ok: false, reason: "this backend cannot read keys from the chain" }, 501);
    const check = await verifyQoreSignMessage({ chainId: deps.net.chainId, signer: a.cosmos, data: text, signature, publicKeyOf: deps.publicKeyOf });
    return c.json(check.ok ? { ok: true, signer: a, scheme: "qoresign-msg-v1", checked: "ADR-36 classical signature and ML-DSA-87 against the signer's key on chain" } : check, check.ok ? 200 : 400);
  });

  app.post("/wallet/demo/execute", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as WalletAction;
    const { deps } = await get();
    if (!deps.execute) return c.json({ ok: false, reason: "the demo wallet cannot sign on this backend" }, 501);
    if (body.action === "fundAgentGas") return c.json({ ok: false, reason: "funding the agent is signed in your own wallet, not by the server" }, 400);
    if (body.action === "closeTask") return c.json({ ok: false, reason: "close a console task from Mission Control" }, 400);
    try {
      const steps = prepareWalletAction(deps.net, deps.contracts, body, deps.owner.evm);
      return c.json({ ok: true, signedBy: "server (dev wallet)", ...(await deps.execute(steps)) });
    } catch (e) {
      return c.json(fail(e), e instanceof PrepareError ? 400 : 502);
    }
  });

  app.post("/wallet/l2/withdraw", async (c) => {
    const { amountWei } = (await c.req.json().catch(() => ({}))) as { amountWei?: string };
    const { deps } = await get();
    if (!deps.l2?.withdraw || !deps.ownerAccount) return c.json({ ok: false, reason: "L2 withdrawals need the rollup client, which is not in this build yet" }, 501);
    if (typeof amountWei !== "string" || !/^\d{1,30}$/.test(amountWei) || BigInt(amountWei) === 0n) return c.json({ ok: false, reason: "amountWei must be a positive integer" }, 400);
    try {
      const r = await deps.l2.withdraw(deps.ownerAccount, BigInt(amountWei));
      return c.json({ ok: true, signedBy: "server (dev wallet)", exitId: String(r.exitId), claimableAt: Number(r.claimableAt) });
    } catch (e) {
      return c.json(fail(e), 502);
    }
  });

  app.post("/wallet/l2/claim", async (c) => {
    const { exitId } = (await c.req.json().catch(() => ({}))) as { exitId?: string };
    const { deps } = await get();
    if (!deps.l2?.claim || !deps.ownerAccount) return c.json({ ok: false, reason: "L2 claims need the rollup client, which is not in this build yet" }, 501);
    if (typeof exitId !== "string" || !/^[\w:.-]{1,80}$/.test(exitId)) return c.json({ ok: false, reason: "exitId is required" }, 400);
    try {
      const r = await deps.l2.claim(deps.ownerAccount, exitId);
      return c.json({ ok: true, signedBy: "server (dev wallet)", result: JSON.parse(JSON.stringify(r ?? null, (_k, v) => (typeof v === "bigint" ? v.toString() : v))) });
    } catch (e) {
      return c.json(fail(e), 502);
    }
  });

  return app;
}
