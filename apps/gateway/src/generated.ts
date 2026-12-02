/**
 * Agent Factory capabilities on the gateway (packages/factory, docs/agent-factory.md):
 *
 *   - the generic executor: an agent with a grant for gen.<name> (or gen.<name>@<version>)
 *     calls it through POST /v1/invoke like any tool. The gateway reads the version from
 *     CapabilityRegistry, checks isPinned, fetches the bundle, checks its sha-256 against the
 *     on-chain artifactHash and runs it only in the sandbox (GeneratedExecutor).
 *   - POST /v1/factory/sign: the owner asks the gateway, as the provider, to sign a factory
 *     manifest. The gateway reviews and re-tests the bundle itself before it signs.
 *
 * app.ts calls into this through GatewayDeps.generated; nothing here holds a provider key.
 */
import { resolve } from "node:path";
import type { Hono } from "hono";
import { registryClient, type CapabilityManifest, type Envelope, type QoreNetwork, type UnifiedAccount } from "@qorax/core";
import {
  GeneratedExecutor,
  GeneratedRefusal,
  GeneratedToolError,
  GeneratedUnavailable,
  ProviderRefusal,
  bundleFetcher,
  deliverableDataAddress,
  fromBase64,
  fsBundleStore,
  lazySandbox,
  providerSign,
  registryProviderDeps,
  type ProviderDeps,
} from "@qorax/factory";
import type { AuditLog } from "./audit.ts";
import type { CapabilityManifest as GatewayCapability } from "./capabilities.ts";

export type GeneratedServed = { ok: true; result: unknown } | { ok: false; status: 403 | 502 | 503; reason: string; blocked?: boolean };

type Verify = (env: Envelope, type: string) => Promise<{ ok: true } | { ok: false; reason: string }>;

export interface GeneratedCapabilities {
  /** A gen.* reference: answered without a chain read. */
  handles(id: string): boolean;
  /** The gateway-shaped description of a published generated capability (chain read), or undefined. */
  resolve(id: string): Promise<GatewayCapability | undefined>;
  /** Check and run it in the sandbox. */
  serve(id: string, input: Record<string, unknown>, who: { taskId?: string; actor?: string }, audit: AuditLog): Promise<GeneratedServed>;
  /** Mount POST /v1/factory/sign. */
  mount(app: Hono, ctx: { verify: Verify; audit: AuditLog; ownerAddress?: string }): void;
}

export function generatedCapabilities(o: { executor: GeneratedExecutor; provider?: ProviderDeps }): GeneratedCapabilities {
  const { executor } = o;
  return {
    handles: (id) => executor.handles(id),

    async resolve(id) {
      return executor.resolve(id).catch(() => undefined);
    },

    async serve(id, input, who, audit) {
      try {
        const r = await executor.run(id, input);
        audit.record({
          kind: "factory",
          taskId: who.taskId,
          actor: who.actor,
          message: `${r.capabilityId}@${r.version} ran in the ${r.sandbox.backend} sandbox (${r.sandbox.durationMs} ms): pinned in CapabilityRegistry, bundle matches artifactHash ${r.artifactHash.slice(0, 12)}…`,
          data: { capability: r.capabilityId, version: r.version, artifactHash: r.artifactHash, manifestHash: r.manifestHash, sandbox: r.sandbox.backend },
        });
        return { ok: true, result: r.output };
      } catch (e) {
        // Blocked results are recorded by the caller (app.ts deny), once.
        if (e instanceof GeneratedRefusal) return { ok: false, status: 403, reason: e.message, blocked: true };
        if (e instanceof GeneratedUnavailable) return { ok: false, status: 503, reason: e.message, blocked: true };
        if (e instanceof GeneratedToolError) return { ok: false, status: 502, reason: e.message };
        audit.record({ kind: "error", taskId: who.taskId, actor: who.actor, message: `${id}: ${(e as Error).message}` });
        return { ok: false, status: 502, reason: `the generated capability failed: ${(e as Error).message}` };
      }
    },

    mount(app, ctx) {
      app.post("/v1/factory/sign", async (c) => {
        const env = (await c.req.json().catch(() => ({}))) as Envelope<{ manifest?: CapabilityManifest; bundle?: string }>;
        if (!o.provider) return c.json({ ok: false, reason: "this gateway does not sign factory manifests" }, 503);
        if (!ctx.ownerAddress) return c.json({ ok: false, reason: "OWNER_ADDRESS is not set on the gateway, so nobody may ask it to sign" }, 503);
        const v = await ctx.verify(env, "factory-sign");
        if (!v.ok) {
          ctx.audit.record({ kind: "blocked", actor: env?.from, message: `factory signing refused: ${v.reason}` });
          return c.json({ ok: false, reason: v.reason }, 401);
        }
        if (env.from !== ctx.ownerAddress) {
          ctx.audit.record({ kind: "blocked", actor: env.from, message: "factory signing refused: not the owner" });
          return c.json({ ok: false, reason: "only the owner can ask the provider to sign" }, 403);
        }
        const m = env.body?.manifest;
        if (!m || typeof env.body.bundle !== "string") return c.json({ ok: false, reason: "send { manifest, bundle (base64) }" }, 400);
        try {
          const sig = await providerSign(o.provider, m, fromBase64(env.body.bundle));
          ctx.audit.record({
            kind: "factory",
            actor: env.from,
            message: `provider reviewed and signed ${m.capabilityId}@${m.version} (ML-DSA-87): ${sig.checks.length} checks passed, artifact ${m.artifactHash.slice(0, 12)}…`,
            data: { capability: m.capabilityId, version: m.version, artifactHash: m.artifactHash, manifestHash: sig.manifestHash },
          });
          return c.json({ ok: true, ...sig });
        } catch (e) {
          if (e instanceof ProviderRefusal) {
            ctx.audit.record({ kind: "blocked", actor: env.from, message: `provider refused to sign ${m.capabilityId}@${m.version}: ${e.message.slice(0, 300)}` });
            return c.json({ ok: false, reason: e.message, checks: e.checks }, 422);
          }
          return c.json({ ok: false, reason: (e as Error).message }, 500);
        }
      });
    },
  };
}

/**
 * The live wiring (server.ts): CapabilityRegistry on QoreChain, bundles from DeliverableData
 * then FACTORY_BUNDLE_DIR (default <repo>/.factory-bundles), the local isolated sandbox
 * (Docker, or Vercel Sandbox when credentialed), and the gateway's own key as the provider.
 */
export function generatedFromChain(
  net: QoreNetwork,
  signer: UnifiedAccount,
  env: NodeJS.ProcessEnv = process.env,
  opts: { sandbox?: Parameters<typeof registryProviderDeps>[2] } = {},
): GeneratedCapabilities {
  const reg = registryClient(net);
  const store = fsBundleStore(env.FACTORY_BUNDLE_DIR?.trim() || resolve(import.meta.dirname, "../../../.factory-bundles"));
  // The hosted function passes a sandbox that authenticates with each request's Vercel OIDC token.
  const sandbox = opts.sandbox ?? lazySandbox();
  const executor = new GeneratedExecutor({
    providerId: signer.cosmos,
    getVersion: (id, v) => reg.getCapabilityVersion(id, v),
    latestVersion: (id) => reg.latestVersion(id),
    isPinned: (id, v, h) => reg.isPinned(id, v, h),
    fetchBundle: bundleFetcher(net, { data: deliverableDataAddress(net, env), store }),
    sandbox,
  });
  return generatedCapabilities({ executor, provider: registryProviderDeps(reg, signer, sandbox, env) });
}
