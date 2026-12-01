/**
 * The gateway's generic executor for published generated capabilities (blueprint 12, step 8,
 * and the "malicious tool update" row of section 14). For every call it:
 *
 *   1. reads the version from CapabilityRegistry (the latest usable one, or the pinned one
 *      when the caller names it: gen.pricing-compare@1.0.0);
 *   2. refuses a revoked version, a manifest whose stored bytes don't hash to the stored hash,
 *      a non-executable runtime profile, or another provider's capability;
 *   3. asks the registry isPinned(id, version, manifestHash): published, not revoked, provider live;
 *   4. fetches the bundle (DeliverableData on chain first, then the content-addressed store)
 *      and refuses it unless its sha-256 equals the manifest's artifactHash;
 *   5. re-runs the static checks, validates the input against the bundle's schema;
 *   6. runs it only inside the sandbox, and validates the output against the output schema.
 *
 * Step 3 runs on every call, so a revocation takes effect on the next call. Verified
 * bundles are cached by artifact hash only (a cached bundle is still the bytes the hash names).
 */
import { sha256Hex, type CapabilityManifest, type CapabilityVersionRecord } from "@qorax/core";
import type { Hex } from "viem";
import { inputSchemaHashOf, verifyBundleBytes } from "./bundle.ts";
import { allPassed, staticChecks } from "./checks.ts";
import { runInSandbox, type SandboxLike } from "./quarantine.ts";
import { validate } from "./schema.ts";
import { TOOL_ID, TOOL_RUNTIME_PROFILE, VERSION, type GatewayCapabilityShape, type ToolBundle } from "./types.ts";

export interface ExecutorDeps {
  /** The provider this gateway signs as: it runs only capabilities it published itself. */
  providerId: string;
  getVersion: (capabilityId: string, version: string) => Promise<CapabilityVersionRecord | null>;
  latestVersion: (capabilityId: string) => Promise<CapabilityVersionRecord | null>;
  isPinned: (capabilityId: string, version: string, manifestHash: Hex) => Promise<boolean>;
  fetchBundle: (artifactHash: Hex) => Promise<Uint8Array | undefined>;
  /** An isolated sandbox, or undefined when none is available (then nothing runs). */
  sandbox: () => Promise<SandboxLike | undefined>;
}

export type RefusalCode = "unknown" | "revoked" | "not-pinned" | "hash-mismatch" | "bundle-missing" | "not-executable" | "not-ours" | "bad-input" | "checks-failed" | "bad-manifest";

/** The gateway refused to run this version. Nothing ran. */
export class GeneratedRefusal extends Error {
  override name = "GeneratedRefusal";
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(message);
  }
}

/** No isolated sandbox: the call is refused rather than run unsandboxed. */
export class GeneratedUnavailable extends Error {
  override name = "GeneratedUnavailable";
}

/** The tool ran and raised, or returned something its schema does not allow. */
export class GeneratedToolError extends Error {
  override name = "GeneratedToolError";
}

export interface GeneratedRun {
  output: unknown;
  capabilityId: string;
  version: string;
  manifestHash: Hex;
  artifactHash: Hex;
  payTo: string;
  sandbox: { backend: string; isolation: string; durationMs: number };
}

const REF = /^(gen\.[a-z0-9][a-z0-9-]{2,46})(?:@(\d{1,3}\.\d{1,3}\.\d{1,3}))?$/;

/** "gen.x" or "gen.x@1.0.0". */
export function parseRef(ref: string): { capabilityId: string; version?: string } | undefined {
  const m = REF.exec(ref);
  if (!m || !TOOL_ID.test(m[1]!) || (m[2] && !VERSION.test(m[2]))) return undefined;
  return { capabilityId: m[1]!, ...(m[2] ? { version: m[2] } : {}) };
}

const uqorOf = (qor: string) => {
  const [w = "0", f = ""] = qor.split(".");
  return (BigInt(w) * 1_000_000n + BigInt((f + "000000").slice(0, 6))).toString();
};

export class GeneratedExecutor {
  private readonly verified = new Map<string, ToolBundle>();

  constructor(private readonly d: ExecutorDeps) {}

  /** Does this id belong to the factory (a gen.* reference)? Cheap, no chain read. */
  handles(ref: string): boolean {
    return parseRef(ref) !== undefined;
  }

  private async record(ref: string): Promise<CapabilityVersionRecord> {
    const p = parseRef(ref);
    if (!p) throw new GeneratedRefusal("unknown", `"${ref}" is not a generated capability reference`);
    const rec = p.version ? await this.d.getVersion(p.capabilityId, p.version) : await this.d.latestVersion(p.capabilityId);
    if (!rec) {
      throw new GeneratedRefusal(
        "unknown",
        p.version ? `${p.capabilityId}@${p.version} is not in the registry` : `${p.capabilityId} has no usable version in the registry (none published, or the latest was revoked)`,
      );
    }
    return rec;
  }

