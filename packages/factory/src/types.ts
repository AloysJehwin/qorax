/**
 * The Agent Factory's data model (blueprint section 12).
 *
 * A *bundle* is everything a capability is made of: code, schemas, tests, docs, skill
 * instructions and its permission manifest request. Its canonical JSON bytes are the
 * artifact: `artifactHash = sha256(canonical bundle)` is what the provider signs into the
 * capability manifest and what the gateway checks before running anything.
 */
import type { Hex } from "viem";
import type { JsonSchema } from "./schema.ts";

export const BUNDLE_FORMAT = "qorax-factory-bundle/v1";
export const WORKFLOW_FORMAT = "qorax-workflow/v1";

/** runtimeProfile of a generated tool: Python in a fresh sandbox, no network, no secrets. */
export const TOOL_RUNTIME_PROFILE = "qorax-factory/python-sandbox-no-network";
/** runtimeProfile of a workflow skill: a recipe of other capabilities, not executable code. */
export const WORKFLOW_RUNTIME_PROFILE = "workflow";

/** The only permission a generated tool may ask for today: pure computation. */
export const PURE_COMPUTE_PERMISSION = "compute.pure";

/** Generated tools live under gen.*, workflow skills under skill.*. */
export const TOOL_ID = /^gen\.[a-z0-9][a-z0-9-]{2,46}$/;
export const SKILL_ID = /^skill\.[a-z0-9][a-z0-9-]{2,46}$/;
export const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export interface ToolTest {
  name: string;
  input: unknown;
  /** Fields the output must contain (deep, numbers within 1e-6). */
  expect?: unknown;
  /** The call must be refused: the input fails the schema or the tool raises. */
  expectError?: boolean;
}

export interface GeneratorInfo {
  /** "template": the built-in template generator. "claude": Claude through the gateway. "workflow-compiler": a task record. */
  kind: "template" | "claude" | "workflow-compiler" | "revision";
  name: string;
  model?: string;
}

export interface PermissionRequest {
  requiredPermissions: string[];
  /** Hosts the capability may reach. Always empty for generated tools (pure compute only). */
  allowedDestinations: string[];
  /** "none" for a tool; "via-gateway" for a workflow, whose steps reach their hosts through the gateway. */
  network: "none" | "via-gateway";
  secrets: "none";
}

export interface ToolBundle {
  format: typeof BUNDLE_FORMAT;
  kind: "tool";
  capabilityId: string;
  version: string;
  title: string;
  description: string;
  language: "python";
  /** The module defines run(input: dict) -> dict. */
  entrypoint: "run";
  code: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  tests: ToolTest[];
  /** README for people. */
  docs: string;
  /** Instructions for agents (when and how to call it). */
  skill: string;
  permissions: PermissionRequest;
  generator: GeneratorInfo;
}

/** One fixed step of a workflow skill: a pinned capability version and how its input is built. */
export interface WorkflowStep {
  id: string;
  capability: string;
  version: string;
  purpose: string;
  /** Template: "{{param}}" refers to a parameter, "{{steps.<id>.output}}" to an earlier step. */
  input: unknown;
  priceQor: string;
}

export interface WorkflowSkill {
  format: typeof WORKFLOW_FORMAT;
  /** The task, with every private value replaced by a {{parameter}} or removed. */
  goalTemplate: string;
  parameters: JsonSchema;
  steps: WorkflowStep[];
  outputs: JsonSchema;
  requiredPermissions: string[];
  allowedDestinations: string[];
  budget: { maxCalls: number; estimatedQor: string };
  /** What was taken out of the source task (categories and counts only, never values). */
  provenance: { compiledFrom: "task-record"; stripped: Record<string, number> };
}

export interface WorkflowBundle {
  format: typeof BUNDLE_FORMAT;
  kind: "workflow";
  capabilityId: string;
  version: string;
  title: string;
  description: string;
  workflow: WorkflowSkill;
  docs: string;
  skill: string;
  permissions: PermissionRequest;
  generator: GeneratorInfo;
}

export type Bundle = ToolBundle | WorkflowBundle;

export interface CheckResult {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface TestOutcome {
  name: string;
  ok: boolean;
  detail: string;
  output?: unknown;
}

/** The quarantine run of a bundle's tests (or why it could not run). */
export interface QuarantineReport {
  ran: boolean;
  passed: number;
  failed: number;
  results: TestOutcome[];
  backend?: string;
  isolation?: string;
  durationMs?: number;
  /** Load-time refusal inside the sandbox (the in-sandbox AST scan). */
  rejected?: string[];
  error?: string;
  stderrTail?: string;
}

export type ProposalStatus = "checked" | "failed-checks" | "approved" | "rejected" | "published";

export interface PublicationRecord {
  manifest: import("@qorax/core").CapabilityManifest;
  manifestHash: Hex;
  manifestSignature: Hex;
  versionKey: Hex;
  providerAgentId: string;
  bundleStorage: "chain" | "store";
  bundleTx?: string;
  windowTx?: string;
  publishTx: string;
  gasUsed: string;
  verified: boolean;
  verifyChecks: { name: string; ok: boolean; detail?: string }[];
  at: string;
}

export interface CapabilityMatch {
  capabilityId: string;
  version: string;
  title: string;
  description: string;
  priceQor: string;
  source: string;
  score: number;
}

export interface ProposalRecord {
  id: string;
  kind: "tool" | "workflow";
  createdAt: string;
  updatedAt: string;
  status: ProposalStatus;
  /** What the requester needed, in their words (tools only). */
  need?: string;
  bundle: Bundle;
  artifactHash: Hex;
  bundleBytes: number;
  priceQor: string;
  checks: CheckResult[];
  quarantine?: QuarantineReport;
  /** Registry search done before generating. */
  matches?: CapabilityMatch[];
  /** The proposal this one revises (a new version or edited code). */
  revises?: string;
  review?: { decision: "approved" | "rejected"; at: string; note?: string; by: string };
  publication?: PublicationRecord;
  /** Plain-language labels, e.g. "template-generated, not written by a model". */
  notes: string[];
}

/** The gateway's built-in capability shape (apps/gateway/src/capabilities.ts), structurally. */
export interface GatewayCapabilityShape {
  id: string;
  version: string;
  title: string;
  description: string;
  priceUqor: string;
  allowedDestinations: string[];
  x402: boolean;
}
