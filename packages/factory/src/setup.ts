/**
 * Wiring shared by the control API, the hosted function, the gateway and the CLI.
 */
import { randomBytes } from "node:crypto";
import { sendGrant, signEnvelope, type QoreNetwork, type RegistryClient, type UnifiedAccount } from "@qorax/core";
import { createSandboxRuntime, type CreateSandboxRuntimeOptions } from "@qorax/sandbox";
import type { Hex } from "viem";
import { verifyBundleBytes } from "./bundle.ts";
import type { ModelTurn } from "./generate.ts";
import type { ProviderDeps } from "./provider.ts";
import { WORKFLOW_RUNTIME_PROFILE, type WorkflowBundle } from "./types.ts";
import type { SandboxLike } from "./quarantine.ts";

/**
 * A sandbox getter: the runtime once one can be built (Docker locally, Vercel Sandbox when
 * credentialed), else undefined. A failure is retried after 30 s, never replaced by running
 * anything unsandboxed.
 */
export function lazySandbox(o: CreateSandboxRuntimeOptions = {}): () => Promise<SandboxLike | undefined> {
  let runtime: SandboxLike | undefined;
  let failedAt = 0;
  return async () => {
    if (runtime) return runtime;
    if (Date.now() - failedAt < 30_000) return undefined;
    try {
      runtime = await createSandboxRuntime(o);
      return runtime;
    } catch {
      failedAt = Date.now();
      return undefined;
    }
  };
}

/**
 * The provider's dependencies against the live registry: its AgentRegistry id (looked up
 * from its 0x address, or GATEWAY_AGENT_ID), the publish signature, and step liveness.
 */
export function registryProviderDeps(reg: RegistryClient, signer: Pick<UnifiedAccount, "cosmos" | "pqc" | "evm">, sandbox: () => Promise<SandboxLike | undefined>, env: NodeJS.ProcessEnv = process.env): ProviderDeps {
  let agentId: bigint | undefined;
  return {
    signer,
    async providerAgentId() {
      if (agentId !== undefined) return agentId;
      const fixed = env.GATEWAY_AGENT_ID?.trim();
      const id = fixed && /^\d+$/.test(fixed) ? BigInt(fixed) : (await reg.identityOf(signer.evm as `0x${string}`))?.agentId;
      if (id === undefined) throw new Error("the provider has no identity in AgentRegistry (pnpm registry:publish registers it)");
      agentId = id;
      return id;
    },
    preparePublish: (m, id, s) => reg.preparePublish(m, id, s),
    async stepUsable(id, version) {
      const v = await reg.getCapabilityVersion(id, version);
      return Boolean(v && v.status !== "revoked" && (await reg.isPinned(id, version, v.manifestHash)));
    },
    sandbox,
  };
}

interface InvokeAnswer {
  ok?: boolean;
  reason?: string;
  result?: unknown;
  receipt?: unknown;
}

/**
 * Call a capability through the gateway as the owner: a short grant for just that capability
 * (one call, ten minutes), then a signed invoke. No chain transaction; the gateway's usage
 * receipt is returned but never settled.
 */
