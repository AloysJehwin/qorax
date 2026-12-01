/**
 * The pay-per-call configuration shared by the local gateway (server.ts) and the hosted
 * function (apps/hosted): terms from CapabilityRegistry, receipts queued for ReceiptRegistry.
 *
 *   X402_TERMS=local          use the local price list instead of CapabilityRegistry
 *   X402_MIN_CONFIRMATIONS    confirmations a payment needs (default 1)
 *   X402_MAX_PAYMENT_AGE      oldest payment accepted, seconds (default 900)
 *   *_REGISTRY_ADDRESS        override the built-in registry addresses (packages/core)
 */
import type { Address, Hex } from "viem";
import { X402ReceiptBook, registryAddresses, registryClient, type MessageSigner, type QoreNetwork, type RegistryClient } from "@qorax/core";
import { viemChainReader, type X402ChainReader, type X402Config } from "./x402.ts";

const positiveInt = (v: string | undefined, d: number) => (v && /^\d+$/.test(v.trim()) && Number(v) > 0 ? Number(v) : d);

export interface X402Setup {
  config: X402Config;
  /** Present when the terms come from the chain. */
  registry?: RegistryClient;
  receipts?: X402ReceiptBook;
  /** One line for the start-up log. */
  summary: string;
}

export function x402FromEnv(
  net: QoreNetwork,
  signer: MessageSigner & { evm: string },
  o: { payTo?: Address; env?: NodeJS.ProcessEnv; chain?: X402ChainReader; registry?: RegistryClient } = {},
): X402Setup {
  const env = o.env ?? process.env;
  const base: X402Config = {
    payTo: o.payTo,
    chain: o.chain ?? viemChainReader(net),
    minConfirmations: positiveInt(env.X402_MIN_CONFIRMATIONS, 1),
    maxPaymentAgeSeconds: positiveInt(env.X402_MAX_PAYMENT_AGE, 900),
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
