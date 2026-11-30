import type { Task, TaskStep } from "./api.ts";

/**
 * Task history for the hosted backend, which keeps none: tasks live in this browser,
 * built from the events a task's request streams. Storage can be unavailable (private
 * windows, blocked site data); everything still works for the current page.
 */
export type HostedEvent =
  | { type: "task"; task: Task }
  | { type: "step"; step: TaskStep }
  | { type: "patch"; patch: Partial<Task> }
  | { type: "files"; pptxBase64: string; report: string }
  | { type: "end" };

export interface TaskFiles {
  pptxBase64: string;
  report: string;
}

const TASKS_KEY = "qorax.hosted.tasks";
const filesKey = (id: string) => `qorax.hosted.files.${id}`;

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: keep the in-memory copy.
  }
}

let tasks: Task[] = read<Task[]>(TASKS_KEY, []).map((t) =>
  // A run cannot resume after the page reloads; its request ended with the page.
  t.status === "funding" || t.status === "granting" || t.status === "running"
    ? { ...t, status: "failed", error: t.error ?? "the page was closed during this run; check the escrow and close it to refund" }
    : t,
);
const files = new Map<string, TaskFiles>();
const listeners = new Set<() => void>();

function changed(): void {
  write(TASKS_KEY, tasks.slice(0, 30));
  for (const fn of listeners) fn();
}

export const hostedTasks = {
  list: (): Task[] => tasks,

  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },

  /** Apply one streamed event to the task it belongs to. */
  apply(taskId: string, e: HostedEvent): void {
    if (e.type === "task") {
      tasks = [e.task, ...tasks.filter((t) => t.id !== e.task.id)];
    } else if (e.type === "files") {
      files.set(taskId, { pptxBase64: e.pptxBase64, report: e.report });
      write(filesKey(taskId), { pptxBase64: e.pptxBase64, report: e.report });
      return;
    } else if (e.type === "step") {
      tasks = tasks.map((t) => (t.id === taskId ? { ...t, steps: [...t.steps, e.step] } : t));
    } else if (e.type === "patch") {
      tasks = tasks.map((t) => (t.id === taskId ? { ...t, ...e.patch } : t));
    } else {
      return;
    }
    changed();
  },

  closed(taskId: string, url: string): void {
    const step: TaskStep = { at: new Date().toISOString(), kind: "closed", message: "Task closed: unused budget refunded to the owner", url };
    tasks = tasks.map((t) => (t.id === taskId ? { ...t, status: "closed", closeUrl: url, steps: [...t.steps, step] } : t));
    changed();
  },

  files(taskId: string): TaskFiles | undefined {
    if (!files.has(taskId)) {
      const stored = read<TaskFiles | null>(filesKey(taskId), null);
      if (stored) files.set(taskId, stored);
    }
    return files.get(taskId);
  },
};

/** Offer a file the browser already holds, without a server round trip. */
export function saveFile(name: string, data: Blob): void {
  const url = URL.createObjectURL(data);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function base64ToBlob(b64: string, type: string): Blob {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type });
}
