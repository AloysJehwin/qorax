/**
 * Wiring for the two hosts: the local control API and the hosted function build their
 * GuardianApiDeps here, from what they already hold (accounts, gateway, sequencer).
 */
import { getAddress, type Address } from "viem";
import { defiClient, type QoreNetwork, type UnifiedAccount } from "@qorax/core";
import type { GuardianApiDeps } from "./api.ts";
import { GuardianHistory } from "./history.ts";
import { liveGuardianPorts, type LiveConfig } from "./live.ts";
import type { SessionOptions } from "./runner.ts";
import type { Hex } from "./types.ts";
import { GuardianViews } from "./views.ts";

export interface GuardianHostConfig extends Omit<LiveConfig, "vault"> {
  mode: "local" | "hosted";
  /** Local: the JSON file history persists to. Hosted: none (this instance's memory). */
  historyFile?: string;
  maxMinutes: number;
  sessionDefaults?: Partial<SessionOptions>;
  proposalKey?: Uint8Array;
  afterSession?: () => Promise<void>;
}

/** Session defaults from the environment (GUARDIAN_*). */
export function sessionDefaultsFromEnv(env: NodeJS.ProcessEnv = process.env): Partial<SessionOptions> {
  const num = (k: string) => (env[k]?.trim() && /^\d+$/.test(env[k]!.trim()) ? Number(env[k]) : undefined);
  const probe = env.GUARDIAN_PROBE?.trim();
  return {
    ...(num("GUARDIAN_RISK_EVERY") !== undefined ? { riskEvery: num("GUARDIAN_RISK_EVERY") } : {}),
    ...(num("GUARDIAN_MAX_TRADES") !== undefined ? { maxTrades: num("GUARDIAN_MAX_TRADES") } : {}),
    ...(num("GUARDIAN_REBALANCE_BPS") !== undefined ? { thresholds: { rebalanceBps: num("GUARDIAN_REBALANCE_BPS")! } } : {}),
    ...(probe === "simulate" || probe === "mine" || probe === "off" ? { probe } : {}),
  };
}

/** The same settings as CLI flags, for a session spawned by the control API. */
export function guardianFlagsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const pairs: [string, string | undefined][] = [
    ["--probe", env.GUARDIAN_PROBE?.trim()],
    ["--max-trades", env.GUARDIAN_MAX_TRADES?.trim()],
    ["--risk-every", env.GUARDIAN_RISK_EVERY?.trim()],
    ["--rebalance-bps", env.GUARDIAN_REBALANCE_BPS?.trim()],
    ["--cooldown", env.GUARDIAN_COOLDOWN_TICKS?.trim()],
  ];
  return pairs.flatMap(([f, v]) => (v && /^[a-z0-9]+$/i.test(v) ? [f, v] : []));
}

export function guardianDeps(c: GuardianHostConfig): GuardianApiDeps & { history: GuardianHistory } {
  const history = new GuardianHistory(c.historyFile);
  const dc = defiClient(c.net);
  const views = new GuardianViews(dc, getAddress(c.owner.evm), (vault, since) => history.dataSpentWei(vault, since));
  return {
    mode: c.mode,
    views,
    history,
    agentEvm: getAddress(c.agent.evm) as Hex,
    maxMinutes: c.maxMinutes,
    ...(c.sessionDefaults ? { sessionDefaults: c.sessionDefaults } : {}),
    ...(c.proposalKey ? { proposalKey: c.proposalKey } : {}),
    ...(c.afterSession ? { afterSession: c.afterSession } : {}),
    ports: async (vault?: Address) => liveGuardianPorts({ ...c, ...(vault ? { vault } : {}) }),
  };
}

export type { QoreNetwork, UnifiedAccount };
