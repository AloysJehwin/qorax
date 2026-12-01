import { analyze } from "./analyze.ts";
import { collectFacts, type SentinelConfig } from "./collect.ts";
import type { AuditEventView, SentinelReport } from "./types.ts";

/** One full Sentinel pass: read the chain and the artifacts, then judge them. */
export async function runSentinel(cfg: SentinelConfig): Promise<SentinelReport> {
  const startedAt = Date.now();
  const facts = await collectFacts(cfg);
  return analyze(facts, { startedAt });
}

/** The audit stream of a gateway that serves GET /v1/events/recent (the local gateway, or the hosted in-process one). */
export function gatewayAuditSource(baseUrl: string, fetchImpl: typeof fetch = fetch, label = baseUrl) {
  return async (): Promise<{ source: string; events: AuditEventView[] } | null> => {
    const r = await fetchImpl(`${baseUrl}/v1/events/recent`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error(`gateway answered HTTP ${r.status}`);
    const body = (await r.json()) as { events?: AuditEventView[] };
    return { source: label, events: (body.events ?? []).map(({ id, at, kind, taskId, actor, message }) => ({ id, at, kind, taskId, actor, message })) };
  };
}
