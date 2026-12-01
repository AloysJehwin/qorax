/**
 * The Agent Factory on the local control API: /api/factory/* for the console's Studio.
 *
 * Proposals persist in apps/control/data/factory (an @qorax/store FsStore). The owner's
 * account sends every transaction; the gateway, a separate process with its own key, is the
 * provider: it reviews, re-tests and signs each manifest (POST /v1/factory/sign) and runs
 * published tools in its sandbox. Claude writes tools when the gateway has a model key;
 * otherwise the labelled template generator does.
 */
import { resolve } from "node:path";
import { registryClient, type QoreNetwork, type UnifiedAccount } from "@qorax/core";
import {
  FactoryService,
  bundleFetcher,
  claudeGenerator,
  deliverableDataAddress,
  factoryRoutes,
  factoryTokenKey,
  fsBundleStore,
  gatewayModelTurn,
  httpProviderSigner,
  invokeAsOwner,
  lazySandbox,
  liveFactoryChain,
  publishedSkillsSource,
  templateGenerator,
} from "@qorax/factory";
import { setWorkflowSkillSource } from "@qorax/mcp";
import { FsStore } from "@qorax/store";
import type { TaskStore } from "./store.ts";

export interface LocalFactoryDeps {
  net: QoreNetwork;
  owner: UnifiedAccount;
  gatewayUrl: string;
  tasks: TaskStore;
  /** Where proposals are kept. */
  dataDir: string;
  /** Content-addressed bundles shared with the gateway (FACTORY_BUNDLE_DIR). */
  bundleDir?: string;
  env?: NodeJS.ProcessEnv;
}

export function localFactory(d: LocalFactoryDeps) {
  const env = d.env ?? process.env;
  const reg = registryClient(d.net);
  const data = deliverableDataAddress(d.net, env);
  const bundles = fsBundleStore(d.bundleDir ?? env.FACTORY_BUNDLE_DIR?.trim() ?? resolve(import.meta.dirname, "../../../.factory-bundles"));
  const sandbox = lazySandbox();
  const store = new FsStore(d.dataDir);
  let service: Promise<FactoryService> | undefined;

  // The provider's qor1 address comes from the running gateway; retried until it answers.
  const getService = () =>
    (service ??= (async () => {
      const health = (await fetch(`${d.gatewayUrl}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json())) as { gateway?: string };
      if (!health.gateway) throw new Error("the gateway did not say who it is");
      const builtins = async () =>
        ((await fetch(`${d.gatewayUrl}/v1/capabilities`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json())) as { capabilities: { id: string; title: string; description: string }[] }).capabilities;
      const chain = liveFactoryChain({ net: d.net, owner: d.owner, reg, providerId: health.gateway, sign: httpProviderSigner(d.net, d.owner, d.gatewayUrl), data, store: bundles, builtins });
      return new FactoryService({
        chain,
        store,
        tokenKey: factoryTokenKey(d.owner.privateKey),
        sandbox,
        async generator() {
          const turn = await gatewayModelTurn(d.net, d.owner, d.gatewayUrl);
          return turn ? claudeGenerator(turn) : templateGenerator;
        },
        reviewer: d.owner.cosmos,
      });
    })().catch((e: unknown) => {
      service = undefined;
      throw new Error(`the Agent Factory needs the gateway at ${d.gatewayUrl}: ${(e as Error).message}`);
    }));

  // Published workflow skills become prompts on the MCP server this API also serves.
  setWorkflowSkillSource(publishedSkillsSource(reg, bundleFetcher(d.net, { data, store: bundles })));

  return factoryRoutes({
    getService,
    mode: "local",
    taskById: (id) => d.tasks.get(id),
    trial: async (ref, input) => {
      const r = await invokeAsOwner(d.net, d.owner, d.gatewayUrl, ref, input);
      return { result: r.result, receipt: r.receipt, note: "A trial call under a one-call owner grant: the receipt is signed but never settled." };
    },
  });
}
