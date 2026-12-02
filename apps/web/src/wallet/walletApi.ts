/** Client for /api/wallet/* (apps/control/src/wallet.ts), on the local control API or the hosted function. */
import { CONTROL_URL, accessCode } from "../api.ts";
import type { AddChainParams, PreparedTx } from "./adapters.ts";

export type ChargeKind = "escrow-charge" | "x402-payment" | "l2-payment" | "vault-trade" | "window-fee" | "gas-fee";

export interface WalletConfig {
  mode: "local" | "hosted";
  network: { name: string; chainId: string; evmChainId: number; evmRpc: string; explorer: string };
  addEthereumChain: AddChainParams;
  contracts: Partial<Record<"escrow" | "rollup" | "qUSD" | "qETH" | "pool" | "oracle" | "vaultFactory" | "vault", string>> & { sources?: Record<string, string> };
  demoWallet: { evm: string; cosmos: string; label: string; serverSigned: true; canExecute: boolean };
  agent: { evm: string; cosmos: string } | null;
  l2: { available: boolean; note: string };
  lowGasWei: string;
  signing: { action: string; user: string; note: string }[];
}

export interface VaultView {
  address: string;
  owner: string | null;
  paused: boolean | null;
  qUSD: string | null;
  qETH: string | null;
  mandate: { executor: string; expiresAt: number; maxTradeQuotePerTx: string; maxTradeQuotePerDay: string; maxSlippageBps: number; cashOutBelowPrice: string; dataBudgetWei: string } | null;
  remainingToday: string | null;
}

export interface Balances {
  address: { evm: string; cosmos: string };
  block: string;
  at: string;
  cached?: boolean;
  l1: { qorWei: string | null };
  l2: { pendingWei: string; finalizedWei: string } | { unavailable: true } | { error: string };
  tokens: { qUSD?: string | null; qETH?: string | null };
  vaults: VaultView[];
  agent: { evm: string; cosmos: string; gasWei: string | null; low: boolean; lowGasWei: string } | null;
}

export interface LedgerEntry {
  id: string;
  kind: ChargeKind;
  at?: string;
  block?: string;
  amountWei: string;
  asset: string;
  payer: string;
  agent?: string;
  capability?: string;
  provider?: string;
  tx?: string;
  url?: string;
  source: string;
  note?: string;
}

export type Sums = Record<string, Record<string, { amountWei: string; count: number }>>;

export interface Ledger {
  address: { evm: string; cosmos: string };
  agents: string[];
  block: string;
  at: string;
  entries: LedgerEntry[];
  totals: Record<string, string>;
  byKind: Sums;
  byAgent: Sums;
  byCapability: Sums;
  byProvider: Sums;
  timeline: { t: string; byKind: Partial<Record<ChargeKind, string>> }[];
  timelineUnit: "day" | "hour";
  notes: string[];
  rpc: { calls: number; rateLimited: number };
  cache: { hit: boolean; ageMs: number };
}

export type WalletAction = { action: string; [k: string]: unknown };

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${CONTROL_URL}${path}`, init);
  const body = (await res.json().catch(() => ({}))) as T & { ok?: boolean; reason?: string };
  if (!res.ok || body.ok === false) throw new Error(body.reason ?? `HTTP ${res.status}`);
  return body;
}

const json = (body: unknown, withCode = false): RequestInit => {
  const code = withCode ? accessCode.get() : "";
  return { method: "POST", headers: { "content-type": "application/json", ...(code ? { "x-qorax-access": code } : {}) }, body: JSON.stringify(body) };
};

export const walletApi = {
  config: () => call<WalletConfig>("/api/wallet/config"),
  balances: (address: string, signal?: AbortSignal) => call<Balances>(`/api/wallet/balances?address=${encodeURIComponent(address)}`, { signal }),
  ledger: (address: string, fresh = false) => call<Ledger>(`/api/wallet/ledger?address=${encodeURIComponent(address)}${fresh ? "&fresh=1" : ""}`),
  /** Unsigned transaction(s) for the user's own wallet. Signs nothing. */
  prepare: (a: WalletAction, from?: string) => call<{ steps: PreparedTx[] }>("/api/wallet/prepare", json({ ...a, ...(from ? { from } : {}) })),
  /** Server-signed by the backend's dev wallet (the Demo wallet). Needs the access code online. */
  demoExecute: (a: WalletAction) => call<{ signedBy: string; windowUrl: string; txs: { hash: string; url: string; call: string }[] }>("/api/wallet/demo/execute", json(a, true)),
  l2Withdraw: (amountWei: string) => call<{ signedBy: string; exitId: string; claimableAt: number }>("/api/wallet/l2/withdraw", json({ amountWei }, true)),
  l2Claim: (exitId: string) => call<{ signedBy: string; result: unknown }>("/api/wallet/l2/claim", json({ exitId }, true)),
  verifySigned: (signer: string, text: string, signature: unknown) => call<{ ok: true; checked: string }>("/api/wallet/verify-signed", json({ signer, text, signature })),
  approvalRequest: (proposal: string) =>
    call<{ authorization: Record<string, unknown>; text: string; signer: string; signerEvm: string; chainId: string }>(`/api/proposals/approval-request?proposal=${encodeURIComponent(proposal)}`),
  approveSigned: (proposal: string, authorization: unknown, signature: unknown) =>
    call<{ authorizationReference: string; expiresAt: number; scheme: string }>("/api/proposals/approve-signed", json({ proposal, authorization, signature })),
};
