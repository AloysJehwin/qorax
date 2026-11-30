import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { classifyEvmWindowRejection, evmChain, taskEscrowAbi, type QoreNetwork, type UnifiedAccount } from "@qorax/core";
import type { SignedReceipt } from "./gateway-client.ts";

export type Settlement = { ok: true; txHash: Hex; gasUsed: bigint } | { ok: false; reason: string };

export function revertReason(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.reason ?? r.shortMessage;
    const w = classifyEvmWindowRejection(e);
    if (w) return `EVM window: ${w} (run: pnpm agent window)`;
    return e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * TaskEscrow.charge with a gateway receipt, from the agent's own account through its
 * scoped window. Simulated first, so a refusal shows its reason and costs nothing; the
 * gas limit comes from an estimate because the chain bills at least half of it.
 */
export async function settleReceipt(net: QoreNetwork, agent: UnifiedAccount, escrow: Address, r: SignedReceipt): Promise<Settlement> {
  const chain = evmChain(net);
  const wallet = createWalletClient({ account: privateKeyToAccount(agent.privateKey as Hex), chain, transport: http() });
  const pub = createPublicClient({ chain, transport: http() });
  const call = {
    account: wallet.account,
    address: escrow,
    abi: taskEscrowAbi,
    functionName: "charge",
    args: [r.taskId, r.receiptId, r.provider, BigInt(r.amountWei), r.resultHash, r.signature],
  } as const;
  try {
    await pub.simulateContract(call);
    const gas = ((await pub.estimateContractGas(call)) * 13n) / 10n;
    const hash = await wallet.writeContract({ ...call, gas });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    return receipt.status === "success" ? { ok: true, txHash: hash, gasUsed: receipt.gasUsed } : { ok: false, reason: `reverted: ${hash}` };
  } catch (e) {
    return { ok: false, reason: revertReason(e) };
  }
}
