/**
 * The capability manifest of a factory bundle. It is an ordinary @qorax/core manifest, so
 * it lists in CapabilityRegistry, MCP search and x402 like any other capability:
 *
 *   providerId      the gateway (the provider that signs it and runs it)
 *   artifactHash    sha-256 of the canonical bundle
 *   inputSchemaHash sha-256 of the input schema (a workflow: its parameters)
 *   runtimeProfile  qorax-factory/python-sandbox-no-network, or workflow
 *   x402.payTo      the creator, so the creator earns from every paid call
 */
import { buildManifest, type CapabilityManifest } from "@qorax/core";
import { artifactHashOf, inputSchemaHashOf } from "./bundle.ts";
import { TOOL_RUNTIME_PROFILE, WORKFLOW_RUNTIME_PROFILE, type Bundle } from "./types.ts";

export function factoryManifest(b: Bundle, o: { providerId: string; payTo: `0x${string}`; priceQor: string }): CapabilityManifest {
  return buildManifest({
    capabilityId: b.capabilityId,
    version: b.version,
    providerId: o.providerId,
    artifactHash: artifactHashOf(b),
    inputSchemaHash: inputSchemaHashOf(b),
    requiredPermissions: [...b.permissions.requiredPermissions],
    allowedDestinations: b.kind === "tool" ? [] : [...b.permissions.allowedDestinations],
    priceQor: o.priceQor,
    runtimeProfile: b.kind === "tool" ? TOOL_RUNTIME_PROFILE : WORKFLOW_RUNTIME_PROFILE,
    payTo: o.payTo,
  });
}

export const isFactoryManifest = (m: Pick<CapabilityManifest, "runtimeProfile">) =>
  m.runtimeProfile === TOOL_RUNTIME_PROFILE || m.runtimeProfile === WORKFLOW_RUNTIME_PROFILE;

/** "1.0.0" -> "1.0.1"; the next patch above every version given ("1.0.0" when none). */
export function nextPatch(versions: string[]): string {
  const parsed = versions
    .map((v) => v.split(".").map(Number))
    .filter((p) => p.length === 3 && p.every((n) => Number.isInteger(n) && n >= 0)) as [number, number, number][];
  if (!parsed.length) return "1.0.0";
  parsed.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  const [maj, min, pat] = parsed[parsed.length - 1]!;
  return `${maj}.${min}.${pat + 1}`;
}
