/**
 * `submitMandate(draft)`: the mandate, signed from the user's wallet. Each step is an owner
 * action the backend prepares (`POST /api/wallet/prepare`) and the wallet runs (`w.run`), so
 * the user's own wallet signs it, or the Demo wallet's server key when that is the wallet:
 *
 *   1. create the vault (AgentVaultFactory.createVault), if the owner has none;
 *   2. approve and deposit the starting tokens (optional; test tokens, no value);
 *   3. setMandate: executor = the agent's EVM address, the allowed pool, caps, slippage,
 *      cash-out price, data budget, expiry;
 *   4. cash in the data budget: AgentRollup.deposit(agent), the agent's L2 account that pays
 *      oracle ticks over x402.
 *
 * Pure apart from the injected `run` and `findVault`: tested in mandateFlow.test.ts.
 */
import { parseUnits18 } from "../wallet/address.ts";
import type { MandateDraft } from "./sources.ts";

export type Signer = "your wallet" | "server (dev wallet)";

export interface MandateStep {
  key: "vault" | "deposit-qUSD" | "deposit-qETH" | "mandate" | "budget";
  label: string;
  /** Contract and method(s), for the step list. */
  call: string;
  status: "pending" | "signing" | "done" | "skipped" | "failed";
  signer?: Signer;
  hashes: string[];
  error?: string;
  note?: string;
}

/** A wallet action as POST /api/wallet/prepare takes it. */
export type PreparedAction = { action: string; [k: string]: unknown };

export interface MandateInput {
  draft: MandateDraft;
  /** The owner's EVM address (the connected wallet). */
  owner: string;
  /** The agent's EVM address: the executor, and the L2 account the data budget credits. */
  agent: string;
  /** The owner's vault, when it already has one. */
  vault?: string;
  /** Oracle pair the pool trades (QoreOracle id or symbol). */
  pair?: string;
  /** Optional starting deposit, decimal token units. */
  depositQusd?: string;
  depositQeth?: string;
  /** Unix seconds. */
  now?: number;
}

export interface MandateDeps {
  run(action: PreparedAction, label: string): Promise<{ hashes: string[]; signedBy: Signer }>;
  /** The owner's vault address once created (re-reads the factory, e.g. through /api/wallet/balances). */
  findVault(): Promise<string | undefined>;
  onStep?(steps: MandateStep[]): void;
  sleep?(ms: number): Promise<void>;
}

const positive = (s: string | undefined) => {
  if (!s?.trim()) return false;
  try {
    return parseUnits18(s.trim()) > 0n;
  } catch {
    return false;
  }
};

/** The steps the mandate takes, before anything is signed. */
export function planMandate(i: MandateInput): MandateStep[] {
  const steps: MandateStep[] = [
    {
      key: "vault",
      label: i.vault ? "Use your vault" : "Create your vault",
      call: "AgentVaultFactory.createVault",
      status: i.vault ? "skipped" : "pending",
      hashes: [],
      ...(i.vault ? { note: i.vault } : {}),
    },
    {
      key: "deposit-qUSD",
      label: positive(i.depositQusd) ? `Deposit ${i.depositQusd} qUSD (test token)` : "Deposit qUSD (none)",
      call: "qUSD.approve + AgentVault.deposit",
      status: positive(i.depositQusd) ? "pending" : "skipped",
      hashes: [],
    },
    {
      key: "deposit-qETH",
      label: positive(i.depositQeth) ? `Deposit ${i.depositQeth} qETH (test token)` : "Deposit qETH (none)",
      call: "qETH.approve + AgentVault.deposit",
      status: positive(i.depositQeth) ? "pending" : "skipped",
      hashes: [],
    },
    { key: "mandate", label: "Sign the mandate", call: "AgentVault.setMandate", status: "pending", hashes: [] },
    {
      key: "budget",
      label: positive(i.draft.dataBudgetQor) ? `Cash in the data budget: ${i.draft.dataBudgetQor} QOR to the agent's L2 account` : "Data budget (none)",
      call: "AgentRollup.deposit(agent)",
      status: positive(i.draft.dataBudgetQor) ? "pending" : "skipped",
      hashes: [],
    },
  ];
  return steps;
}

