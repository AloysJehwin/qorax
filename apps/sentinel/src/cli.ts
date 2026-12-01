/**
 * Qore Sentinel, from the repo root:
 *
 *   pnpm sentinel scan [--json] [--min <severity>] [--save]   one pass over the chain and the local artifacts
 *   pnpm sentinel watch [--interval <s>] [--min <severity>]   rescan forever; new critical/high findings go to
 *                                                             SENTINEL_WEBHOOK_URL when it is set
 *   pnpm sentinel leaks [--live <url>]                        credential-leak scan of logs, receipts, task files,
 *                                                             deliverables and the built bundle
 *
 * Read-only: it signs nothing and needs no key.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { scanForLeaks } from "./leaks.ts";
import { REPO_ROOT, dataRoot, localConfig } from "./local.ts";
import { alertNew, formatReport, webhookUrl } from "./report.ts";
import { runSentinel } from "./scan.ts";
import type { Severity } from "./types.ts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const min = (opt("min") as Severity | undefined) ?? "info";
const dataDir = resolve(REPO_ROOT, "apps/sentinel/data");

const commands: Record<string, () => Promise<void>> = {
  async scan() {
    const report = await runSentinel(localConfig());
    if (flag("json")) console.log(JSON.stringify(report, null, 2));
    else console.log(formatReport(report, { minSeverity: min }));
    if (flag("save")) {
      mkdirSync(dataDir, { recursive: true });
      const file = resolve(dataDir, `scan-${Date.now()}.json`);
      writeFileSync(file, JSON.stringify(report, null, 2));
      console.error(`saved ${file}`);
    }
    if (report.summary.critical > 0) process.exitCode = 2;
  },

  async watch() {
    const interval = Number(opt("interval") ?? 60) * 1000;
    const url = webhookUrl();
    const sent = new Set<string>();
    console.log(`watching every ${interval / 1000} s${url ? `, alerts to ${url.host}` : " (no SENTINEL_WEBHOOK_URL: alerts print here only)"}`);
    for (;;) {
      try {
        const report = await runSentinel(localConfig());
        const fresh = await alertNew(report, sent, { url, min: "high" });
        if (!url) for (const f of fresh) sent.add(f.id);
        console.log(
          `${report.generatedAt}  ${report.summary.critical} critical, ${report.summary.high} high, ${report.summary.medium} medium · checks ${report.summary.checksPassed}/${report.summary.checks} · ${report.scanned.rpcCalls} reads`,
        );
        for (const f of fresh) console.log(`  NEW ${f.severity.toUpperCase()} [${f.area}] ${f.title}`);
      } catch (e) {
        console.error(`scan failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      await new Promise((r) => setTimeout(r, interval));
    }
  },

  async leaks() {
    const r = await scanForLeaks({ root: REPO_ROOT, dataRoot: dataRoot(), liveUrl: opt("live") });
    console.log(`scanned ${r.filesScanned} files (${(r.bytesScanned / 1e6).toFixed(1)} MB) for ${r.secretsChecked} secret values held in the env files and the vault, and ${r.patterns.length} key patterns`);
    for (const t of r.targets) console.log(`  ${t.found === 0 ? "clean" : `${t.found} HIT(S)`}  ${t.name}: ${t.files} files${t.note ? ` (${t.note})` : ""}`);
    for (const h of r.hits) console.log(`  HIT ${h.kind} ${h.what} in ${h.file}`);
    if (r.hits.length) process.exitCode = 1;
  },
};

const cmd = commands[args[0] ?? "scan"];
if (!cmd) {
  console.error("Use: pnpm sentinel scan [--json] [--min high] [--save] | watch [--interval 60] | leaks [--live <url>]");
  process.exit(1);
}
await cmd();
