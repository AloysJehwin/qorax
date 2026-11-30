import { EventEmitter } from "node:events";

export type AuditKind = "grant" | "invoke" | "blocked" | "redacted" | "receipt" | "error";

export interface AuditEvent {
  id: number;
  at: string;
  kind: AuditKind;
  taskId?: string;
  actor?: string;
  message: string;
  data?: Record<string, unknown>;
}

/** An in-memory audit trail the web UI streams (newest last). Never holds secrets. */
export class AuditLog {
  private readonly events: AuditEvent[] = [];
  private readonly bus = new EventEmitter();
  private nextId = 1;

  record(e: Omit<AuditEvent, "id" | "at">): AuditEvent {
    const event: AuditEvent = { id: this.nextId++, at: new Date().toISOString(), ...e };
    this.events.push(event);
    if (this.events.length > 500) this.events.shift();
    this.bus.emit("event", event);
    return event;
  }

  recent(limit = 100): AuditEvent[] {
    return this.events.slice(-limit);
  }

  subscribe(fn: (e: AuditEvent) => void): () => void {
    this.bus.on("event", fn);
    return () => this.bus.off("event", fn);
  }
}
