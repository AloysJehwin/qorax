/**
 * Qore Connect (MCP) on the local control API: tasks proposed over MCP run through the
 * same pipeline as the console's (owner window, deposit, grant, agent process), under the
 * proposal's task id, and show up in Mission Control.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Address, Hex } from "viem";
import { chainKeyLookup, deliverableConnectImpl, deliveryAddresses, localSealedStore, type QoreNetwork, type UnifiedAccount } from "@qorax/core";
import {
  catalogFromEnv,
  connectRoutes,
  createConnect,
  deliverableVerifier,
  gatewayCatalog,
  proposalSealKey,
  viemChainReader,
  type CatalogSource,
  type Connect,
  type GatewayCapability,
  type RunOutcome,
  type TaskRunner,
  type GuardianToolSource,
} from "@qorax/mcp";
import { FsStore } from "@qorax/store";
import { validateTask, type NewTaskInput } from "./app.ts";
import type { TaskRecord, TaskStore } from "./store.ts";

export interface LocalConnectDeps {
  net: QoreNetwork;
  owner: UnifiedAccount;
  escrow: Address;
  provider: Address;
  gatewayUrl: string;
  tasks: TaskStore;
  startTask: (input: NewTaskInput, id: string) => string;
  close: (task: TaskRecord) => Promise<{ closeUrl: string }>;
  /** Where Connect keeps proposals, approvals and nonces. */
  dataDir: string;
  /** This API's own URL, for download links. */
  controlUrl: string;
  /** The console, for approval links. */
  consoleUrl: string;
  env?: NodeJS.ProcessEnv;
  /** The Liquidity Guardian's MCP tools (packages/guardian guardianMcpSource). */
  guardian?: GuardianToolSource;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const running = (t: TaskRecord) => t.status === "funding" || t.status === "granting" || t.status === "running";

export function outcomeOf(t: TaskRecord, controlUrl: string): RunOutcome {
  const status = running(t) ? "running" : t.status === "failed" || (t.status === "closed" && !t.deliverables) ? "failed" : "done";
  const reportPath = t.deliverables?.dir ? resolve(t.deliverables.dir, "report.md") : undefined;
  const token = t.anchored?.[0];
  return {
    status,
    ...(t.error ? { error: t.error } : {}),
    steps: t.steps,
    settlements: t.settlements,
    ...(token ? { deliverable: { tokenId: token.tokenId, sealedHash: token.sealedHash, uri: token.uri } } : {}),
    ...(t.deliverables
      ? {
          deliverables: {
            deckTitle: t.deliverables.deckTitle,
            slides: t.deliverables.slides,
            mode: t.deliverables.mode,
            ...(reportPath && existsSync(reportPath) ? { report: readFileSync(reportPath, "utf8").slice(0, 50_000) } : {}),
            downloadUrl: `${controlUrl}/api/tasks/${t.id}/files/presentation.pptx`,
            reportUrl: `${controlUrl}/api/tasks/${t.id}/files/report.md`,
          },
        }
      : {}),
  };
}

