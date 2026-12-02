/**
 * The Liquidity Guardian in the hosted function (docs/guardian.md): the same routes as the
 * local control API under /api/guardian. A session runs inside its POST request (at most
 * about 4 minutes; maxDuration is 300 s) against the in-process gateway and, with
 * L2_SEQUENCER=on, the in-process sequencer, whose batch is posted before the stream ends.
 * History is this instance's memory plus what the chain can rebuild (vault trades, oracle pushes).
 */
import { getAddress } from "viem";
import { defiClient, DEFAULT_SEQUENCER_URL } from "@qorax/core";
import {
  GuardianHistory,
  GuardianViews,
  guardianMcpSource,
  guardianProposalKey,
  guardianRoutes,
  liveGuardianPorts,
  sessionDefaultsFromEnv,
  type GuardianApiDeps,
  type GuardianMcpSource,
  type Hex,
} from "@qorax/guardian";
import type { HostedContext } from "./context.ts";

/** Minutes one hosted request may run a session (the function's maxDuration is 300 s). */
export const HOSTED_MAX_MINUTES = 4;

let cached: { ctx: HostedContext; deps: GuardianApiDeps & { history: GuardianHistory } } | undefined;

export function hostedGuardianDeps(ctx: HostedContext, env: NodeJS.ProcessEnv = process.env): GuardianApiDeps & { history: GuardianHistory } {
  if (cached?.ctx === ctx) return cached.deps;
  const history = new GuardianHistory();
  const views = new GuardianViews(defiClient(ctx.net), getAddress(ctx.owner.evm), (v, since) => history.dataSpentWei(v, since));
  const l2 = ctx.l2;
  const sequencerFetch = l2
    ? (((input: string | URL | Request, init?: RequestInit) =>
        l2.handler(new Request(input, init)).then((r) => r ?? new Response(JSON.stringify({ error: "not found" }), { status: 404 }))) as typeof fetch)
    : undefined;
  const deps: GuardianApiDeps & { history: GuardianHistory } = {
    mode: "hosted",
    views,
    history,
    agentEvm: getAddress(ctx.agent.evm) as Hex,
    maxMinutes: HOSTED_MAX_MINUTES,
    sessionDefaults: { probe: "simulate", riskEvery: 6, ...sessionDefaultsFromEnv(env) },
    proposalKey: guardianProposalKey(ctx.owner.privateKey),
    ports: async (vault) =>
      liveGuardianPorts({
        net: ctx.net,
        owner: ctx.owner,
        agent: ctx.agent,
        ...(env.QORE_MNEMONIC?.trim() ? { ownerMnemonic: env.QORE_MNEMONIC.trim() } : {}),
        ...(env.OWNER_MLKEM_PUBLIC_KEY?.trim() ? { ownerKemPublicKey: env.OWNER_MLKEM_PUBLIC_KEY.trim() } : {}),
        gatewayUrl: ctx.gatewayUrl,
        gatewayFetch: ctx.gatewayFetch,
        gatewayEvm: getAddress(ctx.gatewayAccount.evm),
        provider: ctx.provider,
        escrow: ctx.escrow,
        // The in-process sequencer (L2_SEQUENCER=on), else an outside one.
        sequencerUrl: l2 ? "http://l2.internal" : env.L2_SEQUENCER_URL?.trim() || DEFAULT_SEQUENCER_URL,
        ...(sequencerFetch ? { sequencerFetch } : {}),
        ...(l2 ? { flush: async () => void (await l2.seq.flush()) } : {}),
        ...(vault ? { vault } : {}),
      }),
    // A receipt must never outlive the function instance unposted.
    ...(l2 ? { afterSession: async () => void (await l2.seq.flush()) } : {}),
  };
  cached = { ctx, deps };
  return deps;
}

export function hostedGuardianMcp(ctx: HostedContext, consoleBase: string): GuardianMcpSource {
  const d = hostedGuardianDeps(ctx);
  return guardianMcpSource({ views: d.views, history: d.history, proposalKey: d.proposalKey!, approvalUrl: (token) => `${consoleBase}/#mandate-proposal=${token}` });
}

export const hostedGuardianRoutes = (getContext: () => Promise<HostedContext>) => guardianRoutes(async () => hostedGuardianDeps(await getContext()));
