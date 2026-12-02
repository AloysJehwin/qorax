/**
 * Mandate proposals (MCP propose_mandate): a model may suggest a mandate, never set one. The
 * proposal is an HMAC-sealed token; the link opens the console, where the owner reviews it
 * and signs setMandate with their own wallet. Nothing here signs or sends a transaction.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { MandateDraft } from "./types.ts";

export const MANDATE_PROPOSAL_TTL = 30 * 60;

export interface MandateProposal {
  kind: "qorax-mandate-proposal";
  draft: MandateDraft;
  vault?: string;
  rationale?: string;
  createdAt: number;
  approveBy: number;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export function sealMandateProposal(key: Uint8Array, p: MandateProposal): string {
  const body = b64u(JSON.stringify(p));
  return `${body}.${b64u(createHmac("sha256", key).update(`qorax:mandate-proposal:v1|${body}`).digest())}`;
}

export function openMandateProposal(key: Uint8Array, token: string, now = Math.floor(Date.now() / 1000)): { ok: true; proposal: MandateProposal } | { ok: false; reason: string } {
  const [body, mac] = token.split(".");
  if (!body || !mac) return { ok: false, reason: "malformed proposal token" };
  const want = createHmac("sha256", key).update(`qorax:mandate-proposal:v1|${body}`).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: "the proposal token was not issued here or was altered" };
  const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as MandateProposal;
  if (p.kind !== "qorax-mandate-proposal") return { ok: false, reason: "not a mandate proposal" };
  if (now > p.approveBy) return { ok: false, reason: "the proposal expired; ask for a new one" };
  return { ok: true, proposal: p };
}

const AMOUNT = /^\d+(\.\d{1,6})?$/;

/** The same bounds the vault enforces (slippage at most 2,000 bps), plus sane ranges for a demo. */
export function validateMandateDraft(d: Partial<MandateDraft>): string | undefined {
  if (typeof d.pool !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(d.pool)) return "pool must be the AMM pair's 0x address";
  if (typeof d.maxPerTx !== "string" || !AMOUNT.test(d.maxPerTx) || Number(d.maxPerTx) <= 0) return "maxPerTx must be a positive qUSD amount";
  if (typeof d.maxPerDay !== "string" || !AMOUNT.test(d.maxPerDay) || Number(d.maxPerDay) < Number(d.maxPerTx)) return "maxPerDay must be at least maxPerTx";
  if (typeof d.maxSlippageBps !== "number" || !Number.isInteger(d.maxSlippageBps) || d.maxSlippageBps < 1 || d.maxSlippageBps > 2000) return "maxSlippageBps must be 1 to 2000";
  const c = d.cashOut;
  if (!c || !["none", "price-below", "drawdown", "at-expiry"].includes(c.kind)) return "cashOut must be none, price-below, drawdown or at-expiry";
  if (c.kind === "price-below" && !AMOUNT.test(c.price)) return "cashOut.price must be a USD price";
  if (c.kind === "drawdown" || c.kind === "at-expiry") return `the vault enforces only a price-below cash-out (got ${c.kind})`;
  if (typeof d.dataBudgetQor !== "string" || !AMOUNT.test(d.dataBudgetQor) || Number(d.dataBudgetQor) > 5) return "dataBudgetQor must be 0 to 5 QOR";
  if (typeof d.dataPerCallQor !== "string" || !AMOUNT.test(d.dataPerCallQor)) return "dataPerCallQor must be a QOR amount";
  if (typeof d.maxDataCalls !== "number" || !Number.isInteger(d.maxDataCalls) || d.maxDataCalls < 0) return "maxDataCalls must be a whole number";
  if (typeof d.expiryHours !== "number" || d.expiryHours < 1 || d.expiryHours > 24 * 30) return "expiryHours must be 1 to 720";
  return undefined;
}
