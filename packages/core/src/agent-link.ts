import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519";
import {
  EXECUTION_FAILED_EVENT,
  buildPhantomExecuteCosmos,
  fetchAuthNonce,
  fetchAuthenticators,
  fetchSpendingRules,
  linkAuthenticatorMsgs,
  revokeAuthenticatorMsg,
  signAuthenticatorLinkEd25519,
  type AuthenticatorWallet,
  type UnifiedAccount,
} from "@qorechain/sdk";
import type { QoreNetwork } from "./network.ts";
import { broadcastNative, waitForTx, type NativeTxResult } from "./tx.ts";

/**
 * Smart-account spending rules (x/abstractaccount, testnet). The owner links the
 * agent's ed25519 key to the owner's account with limits the chain enforces on
 * every payment: the agent never holds the owner's keys or money.
 */

export interface AgentKey {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export const newAgentKeyHex = (): string => randomBytes(32).toString("hex");

export function agentKeyFromHex(hex: string): AgentKey {
  const clean = hex.trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) throw new Error("the agent ed25519 key must be 64 hex characters");
  const secretKey = Uint8Array.from(Buffer.from(clean, "hex"));
  return { secretKey, publicKey: ed25519.getPublicKey(secretKey) };
}

export function agentWallet(key: AgentKey): AuthenticatorWallet {
  return {
    publicKey: key.publicKey,
    async signMessage(message: Uint8Array) {
      return { signature: ed25519.sign(message, key.secretKey) };
    },
  };
}

export interface AgentLimits {
  /** Largest single payment, uqor. */
  perTxUqor: bigint;
  /** Total per UTC day, uqor. */
  dailyUqor: bigint;
  /** The link expires after this many hours (at most 30 days). */
  expiresInHours: number;
  /** Default ["send"]: plain QOR payments only. */
  permissions?: string[];
  label?: string;
}

/** A possession proof for the agent key, as JSON-safe hex. Made on the agent side. */
export interface AgentLinkProof {
  scheme: "ed25519";
  pubkey: string;
  possessionProof: string;
  /** The owner account the proof is bound to. */
  account: string;
}

/**
 * Agent side: prove possession of the agent key for one owner account. The owner gets
 * only this proof and the public key, never the agent's secret.
 */
export function agentLinkProof(net: QoreNetwork, ownerAddress: string, key: AgentKey): AgentLinkProof {
  const p = signAuthenticatorLinkEd25519({ chainId: net.chainId, account: ownerAddress, privateKey: key.secretKey });
  return {
    scheme: "ed25519",
    pubkey: Buffer.from(p.pubkey).toString("hex"),
    possessionProof: Buffer.from(p.possessionProof).toString("hex"),
    account: ownerAddress,
  };
}

/** Owner side: link the agent key with on-chain limits. One owner transaction, signed hybrid. */
export async function linkAgent(net: QoreNetwork, owner: UnifiedAccount, proof: AgentLinkProof, limits: AgentLimits): Promise<NativeTxResult> {
  if (proof.account !== owner.cosmos) throw new Error(`the link proof was made for ${proof.account}, not ${owner.cosmos}`);
  const msgs = linkAuthenticatorMsgs({
    owner: owner.cosmos,
    chainId: net.chainId,
    scheme: proof.scheme,
    pubkey: Uint8Array.from(Buffer.from(proof.pubkey, "hex")),
    possessionProof: Uint8Array.from(Buffer.from(proof.possessionProof, "hex")),
    permissions: limits.permissions ?? ["send"],
    expiryUnix: Math.floor(Date.now() / 1000) + Math.round(limits.expiresInHours * 3600),
    label: limits.label ?? "qorax agent",
    spendingRule: {
      id: "qorax-agent",
      enabled: true,
      perTxLimit: limits.perTxUqor.toString(),
      dailyLimit: limits.dailyUqor.toString(),
      allowedDenoms: ["uqor"],
    },
  });
  return broadcastNative(net, owner, msgs, { memo: "qorax: link agent with spending limits" });
}

