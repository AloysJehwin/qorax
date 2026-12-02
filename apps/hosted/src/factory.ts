/**
 * The Agent Factory in the hosted function: the same /api/factory/* routes as the local
 * control API, stateless. There is no cloud store, so each proposal travels as a sealed
 * token (HMAC under a key derived from the owner's key) that the console keeps and sends
 * back; published versions are read from CapabilityRegistry on chain.
 *
 * The gateway's account is in this function, so the provider review and signature run
 * in-process (localProviderSigner). Quarantine needs an isolated sandbox: Vercel Sandbox
 * when the function has credentials for it. Without one, nothing is tested and so nothing
 * can be approved or signed; the factory never runs generated code unsandboxed.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registryClient } from "@qorax/core";
import {
  FactoryService,
  bundleFetcher,
  claudeGenerator,
  deliverableDataAddress,
  factoryRoutes,
  factoryTokenKey,
  fsBundleStore,
  gatewayModelTurn,
  lazySandbox,
  liveFactoryChain,
  localProviderSigner,
  publishedSkillsSource,
  registryProviderDeps,
  templateGenerator,
} from "@qorax/factory";
import { setWorkflowSkillSource } from "@qorax/mcp";
import { CAPABILITIES } from "../../gateway/src/capabilities.ts";
import type { HostedContext } from "./context.ts";
import { currentOidcToken, inVercelRequest } from "./oidc.ts";

export function hostedFactoryRoutes(getContext: () => Promise<HostedContext>, env: NodeJS.ProcessEnv = process.env) {
  // Vercel Sandbox authenticates with the request's OIDC token (oidc.ts), as data.analyze does.
  // On Vercel without that token (OIDC federation off) there is no sandbox: say so instead of
  // offering one that fails on the first run. Run locally, the runtime falls back to Docker.
  const sandbox = factorySandbox(lazySandbox({ env, vercelOidcToken: currentOidcToken }), env);
  const bundles = fsBundleStore(join(tmpdir(), "qorax-factory-bundles"));
  let service: Promise<FactoryService> | undefined;
  const getService = () =>
    (service ??= (async () => {
      const ctx = await getContext();
      const reg = registryClient(ctx.net);
      const data = deliverableDataAddress(ctx.net, env);
      const provider = registryProviderDeps(reg, ctx.gatewayAccount, sandbox, env);
      const chain = liveFactoryChain({
        net: ctx.net,
        owner: ctx.owner,
        reg,
        providerId: ctx.gatewayAccount.cosmos,
        sign: localProviderSigner(provider),
        data,
        store: bundles,
        builtins: async () => CAPABILITIES,
      });
      return new FactoryService({
        chain,
        tokenKey: factoryTokenKey(ctx.owner.privateKey),
        sandbox,
        async generator() {
          const turn = ctx.modelEnabled ? await gatewayModelTurn(ctx.net, ctx.owner, ctx.gatewayUrl, ctx.gatewayFetch) : undefined;
          return turn ? claudeGenerator(turn) : templateGenerator;
        },
        reviewer: ctx.owner.cosmos,
      });
    })().catch((e: unknown) => {
      service = undefined;
      throw e;
    }));

  // Published workflow skills become prompts on /api/mcp (cached for a minute per instance).
  let skills: ReturnType<typeof publishedSkillsSource> | undefined;
  setWorkflowSkillSource(async () => {
    if (!skills) {
      const ctx = await getContext();
      skills = publishedSkillsSource(registryClient(ctx.net), bundleFetcher(ctx.net, { data: deliverableDataAddress(ctx.net, env), store: bundles }));
    }
    return skills();
  });

  return factoryRoutes({ getService, mode: "hosted" });
}

/** The factory's quarantine sandbox: none while serving a Vercel request that has no way to authenticate to Vercel Sandbox. */
export function factorySandbox<T>(runtime: () => Promise<T | undefined>, env: NodeJS.ProcessEnv = process.env): () => Promise<T | undefined> {
  return async () => (inVercelRequest() && !currentOidcToken() && !env.VERCEL_OIDC_TOKEN?.trim() && !env.VERCEL_TOKEN?.trim() ? undefined : runtime());
}
