import type { Address } from "viem";
import {
  AGENT_ENV,
  GATEWAY_ENV,
  OWNER_ENV,
  accountFromEnv,
  agentKeyFromHex,
  chainKeyLookup,
  qoreNetwork,
  type AgentKey,
  type QoreNetwork,
  type UnifiedAccount,
} from "@qorax/core";
import { createGateway } from "../../gateway/src/app.ts";
import { claudeCaller } from "../../gateway/src/model.ts";

/**
 * Everything one function instance needs, built once per cold start from environment
 * variables. Online, the three roles share this function; locally they are separate
 * processes (see apps/control). Each role still signs with its own keys.
 */
export interface HostedContext {
  net: QoreNetwork;
  owner: UnifiedAccount;
  agent: UnifiedAccount;
  agentKey: AgentKey;
  gatewayAccount: UnifiedAccount;
  escrow: Address;
  provider: Address;
  /** Base URL the in-process gateway answers on (never leaves the function). */
  gatewayUrl: string;
  /** fetch bound to the in-process gateway app. */
  gatewayFetch: typeof fetch;
  modelEnabled: boolean;
  accessCode?: string;
}

const need = (env: NodeJS.ProcessEnv, k: string): string => {
  const v = env[k]?.trim();
  if (!v) throw new Error(`the hosted backend is missing ${k}`);
  return v;
};

export async function buildContext(env: NodeJS.ProcessEnv = process.env): Promise<HostedContext> {
  const net = qoreNetwork(env);
  const [owner, agent, gatewayAccount] = await Promise.all([
    accountFromEnv(OWNER_ENV, env),
    accountFromEnv(AGENT_ENV, env),
    accountFromEnv(GATEWAY_ENV, env),
  ]);
  const escrow = need(env, "ESCROW_ADDRESS") as Address;
  const provider = need(env, "PROVIDER_ADDRESS") as Address;
  const modelKey = env.ANTHROPIC_API_KEY?.trim() || undefined;

  const { app } = createGateway({
    chainId: net.chainId,
    evmChainId: net.evmChainId,
    signer: gatewayAccount,
    publicKeyOf: chainKeyLookup(net),
    upstreamApiKey: need(env, "UPSTREAM_API_KEY"),
    ownerAddress: owner.cosmos,
    escrowAddress: escrow,
    providerAddress: provider,
    callModel: claudeCaller(modelKey),
    modelApiKey: modelKey,
    tavilyApiKey: env.TAVILY_API_KEY?.trim() || undefined,
  });
  const gatewayFetch = ((input: string | URL | Request, init?: RequestInit) => app.request(input, init)) as typeof fetch;

  return {
    net,
    owner,
    agent,
    agentKey: agentKeyFromHex(need(env, "AGENT_ED25519_KEY")),
    gatewayAccount,
    escrow,
    provider,
    gatewayUrl: "http://gateway.internal",
    gatewayFetch,
    modelEnabled: Boolean(modelKey),
    accessCode: env.CONTROL_ACCESS_CODE?.trim() || undefined,
  };
}

let cached: Promise<HostedContext> | undefined;
/** One context per function instance; a failed build is retried on the next request. */
export function context(): Promise<HostedContext> {
  cached ??= buildContext().catch((e: unknown) => {
    cached = undefined;
    throw e;
  });
  return cached;
}
