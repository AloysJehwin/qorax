/**
 * Bundles as bytes. The artifact is the canonical JSON of the bundle (keys sorted at every
 * level, the encoding manifests and envelopes already use), so the same bundle always has
 * the same bytes and the same sha-256 wherever it is built.
 */
import { canonicalBytes, canonicalJson, sha256Hex } from "@qorax/core";
import type { Hex } from "viem";
import { BUNDLE_FORMAT, SKILL_ID, TOOL_ID, VERSION, WORKFLOW_FORMAT, type Bundle } from "./types.ts";

/** Largest bundle the factory accepts. Fits DeliverableData's 96 KiB on-chain limit with room to spare. */
export const MAX_BUNDLE_BYTES = 64 * 1024;

export const bundleBytes = (b: Bundle): Uint8Array => canonicalBytes(b);

/** 0x sha-256 of the canonical bundle: the manifest's artifactHash. */
export const artifactHashOf = (b: Bundle | Uint8Array): Hex => sha256Hex(b instanceof Uint8Array ? b : bundleBytes(b));

/** The manifest's inputSchemaHash: the tool's input schema, or a workflow's parameters. */
export const inputSchemaOf = (b: Bundle) => (b.kind === "tool" ? b.inputSchema : b.workflow.parameters);
export const inputSchemaHashOf = (b: Bundle): Hex => sha256Hex(canonicalBytes(inputSchemaOf(b)));

export class BundleError extends Error {
  override name = "BundleError";
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Shape problems (empty when the bundle is well formed). Content checks are in checks.ts. */
export function bundleShapeProblems(b: unknown): string[] {
  if (!isObj(b)) return ["the bundle is not an object"];
  const p: string[] = [];
  if (b.format !== BUNDLE_FORMAT) p.push(`format must be ${BUNDLE_FORMAT}`);
  if (b.kind !== "tool" && b.kind !== "workflow") p.push("kind must be tool or workflow");
  const id = String(b.capabilityId ?? "");
  if (b.kind === "tool" && !TOOL_ID.test(id)) p.push("a tool's capabilityId must look like gen.<name> (lowercase, digits, dashes)");
  if (b.kind === "workflow" && !SKILL_ID.test(id)) p.push("a workflow's capabilityId must look like skill.<name>");
  if (!VERSION.test(String(b.version ?? ""))) p.push("version must be MAJOR.MINOR.PATCH");
  for (const k of ["title", "description", "docs", "skill"]) if (typeof b[k] !== "string") p.push(`${k} must be text`);
  if (!isObj(b.permissions)) p.push("permissions missing");
  if (!isObj(b.generator)) p.push("generator missing");
  if (b.kind === "tool") {
    if (b.language !== "python" || b.entrypoint !== "run") p.push("a tool is Python with a run(input) entrypoint");
    if (typeof b.code !== "string") p.push("code must be text");
    if (!isObj(b.inputSchema) || !isObj(b.outputSchema)) p.push("input and output schemas are required");
    if (!Array.isArray(b.tests)) p.push("tests must be a list");
  }
  if (b.kind === "workflow") {
    const w = b.workflow;
    if (!isObj(w) || w.format !== WORKFLOW_FORMAT) p.push(`workflow.format must be ${WORKFLOW_FORMAT}`);
    else if (!Array.isArray(w.steps) || w.steps.length === 0) p.push("a workflow needs at least one step");
  }
  return p;
}

/**
 * Parse artifact bytes back into a bundle. Refuses anything that is not exactly the
 * canonical encoding of a well-formed bundle, so one artifact hash means one bundle.
 */
export function parseBundle(bytes: Uint8Array): Bundle {
  if (bytes.length > MAX_BUNDLE_BYTES) throw new BundleError(`the bundle is ${bytes.length} bytes; the limit is ${MAX_BUNDLE_BYTES}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new BundleError("the bundle is not UTF-8 JSON");
  }
  const problems = bundleShapeProblems(parsed);
  if (problems.length) throw new BundleError(`malformed bundle: ${problems.join("; ")}`);
  if (canonicalJson(parsed) !== new TextDecoder().decode(bytes)) throw new BundleError("the bundle bytes are not in canonical form");
  return parsed as Bundle;
}

/** The canonical bytes of a bundle, hash-checked against an expected artifact hash. */
export function verifyBundleBytes(bytes: Uint8Array, expected: Hex): { ok: true; bundle: Bundle } | { ok: false; reason: string } {
  const actual = artifactHashOf(bytes);
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    return { ok: false, reason: `artifact hash mismatch: the bundle hashes to ${actual}, the registry pins ${expected}` };
  }
  try {
    return { ok: true, bundle: parseBundle(bytes) };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

export const toBase64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
export const fromBase64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
