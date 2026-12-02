/**
 * What the Guardian remembers between requests: the events of its sessions, from which the
 * console's ticks, decisions and agent cards are derived. Locally it is a JSON file in the
 * control API's data directory; hosted it is this function instance's memory only (the API
 * adds what the chain can rebuild, see api.ts).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Decision, GuardianAgent, GuardianEvent, Hex, OracleTick, SessionSummary } from "./types.ts";

const MAX_EVENTS = 20_000;

export class GuardianHistory {
  private events: GuardianEvent[] = [];
  private timer: NodeJS.Timeout | undefined;
  /** Live session state, for the agent cards. */
  running: { sessionId: string; stage: GuardianAgent["status"]; role: GuardianAgent["role"] } | undefined;

  constructor(
    /** JSON file to persist to; undefined keeps it in memory. */
    readonly file?: string,
    readonly source: "local-store" | "this-instance" = file ? "local-store" : "this-instance",
  ) {
    if (file && existsSync(file)) {
      try {
        const j = JSON.parse(readFileSync(file, "utf8")) as { events?: GuardianEvent[] };
        this.events = Array.isArray(j.events) ? j.events : [];
      } catch {
        this.events = [];
      }
    }
  }

  record(e: GuardianEvent): void {
    if (e.type === "sealed") {
      // The session report holds every decision of the session: they are sealed with it.
      for (const x of this.events) if (x.type === "decision" && x.sessionId === e.sessionId) Object.assign(x, { tokenId: e.tokenId, registry: e.registry });
    }
    if (e.type === "l2batch" && e.receiptIds?.length) {
      // The ticks those payments bought are now on L1, in this batch.
      const ids = new Set(e.receiptIds.map((x) => x.toLowerCase()));
      for (const x of this.events) {
        if (x.type === "tick" && x.l2ReceiptId && ids.has(x.l2ReceiptId.toLowerCase())) x.l2 = { txId: x.l2ReceiptId as Hex, status: e.status === "final" ? "final" : "posted", batchIndex: e.index };
      }
    }
    this.events.push(e);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    if (e.type === "tick") this.running = { sessionId: e.sessionId, stage: "watching", role: "watcher" };
    else if (e.type === "analysis") this.running = { sessionId: e.sessionId, stage: "computing", role: "analyst" };
    else if (e.type === "trade" || e.type === "refusal") this.running = { sessionId: e.sessionId, stage: "executing", role: "executor" };
    else if (e.type === "done") this.running = undefined;
    this.persist();
  }

  private persist(): void {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => this.flushNow(), 500);
    this.timer.unref?.();
  }

  flushNow(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, events: this.events }));
    renameSync(tmp, this.file);
  }

  all(): readonly GuardianEvent[] {
    return this.events;
  }

  /** Paid oracle ticks, newest last. */
  ticks(limit = 200, pair = "ETH/USD"): OracleTick[] {
    const out: OracleTick[] = [];
    for (const e of this.events) {
      if (e.type !== "tick" || e.pair !== pair) continue;
      const { type: _t, seq: _s, ...tick } = e;
      out.push(tick);
    }
    return out.slice(-limit);
  }

  /** Decisions, newest first. */
  decisions(limit = 100): Decision[] {
    const out: Decision[] = [];
    for (const e of this.events) {
      if (e.type !== "decision") continue;
      const { type: _t, ...d } = e;
      out.push(d);
    }
    return out.reverse().slice(0, limit);
  }

  sessions(): SessionSummary[] {
    return this.events.flatMap((e) => (e.type === "done" ? [e.summary] : [])).reverse();
  }

  /** L2 data spend recorded for `vault` since `sinceMs` (wei). */
  dataSpentWei(vault: string, sinceMs = 0): bigint {
    const sessions = new Set(this.events.flatMap((e) => (e.type === "done" && e.summary.vault.toLowerCase() === vault.toLowerCase() ? [e.summary.sessionId] : [])));
    // Sessions still running (no "done" yet) count too.
    for (const e of this.events) if (e.type === "setup" && !sessions.has(e.sessionId)) sessions.add(e.sessionId);
    let wei = 0n;
    for (const e of this.events) {
      if ((e.type === "tick" || e.type === "snapshot") && sessions.has(e.sessionId) && e.at >= sinceMs) wei += BigInt(e.costUqor) * 10n ** 12n;
    }
    return wei;
  }

  /** The three roles, from what they last did. All three run under the agent's one key. */
  agents(agentEvm?: Hex): GuardianAgent[] {
    const dayStart = Math.floor(Date.now() / 86_400_000) * 86_400_000;
    const card = (role: GuardianAgent["role"]): GuardianAgent => {
      let last: number | undefined;
      let calls = 0;
      let spent = 0n;
      for (const e of this.events) {
        const mine =
          (role === "watcher" && (e.type === "tick" || e.type === "snapshot")) ||
          (role === "analyst" && e.type === "analysis") ||
          (role === "executor" && (e.type === "trade" || e.type === "refusal" || e.type === "sealed"));
        if (!mine) continue;
        last = e.at;
        if (e.at < dayStart) continue;
        if (role === "watcher" && (e.type === "tick" || e.type === "snapshot")) {
          calls++;
          spent += BigInt(e.costUqor);
        }
        if (role === "executor" && e.type === "trade") calls++;
        if (role === "analyst" && e.type === "analysis" && e.risk) calls++;
      }
      const failed = this.events.slice(-50).some((e) => e.type === "error" && e.stage === (role === "watcher" ? "watcher" : role === "executor" ? "probe" : "mandate"));
      const status: GuardianAgent["status"] = this.running ? (this.running.role === role ? this.running.stage : "watching") : failed ? "failed" : "idle";
      return { role, ...(agentEvm ? { address: agentEvm } : {}), status, ...(last ? { lastActionAt: last } : {}), callsToday: calls, ...(role === "watcher" ? { spentUqor: spent.toString() } : {}) };
    };
    return [card("watcher"), card("analyst"), card("executor")];
  }
}
