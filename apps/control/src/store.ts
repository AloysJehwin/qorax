import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type TaskStatus = "funding" | "granting" | "running" | "done" | "failed" | "closed";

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

export interface TaskRecord {
  /** The TaskEscrow task id (bytes32 hex). */
  id: string;
  goal: string;
  capabilities: string[];
  budgetQor: string;
  perCallQor: string;
  hours: number;
  maxCalls: number;
  competitors?: string[];
  createdAt: string;
  /** Unix seconds. */
  expiresAt: number;
  status: TaskStatus;
  error?: string;
  steps: TaskStep[];
  fundUrl?: string;
  closeUrl?: string;
  settlements: Settlement[];
  deliverables?: { dir: string; mode: string; deckTitle: string; slides: number };
}

/** Task history in memory, mirrored to a JSON file so a restart keeps it. */
export class TaskStore {
  private readonly tasks = new Map<string, TaskRecord>();

  constructor(private readonly file?: string) {
    if (file && existsSync(file)) {
      for (const t of JSON.parse(readFileSync(file, "utf8")) as TaskRecord[]) {
        // A run cannot survive a restart of the process that was driving it.
        if (t.status === "funding" || t.status === "granting" || t.status === "running") {
          t.status = "failed";
          t.error = "the control API restarted during this run";
        }
        this.tasks.set(t.id, t);
      }
    }
  }

  list(): TaskRecord[] {
    return [...this.tasks.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): TaskRecord | undefined {
    return this.tasks.get(id);
  }

  /** The task currently being driven, if any: one at a time keeps nonces and windows simple. */
  active(): TaskRecord | undefined {
    return this.list().find((t) => t.status === "funding" || t.status === "granting" || t.status === "running");
  }

  put(t: TaskRecord): TaskRecord {
    this.tasks.set(t.id, t);
    this.save();
    return t;
  }

  update(id: string, patch: Partial<TaskRecord>): TaskRecord {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`no task ${id}`);
    Object.assign(t, patch);
    this.save();
    return t;
  }

  step(id: string, kind: string, message: string, url?: string): void {
    const t = this.tasks.get(id);
    if (!t) return;
    t.steps.push({ at: new Date().toISOString(), kind, message, ...(url ? { url } : {}) });
    this.save();
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.list(), null, 2));
    renameSync(tmp, this.file);
  }
}
