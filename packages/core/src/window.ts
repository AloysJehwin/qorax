import { closeEvmWindowMsg, openEvmWindowMsg, type UnifiedAccount } from "@qorechain/sdk";
import { evmWindowCost, evmWindowStatus, type EvmWindow } from "@qorechain/evm";
import type { QoreNetwork } from "./network.ts";
import { broadcastNative, type NativeTxResult } from "./tx.ts";

export type { EvmWindow };
export { classifyEvmWindowRejection } from "@qorechain/evm";

/** The bounds of an EVM authorisation window. */
export interface WindowBounds {
  /** How many blocks it stays open (1 to 17,280; a block count, not a duration). */
  blocks: number | bigint;
  /** How many EVM transactions it admits (1 to 1,000). */
  maxTxs: number | bigint;
  /** Total it may spend in uqor, value PLUS every transaction's maximum fee. Default: sized from the gas below. */
  maxValueUqor?: bigint;
  /** Only these 0x recipients; contract creation is refused. */
  allowedTargets?: string[];
  /** Only plain QOR transfers. */
  nativeOnly?: boolean;
  /** Gas per transaction used to size the default budget. */
  perTxGas?: bigint;
  /** Fee cap per gas used to size the default budget (wei). */
  maxFeePerGasWei?: bigint;
}

/** uqor a window needs so `maxTxs` transactions of `perTxGas` at `maxFeePerGasWei` fit, plus `valueWei` each. */
export function windowBudgetUqor(b: WindowBounds, valueWei = 0n): bigint {
  const perTx = evmWindowCost({
    value: valueWei,
    gas: b.perTxGas ?? 1_000_000n,
    maxFeePerGas: b.maxFeePerGasWei ?? 250_000_000_000n,
  });
  return perTx * BigInt(b.maxTxs);
}

/** Open a window, signed hybrid by the account itself. Advances the account's EVM nonce. */
export async function openWindow(net: QoreNetwork, acc: UnifiedAccount, b: WindowBounds): Promise<NativeTxResult> {
  const msg = openEvmWindowMsg({
    sender: acc.cosmos,
    blocks: BigInt(b.blocks),
    maxTxs: BigInt(b.maxTxs),
    maxValue: b.maxValueUqor ?? windowBudgetUqor(b),
    ...(b.nativeOnly ? { nativeOnly: true } : {}),
    ...(b.allowedTargets?.length ? { allowedTargets: b.allowedTargets } : {}),
  });
  return broadcastNative(net, acc, [msg], { memo: "qorax: open scoped EVM window" });
}

/** Close the account's window now. */
export async function closeWindow(net: QoreNetwork, acc: UnifiedAccount): Promise<NativeTxResult> {
  return broadcastNative(net, acc, [closeEvmWindowMsg(acc.cosmos)], { memo: "qorax: close EVM window" });
}

export const windowStatus = (net: QoreNetwork, address: string): Promise<EvmWindow> =>
  evmWindowStatus({ rest: net.rest, address });
