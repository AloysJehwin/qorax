/**
 * Qore Connect (MCP) in the hosted function: /api/mcp over stateless Streamable HTTP.
 * A run happens inside the run_task request (like POST /api/tasks), streaming MCP
 * progress notifications; Vercel's maxDuration (300 s) bounds it. With no store, task
 * state is read back from the chain; with BLOB_READ_WRITE_TOKEN, an encrypted Vercel Blob
 * store keeps approvals and results.
 */
import type { Hex } from "viem";
import { chainKeyLookup, closeEscrowTask, openWindow, qorToUqor, txUrl } from "@qorax/core";
import {
  catalogFromEnv,
  connectRoutes,
  createConnect,
  deliverableVerifier,
  gatewayCatalog,
  proposalSealKey,
  viemChainReader,
  type Connect,
  type RunOutcome,
  type TaskRunner,
} from "@qorax/mcp";
import { storeFromEnv } from "@qorax/store";
import { CAPABILITIES } from "../../gateway/src/capabilities.ts";
import { validateTask } from "../../control/src/app.ts";
import { hostedGuardianMcp } from "./guardian.ts";
import type { HostedContext } from "./context.ts";
import { hostedDeliverableImpl } from "./deliverables.ts";
import { runHostedTask } from "./run-task.ts";

export function consoleBase(env: NodeJS.ProcessEnv): string {
  const explicit = env.CONSOLE_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, "");
  const prod = env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  return prod ? `https://${prod}` : "https://qorax-navy.vercel.app";
}

export function hostedConnect(ctx: HostedContext, env: NodeJS.ProcessEnv = process.env): Connect {
  const ownerSecret = Buffer.from(ctx.owner.privateKey.replace(/^0x/, ""), "hex");
  const unavailable = (id: string) => (id === "model.claude" && !ctx.modelEnabled ? "no ANTHROPIC_API_KEY on this deployment; the agent uses its scripted plan" : undefined);
  const fallback = gatewayCatalog(() => CAPABILITIES, { providerId: `qorax-gateway:${ctx.gatewayAccount.cosmos}`, unavailable });
  // The on-chain CapabilityRegistry by default; the gateway's own list if the chain can't be read.
  const known = new Map(CAPABILITIES.map((c) => [c.id, c]));
  const { catalog, note } = catalogFromEnv(env, fallback, undefined, {
    net: ctx.net,
    unavailable,
    describe: (id) => known.get(id),
    providerId: ctx.gatewayAccount.cosmos,
  });
  const base = consoleBase(env);

  const runner: TaskRunner = {
    async run(input, taskId, onStep) {
      const out: RunOutcome = { status: "running", steps: [], settlements: [] };
      let meta: { deckTitle: string; slides: number; mode: string } | undefined;
      let files: { report: string; pptxBase64: string } | undefined;
      await runHostedTask(
        ctx,
        input,
        (e) => {
          if (e.type === "step") {
            out.steps.push(e.step);
            onStep(e.step);
          } else if (e.type === "patch") {
            if (e.patch.settlements) out.settlements = e.patch.settlements;
            if (e.patch.error) out.error = e.patch.error;
            if (e.patch.status === "done" || e.patch.status === "failed") out.status = e.patch.status;
            if (e.patch.deliverables) meta = e.patch.deliverables;
          } else if (e.type === "files") {
            files = { report: e.report, pptxBase64: e.pptxBase64 };
          } else if (e.type === "deliverable" && !out.deliverable) {
            // Sealed delivery: the first token minted for this run (the report).
            out.deliverable = { tokenId: e.deliverable.tokenId, sealedHash: e.deliverable.sealedHash, uri: e.deliverable.uri };
          }
        },
        { taskId },
      );
      if (meta) out.deliverables = { ...meta, ...(files ? { report: files.report, pptxBase64: files.pptxBase64 } : {}) };
      return out;
    },
  };

  return createConnect({
    mode: "hosted",
    net: ctx.net,
    escrow: ctx.escrow,
    provider: ctx.provider,
    owner: { cosmos: ctx.owner.cosmos, evm: ctx.owner.evm },
    ownerSigner: ctx.owner,
    sealKey: proposalSealKey(ownerSecret),
    catalog,
    catalogNote: note,
    store: storeFromEnv(env, { secret: ownerSecret }),
    chain: viemChainReader(ctx.net, ctx.escrow),
    publicKeyOf: chainKeyLookup(ctx.net),
    validateTask,
    approvalUrl: (token) => `${base}/#approve=${token}`,
    runner,
    async closeTask(taskId: Hex) {
      const w = await openWindow(ctx.net, ctx.owner, { blocks: 300, maxTxs: 1, allowedTargets: [ctx.escrow], maxValueUqor: qorToUqor("0.5") });
      if (w.code !== 0) throw new Error(`the chain refused the owner's window: ${w.rawLog}`);
      return { url: txUrl(ctx.net, await closeEscrowTask(ctx.net, ctx.owner, ctx.escrow, taskId)) };
    },
    deliverables: deliverableVerifier(ctx.net, env, hostedDeliverableImpl(ctx, env)),
    guardian: hostedGuardianMcp(ctx, base),
  });
}

/**
 * /api/mcp accepts MCP_ACCESS_CODE when set (so AI clients never hold the console's
 * code, which is what approves), else the console's CONTROL_ACCESS_CODE.
 */
export function hostedConnectRoutes(getContext: () => Promise<HostedContext>, env: NodeJS.ProcessEnv = process.env) {
  let cached: Promise<Connect> | undefined;
  const get = () => {
    cached ??= getContext()
      .then((ctx) => hostedConnect(ctx, env))
      .catch((e: unknown) => {
        cached = undefined;
        throw e;
      });
    return cached;
  };
  return connectRoutes(get, {
    bearerCodes: async () => {
      const mcp = env.MCP_ACCESS_CODE?.trim();
      if (mcp) return [mcp];
      return [(await getContext()).accessCode ?? ""];
    },
  });
}
