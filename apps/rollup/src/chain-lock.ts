/**
 * The shared testnet lock, in process. Several agents sign with the same accounts, so every
 * signing step takes the lock directory first (the same protocol as the scratchpad's
 * chain-lock.mjs: mkdir, write our pid, steal it only from a dead holder). A long-running
 * sequencer holds it only while it signs and sends one transaction, never in between.
 *
 * Off unless QORAX_CHAIN_LOCK names the lock directory.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Nesting depth in this process: an inner call runs under the outer call's lock. */
let depth = 0;

export async function withChainLock<T>(fn: () => Promise<T>, dir = process.env.QORAX_CHAIN_LOCK?.trim(), log?: (s: string) => void): Promise<T> {
  if (!dir) return fn();
  if (depth > 0) {
    depth++;
    try {
      return await fn();
    } finally {
      depth--;
    }
  }
  const started = Date.now();
  let announced = false;
  for (;;) {
    try {
      mkdirSync(dir);
      writeFileSync(`${dir}/pid`, String(process.pid));
      break;
    } catch {
      let holder = 0;
      try {
        holder = Number(readFileSync(`${dir}/pid`, "utf8"));
      } catch {
        // being created
      }
      if (holder && !alive(holder)) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - started > 30 * 60_000) throw new Error("chain lock: waited 30 min, giving up");
      if (!announced) {
        log?.(`chain lock held by pid ${holder}; waiting`);
        announced = true;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  depth++;
  try {
    return await fn();
  } finally {
    depth--;
    rmSync(dir, { recursive: true, force: true });
  }
}
