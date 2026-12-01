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

export function hostedFactoryRoutes(getContext: () => Promise<HostedContext>, env: NodeJS.ProcessEnv = process.env) {
  const sandbox = lazySandbox();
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
