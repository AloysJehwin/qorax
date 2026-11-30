import { StargateClient } from "@cosmjs/stargate";
import { EthNativeSigner, type UnifiedAccount } from "@qorechain/sdk";
import type { QoreNetwork } from "./network.ts";

export type NativeMessages = Parameters<EthNativeSigner["sign"]>[0]["messages"];

export interface NativeTxResult {
  transactionHash: string;
  code: number;
  height?: number;
  rawLog?: string;
}

/** account_number and sequence over REST. Throws for an account the chain has never seen. */
export async function accountSequence(net: QoreNetwork, address: string): Promise<{ accountNumber: bigint; sequence: bigint }> {
  const res = await fetch(`${net.rest}/cosmos/auth/v1beta1/accounts/${address}`);
  if (res.status === 404) throw new Error(`${address} does not exist on chain yet: send it some test QOR first (faucet).`);
  if (!res.ok) throw new Error(`account query failed: HTTP ${res.status}`);
  const body = (await res.json()) as { account?: Record<string, unknown> };
  const acc = (body.account?.base_account ?? body.account ?? {}) as Record<string, string>;
  return { accountNumber: BigInt(acc.account_number ?? "0"), sequence: BigInt(acc.sequence ?? "0") };
}

/**
 * Sign a native-lane transaction with the account's keys and broadcast it.
 * "hybrid" (secp256k1 + ML-DSA-87) is the norm; "classical" is accepted by the chain
 * only for the one-time ML-DSA-87 key registration.
 */
export async function broadcastNative(
  net: QoreNetwork,
  acc: UnifiedAccount,
  messages: NativeMessages,
  opts: { memo?: string; mode?: "hybrid" | "classical"; gas?: number } = {},
): Promise<NativeTxResult> {
  const { accountNumber, sequence } = await accountSequence(net, acc.cosmos);
  const gas = opts.gas ?? 800_000;
  const fee = { amount: [{ denom: "uqor", amount: String(Math.ceil(gas * 0.15)) }], gas: String(gas) };
  const signer = new EthNativeSigner(acc, { signMode: opts.mode ?? "hybrid", rest: net.rest });
  const transport = await StargateClient.connect(net.rpc);
  try {
    return await signer.signAndBroadcast(transport, {
      chainId: net.chainId,
      accountNumber,
      sequence,
      fee,
      memo: opts.memo,
      messages,
    });
  } finally {
    transport.disconnect();
  }
}

export interface TxEvent {
  type: string;
  attributes: { key: string; value: string }[];
}

export interface TxLookup {
  code: number;
  rawLog: string;
  events: TxEvent[];
  /** The chain's own pqc_hybrid_verify event reported "verified". */
  hybridVerified: boolean;
}

/** Poll REST until the chain has indexed the transaction. */
export async function waitForTx(net: QoreNetwork, hash: string, tries = 20, delayMs = 3000): Promise<TxLookup | null> {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(`${net.rest}/cosmos/tx/v1beta1/txs/${hash}`);
    if (res.ok) {
      const body = (await res.json()) as { tx_response: { code: number; raw_log: string; events: TxEvent[] } };
      const r = body.tx_response;
      const hybridVerified = r.events
        .filter((e) => e.type === "pqc_hybrid_verify")
        .some((e) => e.attributes.some((a) => a.key === "status" && a.value === "verified"));
      return { code: r.code, rawLog: r.raw_log, events: r.events, hybridVerified };
    }
    await new Promise((s) => setTimeout(s, delayMs));
  }
  return null;
}
