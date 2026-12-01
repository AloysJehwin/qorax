import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, http, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { UnifiedAccount } from "@qorechain/sdk";
import type { MessageSigner } from "./accounts.ts";
import { signEnvelope } from "./envelope.ts";
import { evmChain, type QoreNetwork } from "./network.ts";
import { taskEscrowAbi } from "./receipt.ts";

/** The owner's side of TaskEscrow and the gateway grant, shared by the CLI and the control API. */

function clients(net: QoreNetwork, owner: UnifiedAccount) {
  const chain = evmChain(net);
  return {
    wallet: createWalletClient({ account: privateKeyToAccount(owner.privateKey as Hex), chain, transport: http() }),
    pub: createPublicClient({ chain, transport: http() }),
  };
}

export interface OpenTaskParams {
  escrow: Address;
  agent: Address;
  gateway: Address;
  providers: Address[];
  budgetWei: bigint;
  perCallWei: bigint;
  /** Unix seconds. */
  expiresAt: bigint;
  taskId?: Hex;
}

/** Deposit the budget and open the task. Needs a live owner window that admits the escrow and the value. */
export async function openEscrowTask(net: QoreNetwork, owner: UnifiedAccount, p: OpenTaskParams): Promise<{ taskId: Hex; txHash: Hex }> {
  const { wallet, pub } = clients(net, owner);
  const taskId = p.taskId ?? toHex(randomBytes(32));
  const call = {
    account: wallet.account,
    address: p.escrow,
    abi: taskEscrowAbi,
    functionName: "openTask",
    args: [taskId, p.agent, p.gateway, p.perCallWei, p.expiresAt, p.providers],
    value: p.budgetWei,
  } as const;
  await pub.simulateContract(call);
  const gas = ((await pub.estimateContractGas(call)) * 13n) / 10n;
  const txHash = await wallet.writeContract({ ...call, gas });
  const r = await pub.waitForTransactionReceipt({ hash: txHash });
  if (r.status !== "success") throw new Error(`openTask reverted: ${txHash}`);
  return { taskId, txHash };
}

/** End the task; the contract refunds whatever is left to the owner. */
export async function closeEscrowTask(net: QoreNetwork, owner: UnifiedAccount, escrow: Address, taskId: Hex): Promise<Hex> {
  const { wallet, pub } = clients(net, owner);
  const call = { account: wallet.account, address: escrow, abi: taskEscrowAbi, functionName: "close", args: [taskId] } as const;
  await pub.simulateContract(call);
  const gas = ((await pub.estimateContractGas(call)) * 13n) / 10n;
  const txHash = await wallet.writeContract({ ...call, gas });
  const r = await pub.waitForTransactionReceipt({ hash: txHash });
  if (r.status !== "success") throw new Error(`close reverted: ${txHash}`);
  return txHash;
}

export interface EscrowTaskState {
  owner: Address;
  agent: Address;
  gateway: Address;
  expiresAt: number;
  closed: boolean;
  budgetWei: bigint;
  perCallWei: bigint;
  spentWei: bigint;
}

/** The task as the contract sees it, or null when it does not exist. */
export async function readEscrowTask(net: QoreNetwork, escrow: Address, taskId: Hex): Promise<EscrowTaskState | null> {
  const pub = createPublicClient({ chain: evmChain(net), transport: http() });
  const [owner, agent, gateway, expiresAt, closed, budget, perCall, spent] = await pub.readContract({
    address: escrow,
    abi: taskEscrowAbi,
    functionName: "tasks",
    args: [taskId],
  });
  if (owner === "0x0000000000000000000000000000000000000000") return null;
  return { owner, agent, gateway, expiresAt: Number(expiresAt), closed, budgetWei: budget, perCallWei: perCall, spentWei: spent };
}

export interface GrantParams {
  /** The agent's qor1 address. */
  agent: string;
  capabilities: string[];
  maxCalls: number;
  /** Unix seconds. */
  expiresAt: number;
  /**
   * The task's root grant in PolicyManager (recordGrant). When set, the gateway checks it on
   * chain (authorizes) before every paid call and accepts the task's delegated child agents.
   */
  policyGrant?: string;
}

/** Send the gateway an ML-DSA-87 signed grant for one task. */
export async function sendGrant(
  net: QoreNetwork,
  owner: MessageSigner,
  gatewayUrl: string,
  taskId: string,
  grant: GrantParams,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const envelope = signEnvelope(owner, { chainId: net.chainId, to: "gateway", type: "grant", taskId, body: grant });
  const res = await fetchImpl(`${gatewayUrl}/v1/grants`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope),
  });
  if (res.ok) return { ok: true };
  const body = (await res.json().catch(() => ({}))) as { reason?: string };
  return { ok: false, reason: body.reason ?? `HTTP ${res.status}` };
}
