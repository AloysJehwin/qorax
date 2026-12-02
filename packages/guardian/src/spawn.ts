/**
 * Local sessions run in their own process: the control API starts the guardian CLI (which
 * holds the agent's key; the control API never does) and relays its NDJSON events.
 * Stopping sends SIGINT: the CLI stops buying, flushes the L2 batch and seals the report.
 */
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { GuardianEvent, SessionRequest } from "./types.ts";

export interface SpawnOptions {
  /** The repository root. */
  root: string;
  /** Extra environment for the CLI (GATEWAY_URL, L2_SEQUENCER_URL, ...). */
  env?: Record<string, string | undefined>;
  /** Extra CLI flags (e.g. ["--probe", "simulate"]). */
  flags?: string[];
  log?: (s: string) => void;
}

export function spawnGuardianSession(o: SpawnOptions) {
  return (req: SessionRequest & { sessionId: string }, emit: (e: GuardianEvent) => void, signal: AbortSignal): Promise<void> =>
    new Promise((done, fail) => {
      const args = [
        "--import",
        "tsx",
        resolve(o.root, "packages/guardian/src/cli.ts"),
        "session",
        "--json",
        "--no-history",
        "--session-id",
        req.sessionId,
        "--minutes",
        String(req.minutes),
        "--tick",
        String(req.tickSeconds),
        ...(req.vault ? ["--vault", req.vault] : []),
        ...(o.flags ?? []),
      ];
      const child = spawn(process.execPath, args, { cwd: o.root, env: { ...process.env, ...o.env }, stdio: ["ignore", "pipe", "pipe"] });
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        if (!line.startsWith("{")) return;
        try {
          emit(JSON.parse(line) as GuardianEvent);
        } catch {
          // not an event
        }
      });
      let err = "";
      child.stderr.on("data", (b: Buffer) => {
        err = (err + b.toString()).slice(-2000);
        o.log?.(b.toString().trimEnd());
      });
      const stop = () => child.kill("SIGINT");
      signal.addEventListener("abort", stop, { once: true });
      child.on("error", fail);
      child.on("close", (code) => {
        signal.removeEventListener("abort", stop);
        if (code === 0 || signal.aborted) done();
        else fail(new Error(`the guardian process stopped (${code}): ${err.trim().split("\n").pop() ?? ""}`));
      });
    });
}