export function localConnect(d: LocalConnectDeps): Connect {
  const env = d.env ?? process.env;
  let modelOn = false;
  let gatewayQor: string | undefined;
  const known = new Map<string, GatewayCapability>();
  const loadCaps = async (): Promise<GatewayCapability[]> => {
    const [caps, health] = await Promise.all([
      fetch(`${d.gatewayUrl}/v1/capabilities`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json() as Promise<{ capabilities: GatewayCapability[] }>),
      fetch(`${d.gatewayUrl}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json() as Promise<{ gateway: string; model?: boolean }>),
    ]);
    modelOn = Boolean(health.model);
    gatewayQor = health.gateway;
    for (const c of caps.capabilities) known.set(c.id, c);
    return caps.capabilities;
  };
  const unavailable = (id: string) => (id === "model.claude" && !modelOn ? "the gateway has no ANTHROPIC_API_KEY; the agent uses its scripted plan" : undefined);
  const fallback = gatewayCatalog(loadCaps, { providerId: `qorax-gateway@${d.gatewayUrl}`, unavailable });
  // The on-chain CapabilityRegistry by default; the gateway's own list if the chain can't be read.
  const onChain = catalogFromEnv(env, fallback, undefined, {
    net: d.net,
    unavailable,
    describe: (id) => known.get(id),
    providerId: () => gatewayQor,
  });
  const note = onChain.note;
  // Refresh what the gateway serves (model key, titles, its address) before each on-chain listing.
  const catalog: CatalogSource = {
    get kind() {
      return onChain.catalog.kind;
    },
    get note() {
      return onChain.catalog.note;
    },
    async list() {
      if (onChain.catalog !== fallback) await loadCaps().catch(() => undefined);
      return onChain.catalog.list();
    },
  };

  const runner: TaskRunner = {
    busy: () => Boolean(d.tasks.active()),
    async local(taskId) {
      const t = d.tasks.get(taskId);
      return t ? outcomeOf(t, d.controlUrl) : undefined;
    },
    async run(input, taskId, onStep, { deadlineMs }) {
      d.startTask(input, taskId);
      const started = Date.now();
      let seen = 0;
      for (;;) {
        const t = d.tasks.get(taskId);
        if (!t) throw new Error("the task disappeared from the control store");
        for (const s of t.steps.slice(seen)) onStep(s);
        seen = t.steps.length;
        if (!running(t)) return outcomeOf(t, d.controlUrl);
        if (Date.now() - started > deadlineMs) return { ...outcomeOf(t, d.controlUrl), status: "running" };
        await sleep(750);
      }
    },
  };

  return createConnect({
    mode: "local",
    net: d.net,
    escrow: d.escrow,
    provider: d.provider,
    owner: { cosmos: d.owner.cosmos, evm: d.owner.evm },
    ownerSigner: d.owner,
    sealKey: proposalSealKey(Buffer.from(d.owner.privateKey.replace(/^0x/, ""), "hex")),
    catalog,
    catalogNote: note,
    store: new FsStore(d.dataDir),
    chain: viemChainReader(d.net, d.escrow),
    publicKeyOf: chainKeyLookup(d.net),
    validateTask,
    approvalUrl: (token) => {
      const u = new URL(d.consoleUrl);
      u.searchParams.set("api", d.controlUrl);
      u.hash = `approve=${token}`;
      return u.toString();
    },
    runner,
    async closeTask(taskId: Hex) {
      const t = d.tasks.get(taskId);
      const r = await d.close(t ?? ({ id: taskId } as TaskRecord));
      if (t) {
        d.tasks.update(taskId, { status: "closed", closeUrl: r.closeUrl });
        d.tasks.step(taskId, "closed", "Task closed over MCP: unused budget refunded to you", r.closeUrl);
      }
      return { url: r.closeUrl };
    },
    deliverables: deliverableVerifier(d.net, env, localDeliverableImpl(d.net, d.escrow, env)),
    ...(d.guardian ? { guardian: d.guardian } : {}),
  });
}

/** Sealed-delivery checks for Connect: DeliverableData on chain (env or built-in), then <repo>/.deliverables (docs/deliverables.md). */
function localDeliverableImpl(net: QoreNetwork, escrow: Address, env: NodeJS.ProcessEnv) {
  let data: Address | undefined;
  try {
    data = deliveryAddresses(net, env)?.data;
  } catch {
    data = undefined;
  }
  const from = env.DELIVERABLE_REGISTRY_FROM_BLOCK?.trim();
  return deliverableConnectImpl({
    ...(data ? { data } : {}),
    store: localSealedStore(env.DELIVERABLE_STORE_DIR?.trim() || resolve(import.meta.dirname, "../../../.deliverables")),
    escrow,
    ...(from && /^\d+$/.test(from) ? { fromBlock: BigInt(from) } : {}),
  });
}

/** Mount /api/mcp and the console's proposal routes on the control API (127.0.0.1 only). */
export function mountLocalConnect(app: { route: (path: string, sub: ReturnType<typeof connectRoutes>) => unknown }, connect: Connect, env: NodeJS.ProcessEnv = process.env) {
  const code = env.MCP_ACCESS_CODE?.trim();
  app.route("/api", connectRoutes(async () => connect, { bearerCodes: () => (code ? [code] : []), allowedHosts: ["127.0.0.1", "localhost", "[::1]"] }));
}
