import { tmpdir } from "node:os";
import { join } from "node:path";
import { lazySandbox } from "@qorax/factory";
import type { Address } from "viem";
import {
  AGENT_ENV,
  GATEWAY_ENV,
  OWNER_ENV,
  accountFromEnv,
  agentKeyFromHex,
  chainKeyLookup,
  l2RollupAddress,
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
import { l2SequencerFromEnv, type MountedL2 } from "../../rollup/src/l2-mount.ts";
import { generatedFromChain } from "../../gateway/src/generated.ts";
import { factorySandbox } from "./factory.ts";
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
  /** The QoreAgent L2 sequencer, when L2_SEQUENCER=on (rebuilt from L1 on each cold start). */
  l2?: MountedL2;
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
  // The QoreAgent L2: the in-process gateway checks receipts of the in-process sequencer directly.
  const l2 = l2SequencerFromEnv({ net, owner, env });
  const rollup = l2RollupAddress(net, env);
  const x402 = x402FromEnv(net, gatewayAccount, {
    payTo: provider,
    env,
    l2:
      l2 && rollup
        ? {
            rollup,
            // Where outside payers reach this function's /api/l2 routes.
            sequencerUrl: env.L2_SEQUENCER_URL?.trim() || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}/api` : "/api"),
            evmChainId: net.evmChainId,
            sequencer: l2.gateway.sequencer,
            fetchReceipt: l2.gateway.fetchReceipt,
          }
        : env.L2_SEQUENCER_URL?.trim()
          ? undefined
          : false,
  });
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
    // Agent Factory tools (gen.*) published in CapabilityRegistry, sold over x402 under their
    // registry terms and run only in Vercel Sandbox; bundles come from DeliverableData.
    generated: generatedFromChain(net, gatewayAccount, { ...env, FACTORY_BUNDLE_DIR: env.FACTORY_BUNDLE_DIR?.trim() || join(tmpdir(), "qorax-factory-bundles") }, {
      sandbox: factorySandbox(lazySandbox({ env, vercelOidcToken: currentOidcToken }), env),
    }),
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
    ...(l2 ? { l2 } : {}),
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
