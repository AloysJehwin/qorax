import { EventEmitter } from "node:events";

/** credential: the vault released or refused a provider key (never its value). payment: an x402 payment was accepted. factory: Agent Factory signing and sandboxed runs. delegation: a child agent was admitted under its on-chain child grant. */
export type AuditKind = "grant" | "invoke" | "blocked" | "redacted" | "receipt" | "error" | "credential" | "payment" | "factory" | "delegation";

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
