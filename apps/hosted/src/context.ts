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
import { loadCredentials } from "../../gateway/src/credentials.ts";
import { claudeCaller } from "../../gateway/src/model.ts";
import { x402FromEnv, type X402Setup } from "../../gateway/src/x402-config.ts";
import { policyReader, sandboxedDataAnalyze } from "../../gateway/src/team-deps.ts";
import { currentOidcToken } from "./oidc.ts";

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
  /** Pay per call (POST /api/x402/<id> and /x402/<id>): terms from CapabilityRegistry, receipts for ReceiptRegistry. */
  x402?: Omit<X402Setup, "config">;
  /** Which isolated runtime serves data.analyze here, or why none does. */
  dataAnalyzeNote?: string;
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
  // Provider keys: VAULT_SEALED (base64 of the sealed file) + VAULT_KEY, or the raw variables as a fallback.
  const { vault, warnings } = loadCredentials(env);
  for (const w of warnings) console.warn(`WARNING ${w}`);
  if (!vault.coversCapability("docs.outline")) throw new Error("the hosted backend is missing VAULT_SEALED and VAULT_KEY (or UPSTREAM_API_KEY)");
  const callModel = claudeCaller(vault);
  const x402 = x402FromEnv(net, gatewayAccount, { payTo: provider, env });
  // The agent team: PolicyManager reads, and data.analyze in Vercel Sandbox (each request's
  // OIDC token, through oidc.ts) or, run locally, Docker. Never unsandboxed.
  const analyze = await sandboxedDataAnalyze(env, currentOidcToken);

  const { app } = createGateway({
    chainId: net.chainId,
    evmChainId: net.evmChainId,
    signer: gatewayAccount,
    publicKeyOf: chainKeyLookup(net),
    credentials: vault,
    ownerAddress: owner.cosmos,
    escrowAddress: escrow,
    providerAddress: provider,
    callModel,
    x402: x402.config,
    policy: policyReader(net, env),
    dataAnalyze: analyze.capability,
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
    modelEnabled: Boolean(callModel),
    accessCode: env.CONTROL_ACCESS_CODE?.trim() || undefined,
    x402: { registry: x402.registry, receipts: x402.receipts, summary: x402.summary },
    dataAnalyzeNote: analyze.note,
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
