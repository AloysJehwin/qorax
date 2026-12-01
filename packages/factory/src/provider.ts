/**
 * What the provider (the gateway) checks before it signs a factory manifest. The owner
 * approved the bundle in Studio; the provider still never signs blindly. It re-derives
 * everything from the bundle bytes the owner sends:
 *
 *   - the bytes hash to the manifest's artifactHash and are a canonical, well-formed bundle;
 *   - the manifest names this provider, the bundle's id and version, a factory runtime
 *     profile and the bundle's input-schema hash;
 *   - the static checks pass and, for a tool, no destination is requested (pure compute);
 *   - a tool's tests pass again in the provider's own quarantine sandbox (no sandbox, no signature);
 *   - every step of a workflow names a published, usable capability version.
 *
 * Only then does it sign: the manifest (domain qorax:manifest:v1, off chain) and the
 * CapabilityRegistry publish message (checked on chain with pqcVerify). The owner sends the
 * publish transaction and pays its gas.
 */
import { manifestHash, manifestProblems, signManifest, type CapabilityManifest, type MessageSigner } from "@qorax/core";
import type { Hex } from "viem";
import { artifactHashOf, inputSchemaHashOf, parseBundle } from "./bundle.ts";
import { allPassed, staticChecks, testsCheck } from "./checks.ts";
import { quarantineTests, type SandboxLike } from "./quarantine.ts";
import { TOOL_RUNTIME_PROFILE, WORKFLOW_RUNTIME_PROFILE, type Bundle, type CheckResult } from "./types.ts";

export interface ProviderDeps {
  /** The provider's own account (the gateway). */
  signer: Pick<MessageSigner, "cosmos" | "pqc">;
  /** The provider's AgentRegistry id. */
  providerAgentId: () => Promise<bigint>;
  /** RegistryClient.preparePublish: the publish arguments and the provider's signature over publishMessage. */
  preparePublish: (m: CapabilityManifest, providerAgentId: bigint, signer: Pick<MessageSigner, "pqc">) => { signature: Hex; manifestHash: Hex; versionKey: Hex };
  /** Is this capability version published and usable? (workflow steps) */
  stepUsable: (capabilityId: string, version: string) => Promise<boolean>;
  /** The provider's quarantine sandbox; undefined when none is available. */
  sandbox: () => Promise<SandboxLike | undefined>;
}

export interface ProviderSignature {
  manifestSignature: Hex;
  publishSignature: Hex;
  providerAgentId: string;
  manifestHash: Hex;
  versionKey: Hex;
  checks: CheckResult[];
}

export class ProviderRefusal extends Error {
  override name = "ProviderRefusal";
  constructor(
    message: string,
    readonly checks: CheckResult[] = [],
  ) {
    super(message);
  }
}

const c = (id: string, label: string, ok: boolean, detail: string): CheckResult => ({ id, label, ok, detail });

/** The provider's own review of a manifest and its bundle bytes. */
export async function providerReview(d: ProviderDeps, m: CapabilityManifest, bytes: Uint8Array): Promise<{ checks: CheckResult[]; bundle?: Bundle }> {
  const checks: CheckResult[] = [];
  const problems = manifestProblems(m);
  checks.push(c("manifest", "Manifest well formed", problems.length === 0, problems.join("; ") || "ok"));
  checks.push(c("provider", "Names this provider", m.providerId === d.signer.cosmos, `${m.providerId} vs ${d.signer.cosmos}`));
  const actual = artifactHashOf(bytes);
  checks.push(c("artifact", "Bundle bytes match artifactHash", actual === m.artifactHash, actual));
  let bundle: Bundle | undefined;
  try {
    bundle = parseBundle(bytes);
  } catch (e) {
    checks.push(c("bundle", "Canonical, well-formed bundle", false, (e as Error).message));
    return { checks };
  }
  const profile = bundle.kind === "tool" ? TOOL_RUNTIME_PROFILE : WORKFLOW_RUNTIME_PROFILE;
  checks.push(c("identity", "Id, version and runtime profile match the bundle", m.capabilityId === bundle.capabilityId && m.version === bundle.version && m.runtimeProfile === profile, `${bundle.capabilityId}@${bundle.version} ${profile}`));
  checks.push(c("input-schema", "inputSchemaHash matches the bundle", m.inputSchemaHash === inputSchemaHashOf(bundle), inputSchemaHashOf(bundle)));
  const perms = [...m.requiredPermissions].sort().join(",") === [...bundle.permissions.requiredPermissions].sort().join(",");
  const dests = bundle.kind === "tool" ? m.allowedDestinations.length === 0 : [...m.allowedDestinations].sort().join(",") === [...bundle.permissions.allowedDestinations].sort().join(",");
  checks.push(c("scope", "Permissions and destinations match the bundle", perms && dests, bundle.kind === "tool" ? "pure compute: no destinations" : m.allowedDestinations.join(", ") || "none"));
  checks.push(...staticChecks(bundle).map((x) => ({ ...x, id: `static:${x.id}` })));
  if (bundle.kind === "tool") {
    const sandbox = await d.sandbox().catch(() => undefined);
    checks.push({ ...testsCheck(await quarantineTests(sandbox, bundle, "the provider has no isolated sandbox, so it will not sign (it never runs code unsandboxed)")), id: "provider-tests", label: "Tests re-run in the provider's quarantine" });
  } else {
    const missing: string[] = [];
    for (const s of bundle.workflow.steps) if (!(await d.stepUsable(s.capability, s.version).catch(() => false))) missing.push(`${s.capability}@${s.version}`);
    checks.push(c("steps-live", "Every step is a published, usable version", missing.length === 0, missing.length ? `not usable: ${missing.join(", ")}` : "all usable"));
  }
  return { checks, bundle };
}

/** Review, then sign. Throws ProviderRefusal with the failed checks. */
export async function providerSign(d: ProviderDeps, m: CapabilityManifest, bytes: Uint8Array): Promise<ProviderSignature> {
  const { checks } = await providerReview(d, m, bytes);
  if (!allPassed(checks)) {
    const failed = checks.filter((x) => !x.ok);
    throw new ProviderRefusal(`the provider refused to sign: ${failed.map((f) => `${f.label} (${f.detail})`).join("; ").slice(0, 900)}`, checks);
  }
  const agentId = await d.providerAgentId();
  const p = d.preparePublish(m, agentId, d.signer);
  return {
    manifestSignature: signManifest(d.signer, m),
    publishSignature: p.signature,
    providerAgentId: agentId.toString(),
    manifestHash: manifestHash(m),
    versionKey: p.versionKey,
    checks,
  };
}
