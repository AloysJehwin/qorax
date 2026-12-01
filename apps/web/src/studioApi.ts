/**
 * Client for the Agent Factory API (/api/factory on the control API or the hosted function).
 * Locally the control API keeps proposals; online the backend is stateless, so this browser
 * keeps each proposal's sealed token (it can't change what was checked: the token is HMAC'd).
 */
import { CONTROL_URL, accessCode } from "./api.ts";

export interface Check {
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

export interface Quarantine {
  ran: boolean;
  passed: number;
  failed: number;
  results: TestOutcome[];
  backend?: string;
  isolation?: string;
  durationMs?: number;
  rejected?: string[];
  error?: string;
}

export interface Manifest {
  capabilityId: string;
  version: string;
  providerId: string;
  artifactHash: string;
  inputSchemaHash: string;
  requiredPermissions: string[];
  allowedDestinations: string[];
  pricing: { amount: string };
  runtimeProfile: string;
  x402: { payTo: string; resource: string; maxAmountRequired: string };
}

export interface Publication {
  manifest: Manifest;
  manifestHash: string;
  versionKey: string;
  providerAgentId: string;
  bundleStorage: "chain" | "store";
  bundleTx?: string;
  windowTx?: string;
  publishTx: string;
  gasUsed: string;
  verified: boolean;
  verifyChecks: { name: string; ok: boolean; detail?: string }[];
}

export interface Bundle {
  kind: "tool" | "workflow";
  capabilityId: string;
  version: string;
  title: string;
  description: string;
  code?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  tests?: { name: string; input: unknown; expect?: unknown; expectError?: boolean }[];
  workflow?: {
    goalTemplate: string;
    parameters: unknown;
    steps: { id: string; capability: string; version: string; purpose: string; input: unknown; priceQor: string }[];
    outputs: unknown;
    budget: { maxCalls: number; estimatedQor: string };
    provenance: { stripped: Record<string, number> };
  };
  docs: string;
  skill: string;
  permissions: { requiredPermissions: string[]; allowedDestinations: string[]; network: string; secrets: string };
  generator: { kind: string; name: string; model?: string };
}

export type ProposalStatus = "checked" | "failed-checks" | "approved" | "rejected" | "published";

export interface Proposal {
  id: string;
  kind: "tool" | "workflow";
  createdAt: string;
  status: ProposalStatus;
  need?: string;
  bundle: Bundle;
  artifactHash: string;
  bundleBytes: number;
  priceQor: string;
  checks: Check[];
  quarantine?: Quarantine;
  matches?: Match[];
  revises?: string;
  review?: { decision: string; at: string; note?: string; by: string };
  publication?: Publication;
  notes: string[];
}

export interface Match {
  capabilityId: string;
  version: string;
  title: string;
  description: string;
  priceQor: string;
  score: number;
}

export interface FactoryStatus {
  mode: "local" | "hosted";
  stateless: boolean;
  generator: "claude" | "template" | "none";
  sandbox: boolean;
  provider: string;
  creator: string;
  reviewer: string;
  trial: boolean;
}

export interface PublishedVersion {
  version: string;
  status: "active" | "deprecated" | "revoked";
  latest: boolean;
  manifestHash: string;
  artifactHash: string;
  runtimeProfile: string;
  priceQor: string;
  payTo: string;
  publishedAt: number;
}

export interface PublishedCapability {
  capabilityId: string;
  kind: "tool" | "workflow";
  latestVersion?: string;
  versions: PublishedVersion[];
}

export interface View {
  record: Proposal;
  token: string;
}

export class FactoryApiError extends Error {
  constructor(
    message: string,
    readonly checks?: Check[],
  ) {
    super(message);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${CONTROL_URL}/api/factory${path}`, init);
  const body = (await res.json().catch(() => ({}))) as T & { ok?: boolean; reason?: string; checks?: Check[] };
  if (!res.ok || body.ok === false) throw new FactoryApiError(body.reason ?? `HTTP ${res.status}`, body.checks);
  return body;
}

const post = <T>(path: string, body: unknown) => {
  const code = accessCode.get();
  return call<T>(path, { method: "POST", headers: { "content-type": "application/json", ...(code ? { "x-qorax-access": code } : {}) }, body: JSON.stringify(body) });
};

const ref = (v: Pick<View, "record" | "token">) => ({ id: v.record.id, token: v.token });

export const studioApi = {
  status: () => call<FactoryStatus>("/status"),
  proposals: () => call<{ proposals: Proposal[]; stateless: boolean }>("/proposals"),
  search: (need: string) => post<{ matches: Match[]; fits?: Match }>("/search", { need }),
  propose: (need: string, force: boolean) => post<View>("/propose", { need, force }),
  revise: (v: View, code: string) => post<View>("/revise", { ...ref(v), code }),
  skill: (body: { taskId?: string; task?: unknown; capabilityId?: string }) => post<View>("/skill", body),
  approve: (v: View, note: string) => post<View>("/approve", { ...ref(v), note }),
  reject: (v: View, note: string) => post<View>("/reject", { ...ref(v), note }),
  publish: (v: View) => post<View & { steps: string[] }>("/publish", ref(v)),
  published: () => call<{ capabilities: PublishedCapability[] }>("/published"),
  revoke: (capabilityId: string, version: string, reason: string) => post<{ url: string; windowUrl?: string }>("/revoke", { capabilityId, version, reason }),
  rollback: (capabilityId: string, version: string) => post<{ url: string; windowUrl?: string }>("/rollback", { capabilityId, version }),
  tryIt: (capability: string, input: unknown) => post<{ result: { result: unknown; receipt?: { amountWei: string }; note: string } }>("/try", { capability, input }),
};

/** Online, this browser keeps the sealed proposal tokens (newest first). */
const KEY = "qorax.factory.proposals";
export const localProposals = {
  list(): View[] {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? "[]") as View[];
    } catch {
      return [];
    }
  },
  save(v: View): View[] {
    const rest = localProposals.list().filter((x) => x.record.id !== v.record.id);
    const next = [v, ...rest].slice(0, 30);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // storage full or unavailable: keep it for this page only
    }
    return next;
  },
};
