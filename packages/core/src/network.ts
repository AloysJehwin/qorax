import { defineChain, type Chain } from "viem";

/** A QoreChain network and its public endpoints. */
export interface QoreNetwork {
  name: "testnet" | "mainnet";
  /** Cosmos chain id. */
  chainId: string;
  evmChainId: number;
  rest: string;
  rpc: string;
  evmRpc: string;
  explorer: string;
}

const NETWORKS: Record<QoreNetwork["name"], QoreNetwork> = {
  testnet: {
    name: "testnet",
    chainId: "qorechain-diana",
    evmChainId: 9800,
    rest: "https://api-testnet.qore.host",
    rpc: "https://rpc-testnet.qore.host",
    evmRpc: "https://evm-testnet.qore.host",
    explorer: "https://explore.qore.network",
  },
  mainnet: {
    name: "mainnet",
    chainId: "qorechain-vladi",
    evmChainId: 9801,
    rest: "https://api.qore.host",
    rpc: "https://rpc.qore.host",
    evmRpc: "https://evm.qore.host",
    explorer: "https://explore.qore.network",
  },
};

/** The network named by QORE_NETWORK (default testnet), with any endpoint overrides applied. */
export function qoreNetwork(env: NodeJS.ProcessEnv = process.env): QoreNetwork {
  const name = (env.QORE_NETWORK?.trim() || "testnet") as QoreNetwork["name"];
  const base = NETWORKS[name];
  if (!base) throw new Error(`QORE_NETWORK must be "testnet" or "mainnet", got "${name}"`);
  return {
    ...base,
    rest: env.QORE_REST_URL?.trim() || base.rest,
    rpc: env.QORE_RPC_URL?.trim() || base.rpc,
    evmRpc: env.QORE_EVM_RPC_URL?.trim() || base.evmRpc,
  };
}

/** Refuse to continue on mainnet: this project only moves test funds. */
export function assertTestnet(net: QoreNetwork): void {
  if (net.name !== "testnet") throw new Error("Refusing to run on mainnet: Qorax is a testnet demo.");
}

/** viem chain definition for the network's EVM lane (18-decimal QOR). */
export function evmChain(net: QoreNetwork): Chain {
  return defineChain({
    id: net.evmChainId,
    name: net.name === "testnet" ? "QoreChain Testnet" : "QoreChain",
    nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
    rpcUrls: { default: { http: [net.evmRpc] } },
    blockExplorers: { default: { name: "QoreChain Explorer", url: net.explorer } },
  });
}

export const txUrl = (net: QoreNetwork, hash: string): string => `${net.explorer}/tx/${hash}`;
