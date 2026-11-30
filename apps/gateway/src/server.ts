import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import type { Address } from "viem";
import { GATEWAY_ENV, accountFromEnv, chainKeyLookup, loadEnv, qoreNetwork } from "@qorax/core";
import { createGateway } from "./app.ts";
import { MODEL, claudeCaller } from "./model.ts";

loadEnv(resolve(import.meta.dirname, "../.env"));
const net = qoreNetwork();

const upstreamApiKey = process.env.UPSTREAM_API_KEY?.trim();
if (!upstreamApiKey || !process.env.GATEWAY_MNEMONIC?.trim()) {
  console.error("apps/gateway/.env is missing GATEWAY_MNEMONIC or UPSTREAM_API_KEY. Run: pnpm keys:gateway");
  process.exit(1);
}
const signer = await accountFromEnv(GATEWAY_ENV);
const addr = (v?: string) => (v && /^0x[0-9a-fA-F]{40}$/.test(v.trim()) ? (v.trim() as Address) : undefined);

const { app } = createGateway({
  chainId: net.chainId,
  evmChainId: net.evmChainId,
  signer,
  publicKeyOf: chainKeyLookup(net),
  upstreamApiKey,
  ownerAddress: process.env.OWNER_ADDRESS?.trim() || undefined,
  escrowAddress: addr(process.env.ESCROW_ADDRESS),
  providerAddress: addr(process.env.PROVIDER_ADDRESS),
  callModel: claudeCaller(process.env.ANTHROPIC_API_KEY?.trim()),
  modelApiKey: process.env.ANTHROPIC_API_KEY?.trim() || undefined,
  tavilyApiKey: process.env.TAVILY_API_KEY?.trim() || undefined,
});

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, () => {
  console.log(`Qorax gateway on http://localhost:${port}  (${net.name})`);
  console.log(`gateway account ${signer.evm}  (${signer.cosmos})`);
  console.log(process.env.TAVILY_API_KEY?.trim() ? "research: live web search (Tavily)" : "research: sample data (no TAVILY_API_KEY)");
  console.log(process.env.ANTHROPIC_API_KEY?.trim() ? `model ${MODEL} via the gateway's key` : "model off (no ANTHROPIC_API_KEY): the agent uses its scripted plan");
  if (!process.env.ESCROW_ADDRESS || !process.env.PROVIDER_ADDRESS) console.log("receipts off: set ESCROW_ADDRESS and PROVIDER_ADDRESS to sign them");
});