/** The setMandate action for POST /api/wallet/prepare (amounts in base units; prices scaled 1e8 like the oracle). */
export function setMandateAction(i: MandateInput, vault: string): PreparedAction {
  const d = i.draft;
  if (!/^0x[0-9a-fA-F]{40}$/.test(d.pool)) throw new Error("Choose the pool the vault may trade (a 0x pair address).");
  if (!/^0x[0-9a-fA-F]{40}$/.test(i.agent)) throw new Error("The agent's EVM address is unknown, so there is no executor to name.");
  const now = i.now ?? Math.floor(Date.now() / 1000);
  const perTx = parseUnits18(d.maxPerTx);
  const perDay = parseUnits18(d.maxPerDay);
  if (perTx <= 0n) throw new Error("The per-trade cap must be above 0.");
  if (perDay < perTx) throw new Error("The daily cap must be at least the per-trade cap.");
  const cashOutBelowPrice = d.cashOut.kind === "price-below" && d.cashOut.price.trim() ? parseUnits18(d.cashOut.price, 8).toString() : "0";
  return {
    action: "setMandate",
    vault,
    pools: [d.pool],
    mandate: {
      executor: i.agent,
      expiresAt: String(now + Math.round(d.expiryHours * 3600)),
      pair: i.pair ?? "ETH/USD",
      maxTradeQuotePerTx: perTx.toString(),
      maxTradeQuotePerDay: perDay.toString(),
      maxSlippageBps: d.maxSlippageBps,
      cashOutBelowPrice,
      dataBudgetWei: positive(d.dataBudgetQor) ? parseUnits18(d.dataBudgetQor).toString() : "0",
    },
  };
}

/** Run the plan. Stops at the first failed step (later steps stay pending) and rethrows. */
export async function submitMandate(i: MandateInput, deps: MandateDeps): Promise<{ txHash: string; mandateId: string; vault: string; steps: MandateStep[] }> {
  const steps = planMandate(i);
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const emit = () => deps.onStep?.(steps.map((s) => ({ ...s, hashes: [...s.hashes] })));
  const step = (k: MandateStep["key"]) => steps.find((s) => s.key === k)!;
  // Validate everything before the first signature.
  setMandateAction(i, i.vault ?? "0x0000000000000000000000000000000000000000");
  emit();

  async function go(k: MandateStep["key"], action: PreparedAction) {
    const s = step(k);
    s.status = "signing";
    emit();
    try {
      const r = await deps.run(action, s.label);
      s.hashes = r.hashes;
      s.signer = r.signedBy;
      s.status = "done";
      emit();
    } catch (e) {
      s.status = "failed";
      s.error = e instanceof Error ? e.message : String(e);
      emit();
      throw e;
    }
  }

  let vault = i.vault;
  if (!vault) {
    await go("vault", { action: "vaultCreate" });
    for (let t = 0; t < 10 && !vault; t++) {
      vault = await deps.findVault().catch(() => undefined);
      if (!vault) await sleep(2000);
    }
    if (!vault) {
      const s = step("vault");
      s.status = "failed";
      s.error = "The vault was created, but the factory has not reported its address yet. Reload in a few seconds and sign again: the vault is reused.";
      emit();
      throw new Error(s.error);
    }
    step("vault").note = vault;
  }
  if (step("deposit-qUSD").status === "pending") await go("deposit-qUSD", { action: "vaultDeposit", vault, token: "qUSD", amount: parseUnits18(i.depositQusd!).toString() });
  if (step("deposit-qETH").status === "pending") await go("deposit-qETH", { action: "vaultDeposit", vault, token: "qETH", amount: parseUnits18(i.depositQeth!).toString() });
  await go("mandate", setMandateAction(i, vault));
  if (step("budget").status === "pending") await go("budget", { action: "l2Deposit", account: i.agent, amountWei: parseUnits18(i.draft.dataBudgetQor).toString() });
  const txHash = step("mandate").hashes.at(-1) ?? "";
  return { txHash, mandateId: vault, vault, steps };
}
