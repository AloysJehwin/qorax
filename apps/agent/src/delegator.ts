/**
 * The lead agent's PolicyManager transactions, sent from its own account through its own
 * scoped window (which must admit PolicyManager). Every write is simulated first, so a
 * refusal comes back as the contract's own error without spending gas.
 */
import { policyManagerAbi, type RegistryClient, type UnifiedAccount } from "@qorax/core";
import type { Address, Hex } from "viem";
import type { Delegator } from "./team.ts";

/** Gas limit for the mined escalation attempt: it reverts early, and the chain bills half the limit at least. */
const ESCALATION_GAS = 200_000n;

export function chainDelegator(reg: RegistryClient, lead: UnifiedAccount): Delegator {
  return {
    readGrant: (h) => reg.getGrant(h),

    async delegate(parent, t) {
      const { grantHash, tx } = await reg.delegateGrant(lead, parent, t);
      return { grantHash, url: tx.url };
    },

    async escalate(parent, t, send) {
      const call = { address: reg.addresses.policyManager, abi: policyManagerAbi, functionName: "delegate", args: [parent, t] as const };
      const reason = await reg.simulate(lead.evm as Address, call);
      // Never mine an escalation the contract would accept.
      if (reason === null) return { refused: false, reason: "the contract would have accepted it, so it was not sent" };
      if (!send) return { refused: true, reason };
      const r = await reg.sendExpectingRevert(lead, call, ESCALATION_GAS);
      return { refused: r.status === "reverted", reason, url: r.url };
    },

    async revoke(h: Hex) {
      const tx = await reg.revokeGrant(lead, h);
      return { url: tx.url };
    },
  };
}