  private manifestOf(rec: CapabilityVersionRecord): CapabilityManifest {
    if (!rec.manifest || sha256Hex(new TextEncoder().encode(rec.manifestJson)) !== rec.manifestHash) {
      throw new GeneratedRefusal("bad-manifest", `${rec.capabilityId}@${rec.version}: the stored manifest does not match its hash`);
    }
    return rec.manifest;
  }

  /** The gateway-facing description of a generated capability, or undefined if it is unknown. */
  async resolve(ref: string): Promise<(GatewayCapabilityShape & { payTo: string }) | undefined> {
    if (!this.handles(ref)) return undefined;
    try {
      const rec = await this.record(ref);
      const m = this.manifestOf(rec);
      return {
        id: ref,
        version: rec.version,
        title: rec.capabilityId,
        description: `Generated capability ${rec.capabilityId}@${rec.version} (${m.runtimeProfile})`,
        priceUqor: uqorOf(m.pricing.amount),
        allowedDestinations: [],
        x402: false,
        payTo: m.x402.payTo,
      };
    } catch (e) {
      if (e instanceof GeneratedRefusal && e.code === "unknown") return undefined;
      throw e;
    }
  }

  /** Check everything, then run once in the sandbox. Throws GeneratedRefusal before anything runs. */
  async run(ref: string, input: unknown): Promise<GeneratedRun> {
    const rec = await this.record(ref);
    const name = `${rec.capabilityId}@${rec.version}`;
    if (rec.status === "revoked") throw new GeneratedRefusal("revoked", `${name} was revoked in CapabilityRegistry; it can't start a new call`);
    const m = this.manifestOf(rec);
    if (m.runtimeProfile !== TOOL_RUNTIME_PROFILE) throw new GeneratedRefusal("not-executable", `${name} is a ${m.runtimeProfile} capability, not a generated tool`);
    if (m.providerId !== this.d.providerId) throw new GeneratedRefusal("not-ours", `${name} was published by ${m.providerId}; this gateway runs only what it signed`);
    if (!(await this.d.isPinned(rec.capabilityId, rec.version, rec.manifestHash))) {
      throw new GeneratedRefusal("not-pinned", `CapabilityRegistry.isPinned is false for ${name} (revoked, or its provider is no longer live)`);
    }

    let bundle = this.verified.get(m.artifactHash);
    if (!bundle) {
      const bytes = await this.d.fetchBundle(m.artifactHash);
      if (!bytes) throw new GeneratedRefusal("bundle-missing", `the bundle for ${name} (${m.artifactHash}) was found neither on chain nor in the store`);
      const v = verifyBundleBytes(bytes, m.artifactHash);
      if (!v.ok) throw new GeneratedRefusal("hash-mismatch", `${name}: ${v.reason}`);
      if (v.bundle.kind !== "tool") throw new GeneratedRefusal("not-executable", `${name}: the bundle is not a tool`);
      bundle = v.bundle;
      if (bundle.capabilityId !== rec.capabilityId || bundle.version !== rec.version) throw new GeneratedRefusal("hash-mismatch", `${name}: the bundle is for ${bundle.capabilityId}@${bundle.version}`);
      if (inputSchemaHashOf(bundle) !== m.inputSchemaHash) throw new GeneratedRefusal("hash-mismatch", `${name}: the input schema does not match inputSchemaHash`);
      const checks = staticChecks(bundle);
      if (!allPassed(checks)) {
        throw new GeneratedRefusal("checks-failed", `${name}: ${checks.filter((c) => !c.ok).map((c) => `${c.label}: ${c.detail}`).join("; ")}`);
      }
      this.verified.set(m.artifactHash, bundle);
    }

    const bad = validate(bundle.inputSchema, input);
    if (bad.length) throw new GeneratedRefusal("bad-input", `${name}: the input does not match the schema: ${bad.slice(0, 3).join("; ")}`);

    const sandbox = await this.d.sandbox().catch(() => undefined);
    if (!sandbox) throw new GeneratedUnavailable(`no isolated sandbox is available, so ${name} was not run (generated code never runs unsandboxed)`);
    const { out, run } = await runInSandbox(sandbox, bundle.code, [input], { timeoutMs: 15_000 });
    if (!out.ok) throw new GeneratedRefusal("checks-failed", `${name} was refused inside the sandbox: ${(out.rejected ?? [out.loadError ?? "load failed"]).join("; ")}`);
    const r = out.results?.[0];
    if (!r) throw new GeneratedToolError(`${name} returned no result`);
    if (!r.ok) throw new GeneratedToolError(`${name} refused the input: ${r.error}`);
    const schema = validate(bundle.outputSchema, r.output);
    if (schema.length) throw new GeneratedToolError(`${name} returned output outside its schema: ${schema[0]}`);
    return {
      output: r.output,
      capabilityId: rec.capabilityId,
      version: rec.version,
      manifestHash: rec.manifestHash,
      artifactHash: m.artifactHash,
      payTo: m.x402.payTo,
      sandbox: { backend: run.backend, isolation: run.isolation, durationMs: run.durationMs },
    };
  }
}
