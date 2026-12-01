/** Render a report for a terminal, and send new serious findings to an optional webhook. */
import type { Finding, SentinelReport, Severity } from "./types.ts";

const MARK: Record<Severity, string> = { critical: "CRIT", high: "HIGH", medium: "MED ", low: "LOW ", info: "info" };

export function formatReport(r: SentinelReport, opts: { minSeverity?: Severity } = {}): string {
  const order: Severity[] = ["critical", "high", "medium", "low", "info"];
  const min = order.indexOf(opts.minSeverity ?? "info");
  const lines: string[] = [];
  lines.push(`Qore Sentinel · ${r.network.chainId} · ${r.generatedAt} · ${r.tookMs} ms`);
  lines.push(
    `scanned blocks ${r.scanned.fromBlock}..${r.scanned.toBlock} (${r.scanned.chunks} chunks${r.scanned.complete ? "" : ", INCOMPLETE"}), ${r.scanned.rpcCalls} reads, ${r.scanned.rateLimited} rate-limited`,
  );
  lines.push(
    `findings: ${order.map((s) => `${r.summary[s]} ${s}`).join(", ")} · checks ${r.summary.checksPassed}/${r.summary.checks} held`,
  );
  lines.push("");
  lines.push("checks");
  for (const c of r.checks) lines.push(`  ${c.ok ? "ok  " : "FAIL"} [${c.area}] ${c.name} (${c.detail})`);
  lines.push("");
  lines.push("findings");
  const shown = r.findings.filter((f) => order.indexOf(f.severity) <= min);
  if (!shown.length) lines.push("  none");
  for (const f of shown) {
    lines.push(`  ${MARK[f.severity]} [${f.area}] ${f.title}`);
    if (f.detail) lines.push(`       ${f.detail}`);
    for (const e of f.evidence.slice(0, 4)) lines.push(`       - ${e.label}${e.value ? `: ${e.value}` : ""}${e.url ? `  ${e.url}` : ""}`);
  }
  lines.push("");
  const a = r.authorizations;
  lines.push(`authorizations: ${a.openTasks} open escrow task(s), ${a.activeGrants} active grant(s), ${a.activeLinks} active spending link(s), ${a.liveWindows} live window(s)`);
  for (const w of a.windows) lines.push(`  window ${w.role.padEnd(7)} ${w.live ? "LIVE" : "none"} ${w.live ? `${w.remainingTxs} txs, ${w.remainingBlocks} blocks, targets ${w.allowedTargets.join(", ") || "ANY"}` : ""}`);
  for (const l of a.links) lines.push(`  link ${l.pubkeyHex.slice(0, 16)}… ${l.revoked ? "revoked" : l.active ? "active" : "expired"} per-tx ${Number(l.perTxUqor ?? 0) / 1e6} QOR, daily ${Number(l.dailyUqor ?? 0) / 1e6} QOR, until ${new Date(l.expiresAt * 1000).toISOString()}`);
  const s = r.escrow.signatures;
  lines.push(`receipts: ${r.escrow.charges.length} charges on chain, signatures ${s.verified} verified / ${s.failed} failed / ${s.skipped} unchecked; saved receipts ${r.escrow.localReceipts.verified}/${r.escrow.localReceipts.files} verified`);
  lines.push(`registry: ${r.registry.capabilities.length} capability version(s), ${r.registry.identities.length} identit(ies); policy: ${r.policy.grants.length} grant(s), ${r.policy.anchors.length} receipt anchor(s)`);
  lines.push(`gateway audit (${r.gateway.source}): ${Object.entries(r.gateway.counts).map(([k, v]) => `${k} ${v}`).join(", ") || "no events"}`);
  lines.push(`rollup: ${r.rollup.mode}; ${r.rollup.audits.length} audit(s); ${r.rollup.note}`);
  for (const n of r.notes) lines.push(`note: ${n}`);
  return lines.join("\n");
}

/** Only https webhooks, so a misconfiguration can't post findings in clear text. */
export function webhookUrl(env: NodeJS.ProcessEnv = process.env): URL | undefined {
  const raw = env.SENTINEL_WEBHOOK_URL?.trim();
  if (!raw) return undefined;
  const u = new URL(raw);
  if (u.protocol !== "https:") throw new Error("SENTINEL_WEBHOOK_URL must be https");
  return u;
}

/**
 * POST the critical and high findings not alerted before. The body works with Slack and
 * Discord incoming webhooks (`text` / `content`) and carries the findings as JSON too.
 */
export async function alertNew(
  r: SentinelReport,
  sent: Set<string>,
  opts: { url?: URL; fetch?: typeof fetch; min?: Severity } = {},
): Promise<Finding[]> {
  const order: Severity[] = ["critical", "high", "medium", "low", "info"];
  const min = order.indexOf(opts.min ?? "high");
  const fresh = r.findings.filter((f) => order.indexOf(f.severity) <= min && !sent.has(f.id));
  if (!fresh.length || !opts.url) return fresh;
  const text = [`Qore Sentinel on ${r.network.chainId}: ${fresh.length} new finding(s)`, ...fresh.map((f) => `• [${f.severity}] ${f.title}`)].join("\n");
  const res = await (opts.fetch ?? fetch)(opts.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, content: text, findings: fresh }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}`);
  for (const f of fresh) sent.add(f.id);
  return fresh;
}
