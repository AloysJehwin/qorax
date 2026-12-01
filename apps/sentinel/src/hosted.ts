/**
 * The Sentinel routes for the hosted function (apps/hosted): GET /api/sentinel and POST
 * /api/security/revoke-grant (behind the console's access code, like every hosted POST).
 * Stateless chain reads with a per-instance cache; the gateway audit is the in-process
 * gateway's, so it covers only what this function instance served.
 */
import type { Address } from "viem";
import type { QoreNetwork, UnifiedAccount } from "@qorax/core";
import { ownerGrantRevoker, securityRoutes, sentinelService } from "./endpoint.ts";
import { gatewayAuditSource } from "./scan.ts";

export interface HostedSentinelContext {
  net: QoreNetwork;
  escrow: Address;
  provider: Address;
  owner: UnifiedAccount;
  agent: UnifiedAccount;
  gatewayAccount: UnifiedAccount;
  gatewayUrl: string;
  gatewayFetch: typeof fetch;
}

export function hostedSecurityRoutes(getContext: () => Promise<HostedSentinelContext>) {
  const service = sentinelService(
    async () => {
      const ctx = await getContext();
      return {
        net: ctx.net,
        escrow: ctx.escrow,
        provider: ctx.provider,
        accounts: { owner: ctx.owner.evm, agent: ctx.agent.evm, gateway: ctx.gatewayAccount.evm },
        gatewayEvents: gatewayAuditSource(ctx.gatewayUrl, ctx.gatewayFetch, "in-process gateway (this function instance only)"),
        maxChunks: 30,
        maxSignatureChecks: 12,
      };
    },
    { ttlMs: 120_000, minFreshMs: 60_000 },
  );
  return securityRoutes({
    service,
    revokeGrant: async (h) => {
      const ctx = await getContext();
      return ownerGrantRevoker(ctx.net, ctx.owner)(h);
    },
  });
}
