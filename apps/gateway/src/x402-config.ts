/**
 * The pay-per-call configuration shared by the local gateway (server.ts) and the hosted
 * function (apps/hosted): terms from CapabilityRegistry, receipts queued for ReceiptRegistry.
 *
 *   X402_TERMS=local          use the local price list instead of CapabilityRegistry
 *   X402_MIN_CONFIRMATIONS    confirmations a payment needs (default 1)
 *   X402_MAX_PAYMENT_AGE      oldest payment accepted, seconds (default 900)
 *   *_REGISTRY_ADDRESS        override the built-in registry addresses (packages/core)
 *   X402_L2=off               do not offer "qorechain-l2" (the QoreAgent L2) next to L1
 *   L2_SEQUENCER_URL          where payers pay on L2 (default http://127.0.0.1:8790)
 *   L2_ROLLUP_ADDRESS         override the built-in AgentRollup address
 *   X402_L2_MAX_RECEIPT_AGE   oldest L2 receipt accepted, seconds (default 300)
 */
import type { Address, Hex } from "viem";
import {
  DEFAULT_SEQUENCER_URL,
  L2_ENV,
  X402ReceiptBook,
  l2RollupAddress,
  registryAddresses,
  registryClient,
  type MessageSigner,
  type QoreNetwork,
  type RegistryClient,
} from "@qorax/core";
import { viemChainReader, type X402ChainReader, type X402Config } from "./x402.ts";
import { bondedSequencer, type L2PaymentConfig } from "./x402-l2.ts";

const positiveInt = (v: string | undefined, d: number) => (v && /^\d+$/.test(v.trim()) && Number(v) > 0 ? Number(v) : d);

export interface X402Setup {
  config: X402Config;
  /** Present when the terms come from the chain. */
  registry?: RegistryClient;
  receipts?: X402ReceiptBook;
  /** One line for the start-up log. */
  summary: string;
}

/**
 * The "qorechain-l2" offer: on by default where AgentRollup is deployed (built-in testnet
 * address, or L2_ROLLUP_ADDRESS); payers pay at L2_SEQUENCER_URL (default the local
 * sequencer). X402_L2=off turns it off.
 */
export function l2FromEnv(net: QoreNetwork, env: NodeJS.ProcessEnv = process.env): L2PaymentConfig | undefined {
  if (/^(off|0|false)$/i.test(env.X402_L2?.trim() ?? "")) return undefined;
  const rollup = l2RollupAddress(net, env);
  if (!rollup) return undefined;
  const sequencerUrl = env[L2_ENV.sequencerUrl]?.trim() || DEFAULT_SEQUENCER_URL;
  return {
    rollup,
    sequencerUrl,
    evmChainId: net.evmChainId,
    maxReceiptAgeSeconds: positiveInt(env.X402_L2_MAX_RECEIPT_AGE, 300),
    sequencer: bondedSequencer(net, rollup, sequencerUrl),
  };
}

export function x402FromEnv(
  net: QoreNetwork,
  signer: MessageSigner & { evm: string },
  o: { payTo?: Address; env?: NodeJS.ProcessEnv; chain?: X402ChainReader; registry?: RegistryClient; l2?: L2PaymentConfig | false } = {},
): X402Setup {
  const env = o.env ?? process.env;
  const l2 = o.l2 === undefined ? l2FromEnv(net, env) : o.l2 || undefined;
  const base: X402Config = {
    payTo: o.payTo,
    chain: o.chain ?? viemChainReader(net),
    minConfirmations: positiveInt(env.X402_MIN_CONFIRMATIONS, 1),
    maxPaymentAgeSeconds: positiveInt(env.X402_MAX_PAYMENT_AGE, 900),
    ...(l2 ? { l2 } : {}),
  };
  if (/^local$/i.test(env.X402_TERMS?.trim() ?? "")) {
    return { config: base, summary: "x402 terms from the local price list (X402_TERMS=local)" };
  }
  let registry: RegistryClient | undefined;
  try {
    registry = o.registry ?? registryClient(net, registryAddresses(net, env));
  } catch (e) {
    return { config: base, summary: `x402 terms from the local price list: no registry on ${net.name} (${(e as Error).message})` };
  }
  const reg = registry;
  const isReceiptAnchored = async (id: Hex) => (await reg.getReceiptAnchor(id)) !== null;
  const receipts = new X402ReceiptBook({ signer, evmChainId: net.evmChainId, receiptRegistry: reg.addresses.receiptRegistry, isAnchored: isReceiptAnchored });
  return {
    config: { ...base, registry: reg, providerId: signer.cosmos, receipts, isReceiptAnchored },
    registry: reg,
    receipts,
    summary: `x402 terms from CapabilityRegistry ${reg.addresses.capabilityRegistry}; receipts queued for ReceiptRegistry ${reg.addresses.receiptRegistry}`,
  };
}
