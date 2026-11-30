/** Client for the owner's local control API (apps/control). */

const params = new URLSearchParams(window.location.search);
export const CONTROL_URL = params.get("api") ?? import.meta.env.VITE_CONTROL_URL ?? "http://127.0.0.1:8788";

export interface Capability {
  id: string;
  title: string;
  description: string;
  priceUqor: string;
}

export interface Status {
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
}

export interface NewTask {
  goal: string;
  capabilities: string[];
  budgetQor: string;
  perCallQor: string;
  hours: number;
  maxCalls: number;
  competitors?: string[];
}

export class ApiError extends Error {}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${CONTROL_URL}${path}`, init);
  const body = (await res.json().catch(() => ({}))) as T & { ok?: boolean; reason?: string };
  if (!res.ok) throw new ApiError(body.reason ?? `HTTP ${res.status}`);
  return body;
}

const post = <T>(path: string, body: unknown) =>
  call<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export const api = {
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