export async function invokeAsOwner(net: QoreNetwork, owner: UnifiedAccount, gatewayUrl: string, capability: string, input: unknown, fetchImpl: typeof fetch = fetch): Promise<InvokeAnswer> {
  const taskId = `0x${randomBytes(32).toString("hex")}`;
  const g = await sendGrant(net, owner, gatewayUrl, taskId, { agent: owner.cosmos, capabilities: [capability], maxCalls: 1, expiresAt: Math.floor(Date.now() / 1000) + 600 }, fetchImpl);
  if (!g.ok) throw new Error(`the gateway refused the grant: ${g.reason}`);
  const env = signEnvelope(owner, { chainId: net.chainId, to: "gateway", type: "invoke", taskId, body: { capability, input }, ttlSeconds: 300 });
  const res = await fetchImpl(`${gatewayUrl}/v1/invoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(env) });
  const body = (await res.json().catch(() => ({}))) as InvokeAnswer;
  if (!res.ok || !body.ok) throw new Error(body.reason ?? `the gateway answered HTTP ${res.status}`);
  return body;
}

/** Claude through the gateway's model.claude, or undefined when the gateway has no model key. */
export async function gatewayModelTurn(net: QoreNetwork, owner: UnifiedAccount, gatewayUrl: string, fetchImpl: typeof fetch = fetch): Promise<ModelTurn | undefined> {
  const health = await fetchImpl(`${gatewayUrl}/health`, { signal: AbortSignal.timeout(3000) })
    .then((r) => r.json() as Promise<{ model?: boolean }>)
    .catch(() => ({ model: false }));
  if (!health.model) return undefined;
  return async (req) => (await invokeAsOwner(net, owner, gatewayUrl, "model.claude", req, fetchImpl)).result as Awaited<ReturnType<ModelTurn>>;
}

/** A published workflow skill, as the MCP server turns it into a prompt. */
export interface PublishedSkill {
  capabilityId: string;
  version: string;
  title: string;
  description: string;
  goalTemplate: string;
  parameters: { name: string; description: string; required: boolean; list: boolean }[];
  steps: { capability: string; version: string; purpose: string }[];
  estimatedQor: string;
  maxCalls: number;
  artifactHash: Hex;
}

export function skillFromBundle(b: WorkflowBundle, artifactHash: Hex): PublishedSkill {
  const props = b.workflow.parameters.properties ?? {};
  const required = new Set(b.workflow.parameters.required ?? []);
  return {
    capabilityId: b.capabilityId,
    version: b.version,
    title: b.title,
    description: b.description,
    goalTemplate: b.workflow.goalTemplate,
    parameters: Object.entries(props)
      .filter(([name]) => name !== "goal")
      .map(([name, s]) => ({ name, description: s.description ?? name, required: required.has(name), list: s.type === "array" })),
    steps: b.workflow.steps.map((s) => ({ capability: s.capability, version: s.version, purpose: s.purpose })),
    estimatedQor: b.workflow.budget.estimatedQor,
    maxCalls: b.workflow.budget.maxCalls,
    artifactHash,
  };
}

/**
 * Published workflow skills, read from CapabilityRegistry (the latest usable version of each
 * skill.* capability) and their bundles fetched by artifact hash and verified. Cached for a minute.
 */
export function publishedSkillsSource(reg: Pick<RegistryClient, "listCapabilities">, fetchBundle: (h: Hex) => Promise<Uint8Array | undefined>, ttlMs = 60_000) {
  let cache: { at: number; skills: PublishedSkill[] } | undefined;
  const bundles = new Map<string, PublishedSkill>();
  return async (): Promise<PublishedSkill[]> => {
    if (cache && Date.now() - cache.at < ttlMs) return cache.skills;
    const skills: PublishedSkill[] = [];
    for (const c of await reg.listCapabilities()) {
      const v = c.versions.find((x) => x.versionKey === c.latestVersionKey && x.status !== "revoked");
      const m = v?.manifest;
      if (!v || !m || m.runtimeProfile !== WORKFLOW_RUNTIME_PROFILE) continue;
      const known = bundles.get(m.artifactHash);
      if (known) {
        skills.push(known);
        continue;
      }
      const bytes = await fetchBundle(m.artifactHash).catch(() => undefined);
      if (!bytes) continue;
      const checked = verifyBundleBytes(bytes, m.artifactHash);
      if (!checked.ok || checked.bundle.kind !== "workflow") continue;
      const s = skillFromBundle(checked.bundle, m.artifactHash);
      bundles.set(m.artifactHash, s);
      skills.push(s);
    }
    cache = { at: Date.now(), skills };
    return skills;
  };
}
