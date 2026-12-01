/**
 * One team run for a task with an on-chain grant, wired to the real chain and gateway:
 * the lead's PolicyManager transactions (chainDelegator), a gateway client per team member,
 * the gateway's catalog, and settlement of every receipt in TaskEscrow from the lead's
 * account. Shared by `pnpm agent run` (cli.ts) and the hosted function (apps/hosted).
 */
import { registryClient, txUrl, windowStatus, type QoreNetwork, type UnifiedAccount } from "@qorax/core";
import type { Address, Hex } from "viem";
import type { Spreadsheet } from "./analysis.ts";
import { windowAdmits } from "./anchor.ts";
import { chainDelegator } from "./delegator.ts";
import { settleReceipt } from "./escrow.ts";
import { GatewayClient } from "./gateway-client.ts";
import { runTeam, type CapabilityInfo, type TeamOptions, type TeamResult } from "./team.ts";

export interface TeamTaskInput {
  net: QoreNetwork;
  /** The lead: the task's agent account (its own keys only). */
  lead: UnifiedAccount;
  escrow: Address;
  taskId: Hex;
  rootGrant: Hex;
  rootGrantUrl?: string;
  goal: string;
  gatewayUrl: string;
  /** The hosted build passes the in-process gateway here. */
  fetchImpl?: typeof fetch;
  competitors?: string[];
  spreadsheet?: Spreadsheet;
  escalation?: TeamOptions["escalation"];
  revokeCheck?: boolean;
  onTeam?: TeamOptions["onTeam"];
  onEvent?: TeamOptions["onEvent"];
  onSettled?: TeamOptions["onSettled"];
}

/** The gateway's capability list (id, version, price). */
export async function gatewayCatalog(gatewayUrl: string, fetchImpl: typeof fetch = fetch): Promise<CapabilityInfo[]> {
  const res = await fetchImpl(`${gatewayUrl}/v1/capabilities`);
  if (!res.ok) throw new Error(`the gateway's capability list failed: HTTP ${res.status}`);
  const body = (await res.json()) as { capabilities?: CapabilityInfo[] };
  return (body.capabilities ?? []).map(({ id, version, priceUqor }) => ({ id, version, priceUqor }));
}

/** Window targets for a team run: the run's own targets plus PolicyManager (delegate, revoke). */
export function teamWindowTargets(net: QoreNetwork, base: string[]): string[] {
  return [...new Set([...base, registryClient(net).addresses.policyManager])];
}

/** Lead transactions a team run may send: 3 delegations, the escalation, a revocation, settlements. */
export const TEAM_TXS = 10;

/** True when the lead's current window admits a team run of `txs` transactions to `targets`. */
export async function windowReady(net: QoreNetwork, lead: UnifiedAccount, targets: string[], txs: number): Promise<boolean> {
  const w = await windowStatus(net, lead.cosmos);
  return w.live && w.remainingTxs >= BigInt(txs) && windowAdmits(w.allowedTargets, targets);
}

export async function runTeamTask(i: TeamTaskInput): Promise<TeamResult> {
  const fetchImpl = i.fetchImpl ?? fetch;
  const reg = registryClient(i.net);
  return runTeam({
    goal: i.goal,
    taskId: i.taskId,
    lead: i.lead,
    rootGrant: i.rootGrant,
    ...(i.rootGrantUrl ? { rootGrantUrl: i.rootGrantUrl } : {}),
    delegator: chainDelegator(reg, i.lead),
    gatewayFor: (signer) => new GatewayClient(i.gatewayUrl, signer, i.net.chainId, i.taskId, fetchImpl),
    catalog: await gatewayCatalog(i.gatewayUrl, fetchImpl),
    ...(i.spreadsheet ? { spreadsheet: i.spreadsheet } : {}),
    ...(i.competitors?.length ? { competitors: i.competitors } : {}),
    escalation: i.escalation ?? "simulate",
    revokeCheck: i.revokeCheck ?? false,
    settle: async (r) => {
      const s = await settleReceipt(i.net, i.lead, i.escrow, r);
      return s.ok ? { ok: true, txHash: s.txHash, url: txUrl(i.net, s.txHash), gasUsed: s.gasUsed.toString() } : { ok: false, reason: s.reason };
    },
    ...(i.onTeam ? { onTeam: i.onTeam } : {}),
    ...(i.onEvent ? { onEvent: i.onEvent } : {}),
    ...(i.onSettled ? { onSettled: i.onSettled } : {}),
  });
}