/** Owner revokes the agent key; the chain refuses its next payment. */
export async function revokeAgent(net: QoreNetwork, owner: UnifiedAccount, key: Pick<AgentKey, "publicKey">): Promise<NativeTxResult> {
  const msg = revokeAuthenticatorMsg({ owner: owner.cosmos, scheme: "ed25519", pubkey: key.publicKey });
  return broadcastNative(net, owner, [msg], { memo: "qorax: revoke agent" });
}

/** What the chain enforces for this agent key on the owner's account. */
export async function agentLimitsOnChain(net: QoreNetwork, ownerAddress: string, key: Pick<AgentKey, "publicKey">) {
  const pubHex = Buffer.from(key.publicKey).toString("hex");
  const [rules, auths, nonce] = await Promise.all([
    fetchSpendingRules({ rest: net.rest, address: ownerAddress }),
    fetchAuthenticators({ rest: net.rest, address: ownerAddress }),
    fetchAuthNonce({ rest: net.rest, address: ownerAddress, pubkey: key.publicKey }),
  ]);
  const link = auths.find((a) => a.pubkeyHex.toLowerCase() === pubHex);
  return { rules: rules.rules, link, paymentsMade: nonce.nonce };
}

export interface AgentPayment {
  ok: boolean;
  txHash?: string;
  /** Why the chain refused, when it did. */
  reason?: string;
}

/**
 * The agent pays from the owner's account. The relayer (the agent's own small gas
 * account) submits and pays fees; the agent key signs; the chain checks the limits.
 * A refused payment can still be a code-0 transaction, so the execution result is decoded.
 */
export async function agentPay(
  net: QoreNetwork,
  p: { owner: string; relayer: UnifiedAccount; key: AgentKey; to: string; uqor: bigint; memo?: string },
): Promise<AgentPayment> {
  const { nonce } = await fetchAuthNonce({ rest: net.rest, address: p.owner, pubkey: p.key.publicKey });
  const msg = await buildPhantomExecuteCosmos({
    wallet: agentWallet(p.key),
    relayer: p.relayer.cosmos,
    chainId: net.chainId,
    account: p.owner,
    to: p.to,
    amount: `${p.uqor}uqor`,
    nonce,
  });
  let res: NativeTxResult;
  try {
    res = await broadcastNative(net, p.relayer, [msg], { memo: p.memo ?? "qorax: agent payment" });
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    const reason = text.match(/: ([^:()]*(revoked|expired|not permitted|limit)[^()]*)\)/i)?.[1] ?? text;
    return { ok: false, reason };
  }
  if (res.code !== 0) return { ok: false, txHash: res.transactionHash, reason: `code ${res.code}: ${res.rawLog ?? ""}` };
  const tx = await waitForTx(net, res.transactionHash);
  if (!tx) return { ok: false, txHash: res.transactionHash, reason: "the transaction was not indexed in time: check the explorer before retrying" };
  // decodeAuthenticatorExecutions needs the msg responses, which the REST lookup does not return;
  // without them it reported every refused payment as paid. The refusal is in the events.
  const refused = executionRefusal(tx.events);
  if (refused) return { ok: false, txHash: res.transactionHash, reason: refused };
  return { ok: true, txHash: res.transactionHash };
}

/**
 * Why the chain refused an abstract-account execution, read from the transaction's events.
 * A refused payment is still a code-0 transaction (the relayer pays the fee), so code 0
 * alone does not mean the payment happened.
 */
export function executionRefusal(events: { type: string; attributes: { key: string; value: string }[] }[]): string | undefined {
  const failed = events.find((e) => e.type === EXECUTION_FAILED_EVENT);
  if (!failed) return undefined;
  return failed.attributes.find((a) => a.key === "reason")?.value || "execution failed";
}
