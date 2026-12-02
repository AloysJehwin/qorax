/**
 * The manifests of the three capabilities the gateway sells (apps/gateway/src/capabilities.ts),
 * built the same way every time so a publish is reproducible:
 *
 *  - artifactHash: sha-256 over the sha-256 of each gateway source file that serves the
 *    capability, as they are on disk now. Changing that code changes the hash, which needs a
 *    new published version (version pinning).
 *  - inputSchemaHash: sha-256 of the canonical JSON schema of the input.
 *  - x402 terms: pay `payTo` exactly the price, at /x402/<id>.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildManifest, canonicalBytes, sha256Hex, uqorToQorAmount, type CapabilityManifest } from "@qorax/core";
import { CAPABILITIES } from "../../apps/gateway/src/capabilities.ts";

const SOURCES: Record<string, string[]> = {
  "research.competitors": ["apps/gateway/src/provider.ts", "apps/gateway/src/research.ts"],
  "docs.outline": ["apps/gateway/src/provider.ts"],
  "model.claude": ["apps/gateway/src/model.ts"],
  // The analysis harness and its host-side checks, plus the gateway's dispatch and error mapping.
  "data.analyze": ["packages/sandbox/src/data-analyze.ts", "packages/sandbox/src/analyze-py.ts", "apps/gateway/src/analyze.ts"],
  // Liquidity Guardian: the capability code and the exact report encoding it signs.
  "oracle.price": ["apps/gateway/src/defi.ts", "packages/core/src/defi-messages.ts"],
  "pool.snapshot": ["apps/gateway/src/defi.ts", "packages/core/src/defi.ts"],
};

const PERMISSIONS: Record<string, string[]> = {
  "research.competitors": ["web.search"],
  "docs.outline": ["docs.format"],
  "model.claude": ["model.invoke"],
  "data.analyze": ["sandbox.exec"],
  "oracle.price": ["market.read", "oracle.sign"],
  "pool.snapshot": ["chain.read", "oracle.sign"],
};

/** Runtime profiles that differ from the gateway's default (RUNTIME_PROFILE). */
const RUNTIME_PROFILES: Record<string, string> = {
  "data.analyze": "isolated-no-network",
};

export const INPUT_SCHEMAS: Record<string, object> = {
  "oracle.price": {
    type: "object",
    properties: { pair: { type: "string", enum: ["ETH/USD"] } },
  },
  "pool.snapshot": {
    type: "object",
    properties: {
      sizes: { type: "array", items: { type: "string", pattern: "^\\d+(\\.\\d{1,18})?$" }, maxItems: 5 },
      recentBlocks: { type: "integer", minimum: 1, maximum: 10000 },
      maxEvents: { type: "integer", minimum: 0, maximum: 50 },
    },
  },
  "data.analyze": {
    type: "object",
    properties: {
      file: {
        type: "object",
        properties: { name: { type: "string" }, base64: { type: "string" }, text: { type: "string" } },
        required: ["name"],
      },
      sheet: { type: "string" },
      delimiter: { type: "string", enum: [",", ";", "\t", "|"] },
      spec: { type: "object" },
      code: { type: "string", maxLength: 20000 },
    },
    required: ["file"],
  },
  "research.competitors": {
    type: "object",
    properties: {
      competitors: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 5 },
      mode: { type: "string", enum: ["poisoned"], description: "attack demo only" },
    },
    required: ["competitors"],
  },
  "docs.outline": {
    type: "object",
    properties: { findings: { type: "array", items: { type: "string" } } },
    required: ["findings"],
  },
  "model.claude": {
    type: "object",
    properties: { system: { type: "string" }, messages: { type: "array" }, tools: { type: "array" } },
    required: ["system", "messages", "tools"],
  },
};

export const RUNTIME_PROFILE = "qorax-gateway/credential-isolated";

/** sha-256 over {path: sha-256(file)} for the files that serve a capability. */
export function artifactHashOf(files: string[], root = "."): `0x${string}` {
  const digests = Object.fromEntries(files.map((f) => [f, sha256Hex(readFileSync(resolve(root, f)))]));
  return sha256Hex(canonicalBytes(digests));
}

/**
 * The gateway's manifests for provider `providerId` (qor1), paid at `payTo`. `root` is where
 * the gateway source files are read from (to pin a specific checkout of the gateway code).
 */
export function gatewayManifests(providerId: string, payTo: `0x${string}`, root = "."): CapabilityManifest[] {
  const known = CAPABILITIES.filter((c) => {
    if (SOURCES[c.id] && INPUT_SCHEMAS[c.id]) return true;
    console.warn(`skipping ${c.id}: add its source files and input schema to scripts/lib/gateway-manifests.ts to publish it`);
    return false;
  });
  return known.map((c) => {
    const files = SOURCES[c.id]!;
    const schema = INPUT_SCHEMAS[c.id]!;
    // capabilities.ts names the hosts `destinations` before the egress-guard change and
    // `allowedDestinations` after it; accept either.
    const hosts = c as { allowedDestinations?: string[]; destinations?: string[] };
    return buildManifest({
      capabilityId: c.id,
      version: c.version,
      providerId,
      artifactHash: artifactHashOf(files, root),
      inputSchemaHash: sha256Hex(canonicalBytes(schema)),
      requiredPermissions: PERMISSIONS[c.id] ?? [],
      allowedDestinations: hosts.allowedDestinations ?? hosts.destinations ?? [],
      priceQor: uqorToQorAmount(c.priceUqor),
      runtimeProfile: RUNTIME_PROFILES[c.id] ?? RUNTIME_PROFILE,
      payTo,
    });
  });
}
