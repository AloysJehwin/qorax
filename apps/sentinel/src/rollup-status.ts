/**
 * The rollup watchtower's state, as `pnpm rollup status` reports it: read from what the
 * watchtower saved in apps/rollup/data (audits of live rollups, history re-judgements,
 * the last simulated demo). Reading the files keeps the Sentinel free of the RDK.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { RollupView } from "./types.ts";

type Json = Record<string, unknown>;

/** The receipt ids the last rollup run settled (its accounting links), for the cross-venue check. */
export function readRollupLinks(dataDir: string | undefined): { receiptId: string; taskId: string; status: string; source: string }[] {
  if (!dataDir || !existsSync(dataDir)) return [];
  const demo = readdirSync(dataDir)
    .filter((f) => f.startsWith("demo-") && f.endsWith(".json"))
    .map((f) => ({ f, t: statSync(resolve(dataDir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t)[0];
  if (!demo) return [];
  try {
    const j = JSON.parse(readFileSync(resolve(dataDir, demo.f), "utf8")) as { links?: { receiptId: string; taskId: string; status: string }[] };
    return (j.links ?? []).map((l) => ({ receiptId: l.receiptId, taskId: l.taskId, status: l.status, source: demo.f }));
  } catch {
    return [];
  }
}

export function readRollupStatus(dataDir: string | undefined, explorer: string, env: NodeJS.ProcessEnv = process.env): RollupView {
  const rollupId = env.ROLLUP_ID?.trim() || null;
  const mode: RollupView["mode"] = rollupId ? "testnet" : "simulated";
  if (!dataDir || !existsSync(dataDir)) {
    return {
      mode: dataDir ? mode : "unknown",
      rollupId,
      audits: [],
      frauds: [],
      note: "No watchtower data here (apps/rollup/data). Run pnpm rollup audit <id> or pnpm rollup demo locally.",
    };
  }
  const files = readdirSync(dataDir).filter((f) => f.endsWith(".json"));
  const latest = (prefix: string): Json[] =>
    files
      .filter((f) => f.startsWith(prefix))
      .map((f) => ({ f, t: statSync(resolve(dataDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .flatMap((x) => {
        try {
          return [JSON.parse(readFileSync(resolve(dataDir, x.f), "utf8")) as Json];
        } catch {
          return [];
        }
      });
  const demo = latest("demo-")[0];
  const steps = (demo?.steps as { ok: boolean }[] | undefined) ?? [];
  const audits = latest("audit-").map((a) => ({
    rollupId: String(a.rollupId),
    checkedAt: String(a.checkedAt),
    verdicts: ((a.reports as { verdict: string }[] | undefined) ?? []).reduce<Record<string, number>>((m, x) => ({ ...m, [x.verdict]: (m[x.verdict] ?? 0) + 1 }), {}),
  }));
  const frauds = latest("history-").flatMap((h) =>
    ((h.history as { verdict: string; submission: { txHash: string }; upheldOnChain?: { txHash: string } }[] | undefined) ?? [])
      .filter((x) => x.verdict === "fraud")
      .map((x) => ({
        rollupId: String(h.rollupId),
        submitted: `${explorer}/tx/${x.submission.txHash}`,
        ...(x.upheldOnChain ? { upheld: `${explorer}/tx/${x.upheldOnChain.txHash}` } : {}),
      })),
  );
  return {
    mode,
    rollupId,
    ...(demo
      ? {
          demo: {
            rollupId: String(demo.rollupId),
            charges: Number(demo.charges ?? 0),
            violations: (demo.violations as string[] | undefined) ?? [],
            stepsOk: steps.filter((s) => s.ok).length,
            steps: steps.length,
          },
        }
      : {}),
    audits,
    frauds,
    note: rollupId
      ? `Rollup ${rollupId} is registered on the testnet.`
      : "Qorax has no registered rollup (10,000 QOR stake): payments settle in TaskEscrow on L1. The watchtower audits other teams' live rollups read-only; the full Qorax flow runs as a labelled local simulation.",
  };
}
