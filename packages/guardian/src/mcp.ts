/**
 * What the Qore Connect MCP server's Guardian tools read (apps/mcp/src/server.ts):
 * guardian_status, guardian_decisions and propose_mandate. Read-only, except that
 * propose_mandate returns a link: only the owner, in the console or their wallet, sets a mandate.
 */
import { createHash } from "node:crypto";
import type { GuardianHistory } from "./history.ts";
import { MANDATE_PROPOSAL_TTL, sealMandateProposal, validateMandateDraft, type MandateProposal } from "./proposal.ts";
import type { Decision, MandateDraft } from "./types.ts";
import type { GuardianViews } from "./views.ts";

/** A dedicated HMAC key for mandate proposals, derived from a server secret (e.g. the owner's key). */
export const guardianProposalKey = (secret: string): Uint8Array => new Uint8Array(createHash("sha256").update(`qorax:guardian-proposals:v1|${secret}`).digest());

export interface GuardianMcpSource {
  status(): Promise<Record<string, unknown>>;
  decisions(limit: number): Promise<Decision[]>;
  proposeMandate(draft: MandateDraft, o?: { vault?: string; rationale?: string }): Promise<{ token: string; approvalUrl: string; proposal: MandateProposal; card: string[] }>;
}

export function guardianMcpSource(o: { views: GuardianViews; history: GuardianHistory; proposalKey: Uint8Array; approvalUrl: (token: string) => string }): GuardianMcpSource {
  return {
    async status() {
      const [mandates, positions] = await Promise.all([o.views.mandates(), o.views.positions()]);
      const ticks = o.history.ticks(1);
      return {
        note: "qETH and qUSD are testnet test tokens with no value; the oracle price is real ETH/USD.",
        mandates,
        positions,
        agents: o.history.agents(),
        latestTick: ticks[0] ?? null,
        lastSession: o.history.sessions()[0] ?? null,
        historySource: o.history.source,
      };
    },
    async decisions(limit) {
      const local = o.history.decisions(limit);
      const chain = await o.views.chainDecisions().catch(() => []);
      const have = new Set(local.flatMap((d) => (d.txHash ? [d.txHash.toLowerCase()] : [])));
      return [...local, ...chain.filter((d) => !d.txHash || !have.has(d.txHash.toLowerCase()))].sort((a, b) => b.at - a.at).slice(0, limit);
    },
    async proposeMandate(draft, extra = {}) {
      const problem = validateMandateDraft(draft);
      if (problem) throw new Error(problem);
      const now = Math.floor(Date.now() / 1000);
      const proposal: MandateProposal = {
        kind: "qorax-mandate-proposal",
        draft,
        ...(extra.vault ? { vault: extra.vault } : {}),
        ...(extra.rationale ? { rationale: extra.rationale.slice(0, 500) } : {}),
        createdAt: now,
        approveBy: now + MANDATE_PROPOSAL_TTL,
      };
      const token = sealMandateProposal(o.proposalKey, proposal);
      const card = [
        `Pool ${draft.pool} (testnet test tokens)`,
        `At most ${draft.maxPerTx} qUSD per trade and ${draft.maxPerDay} qUSD per UTC day`,
        `Worst execution ${draft.maxSlippageBps} bps below the post-quantum oracle price`,
        draft.cashOut.kind === "price-below" ? `Sell all qETH if ETH/USD falls below ${draft.cashOut.price}` : "No cash-out rule",
        `Paid data: at most ${draft.dataBudgetQor} QOR (${draft.maxDataCalls} calls at ${draft.dataPerCallQor} QOR), enforced by the agent`,
        `Expires ${draft.expiryHours} h after you set it`,
        "Not allowed: withdrawals, other pools, other executors. You can pause, revoke or withdraw at any time.",
      ];
      return { token, approvalUrl: o.approvalUrl(token), proposal, card };
    },
  };
}
