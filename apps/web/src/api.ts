/**
 * Client for the owner's control API: the local one (apps/control, background runs and
 * polling) or the hosted one (apps/hosted, each run streamed inside its request).
 */
import type { HostedEvent } from "./hostedTasks.ts";

const params = new URLSearchParams(window.location.search);
export const CONTROL_URL = params.get("api") ?? import.meta.env.VITE_CONTROL_URL ?? "http://127.0.0.1:8788";

const ACCESS_KEY = "qorax.access";
let accessMemory = "";
/** The hosted console's access code, kept for this browser session only. */
export const accessCode = {
  get(): string {
    try {
      return sessionStorage.getItem(ACCESS_KEY) ?? accessMemory;
    } catch {
      return accessMemory;
    }
  },
  set(code: string): void {
    accessMemory = code;
    try {
      sessionStorage.setItem(ACCESS_KEY, code);
    } catch {
      // session storage unavailable: memory only
    }
  },
};

export interface Capability {
  id: string;
  title: string;
  description: string;
  priceUqor: string;
}

export interface Status {
  /** "hosted": the Vercel backend, which streams runs and keeps no task history. */
  mode?: "local" | "hosted";
  accessRequired?: boolean;
  network: { name: string; chainId: string; evmChainId: number; explorer: string };
  escrow: string;
  provider: string;
  owner: { evm: string; cosmos: string; balance: string; pqcKey: string; window: { live: boolean; remainingTxs: string } };
  agent: {
    evm: string;
    cosmos: string;
    balance: string;
    pqcKey: string;
    window: { found: boolean; live: boolean; remainingTxs: string; allowedTargets: string[] };
    spendingKey: string | null;
  } | null;
  gateway: { online: boolean; url: string; cosmos: string | null; model: boolean; balance: string; capabilities: Capability[] };
  limits: { perTx: string; daily: string; permissions: string[]; expires: string; revoked: boolean; paymentsMade: string } | null;
}

export interface TaskStep {
  at: string;
  kind: string;
  message: string;
  url?: string;
}

export interface Settlement {
  capability: string;
  amountWei: string;
  txHash?: string;
  url?: string;
  gasUsed?: string;
  reason?: string;
  role?: string;
}

export interface Task {
  id: string;
  goal: string;
  capabilities: string[];
  budgetQor: string;
  perCallQor: string;
  hours: number;
  maxCalls: number;
  competitors?: string[];
  createdAt: string;
  expiresAt: number;
  status: "funding" | "granting" | "running" | "done" | "failed" | "closed";
  error?: string;
  steps: TaskStep[];
  fundUrl?: string;
  closeUrl?: string;
  settlements: Settlement[];
  deliverables?: { dir: string; mode: string; deckTitle: string; slides: number };
  /** Sealed delivery: one token per file, minted to the owner. */
  anchored?: DeliveredToken[];
  /** The task's root grant in PolicyManager and its recordGrant transaction. */
  policyGrant?: string;
  grantUrl?: string;
  /** The uploaded spreadsheet (metadata only). */
  spreadsheet?: { name: string; bytes: number; sha256: string };
  /** The agent team (apps/agent/src/team.ts TeamState). */
  team?: TeamState;
}

export type AgentRole = "lead" | "research" | "analysis" | "presentation";

export interface TeamAgent {
  role: AgentRole;
  name: string;
  address: string;
  keyFingerprint?: string;
  status: "idle" | "planning" | "delegated" | "working" | "settling" | "done" | "failed" | "revoked";
  grantHash?: string;
  grantUrl?: string;
  capabilities: string[];
  budgetWei: string;
  perCallWei: string;
  maxCalls: number;
  expiresAt?: number;
  calls: number;
  spentWei: string;
  settledWei: string;
  refusals: number;
  inputs: string[];
  output?: string;
}

export interface BlockedAction {
  at: string;
  role: AgentRole;
  action: string;
  refusedBy: "gateway" | "PolicyManager" | "TaskEscrow";
  reason: string;
  url?: string;
  probe?: boolean;
}

export interface TeamState {
  mode: "claude" | "scripted";
  note?: string;
  rootGrant: string;
  rootGrantUrl?: string;
  plan: { role: AgentRole; task: string; status: "pending" | "running" | "done" | "failed" }[];
  agents: TeamAgent[];
  blocked: BlockedAction[];
}

export interface DeliveredToken {
  name: string;
  tokenId: string;
  contentHash: string;
  sealedHash: string;
  uri: string;
  txHash: string;
  explorer: string;
  registry: string;
  storage: "chain" | "store";
  dataUrl?: string;
  sealedBytes: number;
  plainBytes: number;
}

export interface NewTask {
  goal: string;
  capabilities: string[];
  budgetQor: string;
  perCallQor: string;
  hours: number;
  maxCalls: number;
  competitors?: string[];
  /** One CSV or XLSX file for the analysis agent (base64). */
  spreadsheet?: SpreadsheetUpload;
}

export interface SpreadsheetUpload {
  name: string;
  base64: string;
  /** Bytes, for display. */
  size?: number;
}

export class ApiError extends Error {}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${CONTROL_URL}${path}`, init);
  const body = (await res.json().catch(() => ({}))) as T & { ok?: boolean; reason?: string };
  if (!res.ok) throw new ApiError(body.reason ?? `HTTP ${res.status}`);
  return body;
}

const writeHeaders = (): Record<string, string> => {
  const code = accessCode.get();
  return { "content-type": "application/json", ...(code ? { "x-qorax-access": code } : {}) };
};

const post = <T>(path: string, body: unknown) => call<T>(path, { method: "POST", headers: writeHeaders(), body: JSON.stringify(body) });

/**
 * Hosted backend: start a task and follow it. The response is one JSON event per line,
 * for as long as the run takes; a refusal (bad input, wrong access code) is plain JSON.
 */
async function streamTask(t: NewTask, onEvent: (e: HostedEvent) => void): Promise<void> {
  const res = await fetch(`${CONTROL_URL}/api/tasks`, { method: "POST", headers: writeHeaders(), body: JSON.stringify(t) });
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => ({}))) as { reason?: string };
    throw new ApiError(body.reason ?? `HTTP ${res.status}`);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += value;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line) as HostedEvent);
  }
  if (pending.trim()) onEvent(JSON.parse(pending) as HostedEvent);
}

export const api = {
  streamTask,
  status: (signal?: AbortSignal) => call<Status>("/api/status", { signal }),
  tasks: () => call<{ tasks: Task[] }>("/api/tasks").then((b) => b.tasks),
  task: (id: string) => call<Task>(`/api/tasks/${id}`),
  createTask: (t: NewTask) => post<{ id: string }>("/api/tasks", t),
  closeTask: (id: string) => post<{ url: string }>(`/api/tasks/${id}/close`, {}),
  setLimits: (l: { perTxQor: string; dailyQor: string; hours: number }) => post<{ url: string }>("/api/agent/limits", l),
  revokeLimits: () => post<{ url: string }>("/api/agent/revoke", {}),
  register: (who: "owner" | "agent" | "gateway") => post<{ message: string; url?: string }>("/api/setup/register", { who }),
  fileUrl: (id: string, name: "presentation.pptx" | "report.md") => `${CONTROL_URL}/api/tasks/${id}/files/${name}`,
};

export const qor = (uqor: string) => `${Number(uqor) / 1e6} QOR`;
export const qorFromWei = (wei: string) => Number(BigInt(wei) / 1_000_000_000_000n) / 1e6;
export const short = (s: string, n = 6) => (s.length > 2 * n + 3 ? `${s.slice(0, n + 2)}...${s.slice(-n)}` : s);
