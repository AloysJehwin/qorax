import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import type { Address } from "viem";
import { GATEWAY_ENV, accountFromEnv, chainKeyLookup, loadEnv, qoreNetwork } from "@qorax/core";
import { createGateway } from "./app.ts";
import { loadCredentials } from "./credentials.ts";
import { generatedFromChain } from "./generated.ts";
import { MODEL, claudeCaller } from "./model.ts";
import { TAVILY_SEARCH_URL } from "./research.ts";
import { policyReader, sandboxedDataAnalyze } from "./team-deps.ts";
import { x402FromEnv } from "./x402-config.ts";

const appDir = resolve(import.meta.dirname, "..");
loadEnv(resolve(appDir, ".env"));
const net = qoreNetwork();

if (!process.env.GATEWAY_MNEMONIC?.trim()) {
  console.error("apps/gateway/.env is missing GATEWAY_MNEMONIC. Run: pnpm keys:gateway");
  process.exit(1);
}
// Provider keys: the sealed vault (VAULT_SEALED + VAULT_KEY), or the raw variables as a fallback.
const { vault, source, warnings } = loadCredentials(process.env, appDir);
for (const w of warnings) console.warn(`WARNING ${w}`);
if (!vault.coversCapability("docs.outline")) {
  console.error("No provider credential for docs.outline: run pnpm vault init && pnpm vault migrate (or set UPSTREAM_API_KEY; pnpm keys:gateway)");
  process.exit(1);
}
const signer = await accountFromEnv(GATEWAY_ENV);
const addr = (v?: string) => (v && /^0x[0-9a-fA-F]{40}$/.test(v.trim()) ? (v.trim() as Address) : undefined);
const providerAddress = addr(process.env.PROVIDER_ADDRESS);
const callModel = claudeCaller(vault);
// Pay per call: terms from CapabilityRegistry (built-in testnet addresses), receipts for ReceiptRegistry.
const x402 = x402FromEnv(net, signer, { payTo: providerAddress });
// The agent team: PolicyManager grants on chain, and data.analyze in the isolated runtime.
const policy = policyReader(net);
const analyze = await sandboxedDataAnalyze(process.env);

const { app } = createGateway({
  chainId: net.chainId,
  evmChainId: net.evmChainId,
  signer,
  publicKeyOf: chainKeyLookup(net),
  credentials: vault,
  ownerAddress: process.env.OWNER_ADDRESS?.trim() || undefined,
  escrowAddress: addr(process.env.ESCROW_ADDRESS),
  providerAddress,
  callModel,
  x402: x402.config,
  generated: generatedFromChain(net, signer),
  policy,
  requirePolicyGrant: process.env.REQUIRE_POLICY_GRANT?.trim() === "1",
  dataAnalyze: analyze.capability,
});

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, () => {
  console.log(`Qorax gateway on http://localhost:${port}  (${net.name})`);
  console.log(`gateway account ${signer.evm}  (${signer.cosmos})`);
  const sealed = Object.values(vault.sources()).filter((s) => s === "sealed").length;
  console.log(`credentials: ${vault.list().length} (${source === "vault" ? "all sealed in the vault" : `${sealed} sealed, the rest from raw env variables`})`);
  console.log(vault.covers("research.competitors", TAVILY_SEARCH_URL) ? "research: live web search (Tavily)" : "research: sample data (no Tavily credential)");
  console.log(callModel ? `model ${MODEL} via the gateway's key` : "model off (no Anthropic credential): the agent uses its scripted plan");
  if (!process.env.ESCROW_ADDRESS || !providerAddress) console.log("receipts off: set ESCROW_ADDRESS and PROVIDER_ADDRESS to sign them");
  console.log(x402.registry || providerAddress ? `x402: POST /x402/<capability>; ${x402.summary}` : "x402 off: set PROVIDER_ADDRESS or use the registry");
  console.log(policy ? "grants: PolicyManager checked on chain for tasks that name one; child agents admitted by key commitment" : "grants: no PolicyManager on this network (envelope grants only)");
  console.log(analyze.note);
});
