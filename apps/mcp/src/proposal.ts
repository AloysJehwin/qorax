/**
 * A task proposal: what a model asks for, before anyone approves it.
 *
 * Stateless hosting keeps no database, so a proposal is carried in full inside a sealed
 * token (deflated JSON + HMAC-SHA256 under a key only the owner's backend can derive).
 * The seal proves the backend issued and validated it; it is NOT an approval. Approval is
 * the owner's ML-DSA-87 signature over the proposal hash (see authorization.ts).
 */
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { keccak256, toHex, type Hex } from "viem";
import { canonicalJson } from "@qorax/core";
import { uqorToQor } from "./catalog.ts";

export const PROPOSAL_DOMAIN = "qorax:mcp-proposal:v1";
/** How long the owner has to approve a proposal, seconds. */
export const PROPOSAL_TTL = 30 * 60;
const TOKEN_PREFIX = "qxp1.";

export interface ProposedCapability {
  id: string;
  version: string;
  title: string;
  priceUqor: string;
  destinations: string[];
}

export interface Proposal {
  v: 1;
  kind: "qorax/proposal";
  /** bytes32: becomes the TaskEscrow task id, so the chain refuses a second run. */
  taskId: Hex;
  chainId: string;
  evmChainId: number;
  escrow: string;
  /** The account whose ML-DSA-87 approval this proposal needs (qor1). */
  owner: string;
  /** The only provider TaskEscrow may pay. */
  provider: string;
  goal: string;
  inputs: { competitors?: string[] };
  capabilities: ProposedCapability[];
  budget: { asset: "QOR"; totalQor: string; perCallQor: string; maxCalls: number };
  /** How long the task may run once funded, hours. */
  hours: number;
  createdAt: number;
  /** Unix seconds; an approval issued later is refused. */
  approveBy: number;
}

/** The HMAC key for sealing proposals, derived from a secret only the owner's backend holds. */
export function proposalSealKey(secret: string | Uint8Array): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", typeof secret === "string" ? Buffer.from(secret) : secret, new Uint8Array(0), PROPOSAL_DOMAIN, 32));
}

/** keccak256 over the domain and the canonical JSON: what the owner signs. */
export function proposalHash(p: Proposal): Hex {
  return keccak256(toHex(`${PROPOSAL_DOMAIN}\n${canonicalJson(p)}`));
}

export const newTaskId = (): Hex => toHex(randomBytes(32));

const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");

export function sealProposal(key: Uint8Array, p: Proposal): string {
  const body = b64u(deflateRawSync(Buffer.from(canonicalJson(p))));
  const mac = createHmac("sha256", key).update(`${TOKEN_PREFIX}${body}`).digest();
  return `${TOKEN_PREFIX}${body}.${b64u(mac)}`;
}

export type OpenResult = { ok: true; proposal: Proposal; hash: Hex } | { ok: false; reason: string };

/** Check the seal and decode. Does not check expiry; callers decide what "late" means. */
export function openProposal(key: Uint8Array, token: unknown): OpenResult {
  if (typeof token !== "string" || !token.startsWith(TOKEN_PREFIX) || token.length > 16_000) return { ok: false, reason: "not a Qorax proposal token" };
  const dot = token.lastIndexOf(".");
  const signed = token.slice(0, dot);
  const mac = Buffer.from(token.slice(dot + 1), "base64url");
  const expected = createHmac("sha256", key).update(signed).digest();
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return { ok: false, reason: "the proposal was not issued by this backend, or was altered" };
  try {
    const proposal = JSON.parse(inflateRawSync(Buffer.from(signed.slice(TOKEN_PREFIX.length), "base64url"), { maxOutputLength: 64_000 }).toString("utf8")) as Proposal;
    if (proposal.v !== 1 || proposal.kind !== "qorax/proposal") return { ok: false, reason: "unknown proposal version" };
    return { ok: true, proposal, hash: proposalHash(proposal) };
  } catch {
    return { ok: false, reason: "the proposal token is corrupt" };
  }
}

/* ------------------------------ permission card ----------------------------- */

export interface CardLine {
  text: string;
  /** What enforces it, outside the model. */
  enforcedBy: string;
}

/** Blueprint 5.4, generated from the proposal so the console and the model see the same card. */
export interface PermissionCard {
  task: string;
  allowed: CardLine[];
  notAllowed: string[];
  budget: { asset: "QOR"; totalQor: string; perCallQor: string; maxCalls: number };
  expiry: { approveBy: string; runsFor: string };
  capabilities: { id: string; version: string; priceQor: string; destinations: string[] }[];
  externalIrreversibleActions: string;
  taskId: string;
  proposalHash: string;
  chain: string;
}

const duration = (h: number) => (h < 1 ? `${Math.round(h * 60)} minutes` : `${h} hour${h === 1 ? "" : "s"}`);
const shortTitle = (goal: string) => (goal.length > 90 ? `${goal.slice(0, 87).trimEnd()}...` : goal);

export function permissionCard(p: Proposal): PermissionCard {
  return {
    task: shortTitle(p.goal),
    allowed: [
      ...p.capabilities.map((c) => ({
        text: `Use ${c.title} (${c.id} v${c.version}), ${uqorToQor(c.priceUqor)} QOR per call${c.destinations.length ? `, reaching only ${c.destinations.join(", ")}` : ""}`,
        enforcedBy: "gateway grant (ML-DSA-87 signed)",
      })),
      { text: `Pay approved tools within a total cap of ${p.budget.totalQor} QOR, at most ${p.budget.perCallQor} QOR per call`, enforcedBy: "TaskEscrow + pqcVerify on gateway receipts" },
      { text: `At most ${p.budget.maxCalls} tool calls`, enforcedBy: "gateway grant" },
      { text: `Pay only the approved provider ${p.provider}`, enforcedBy: "TaskEscrow provider allowlist" },
      { text: "Reach only the TaskEscrow contract on chain", enforcedBy: "the agent's scoped EVM window" },
    ],
    notAllowed: [
      "Read unrelated files, raw API keys or the owner's recovery phrase",
      "Use any capability or version not listed here",
      "Send email or upload files to arbitrary websites",
      "Transfer money to unapproved recipients",
      "Delegate permissions beyond this grant",
      `Act after ${duration(p.hours)} from funding`,
    ],
    budget: p.budget,
    expiry: { approveBy: new Date(p.approveBy * 1000).toISOString(), runsFor: `${duration(p.hours)} after the budget is deposited` },
    capabilities: p.capabilities.map((c) => ({ id: c.id, version: c.version, priceQor: uqorToQor(c.priceUqor), destinations: c.destinations })),
    externalIrreversibleActions: "require explicit approval (none are in this grant)",
    taskId: p.taskId,
    proposalHash: proposalHash(p),
    chain: `${p.chainId} (EVM ${p.evmChainId}), escrow ${p.escrow}`,
  };
}

/** The card as plain text, in the blueprint's layout. */
export function permissionCardText(card: PermissionCard): string {
  return [
    `Task: ${card.task}`,
    "",
    "Allowed:",
    ...card.allowed.map((l) => `  - ${l.text}   [${l.enforcedBy}]`),
    "",
    "Not allowed:",
    ...card.notAllowed.map((l) => `  - ${l}`),
    "",
    `Budget: ${card.budget.totalQor} QOR total, ${card.budget.perCallQor} QOR per call, ${card.budget.maxCalls} calls`,
    `Approve by: ${card.expiry.approveBy}`,
    `Expires: ${card.expiry.runsFor}`,
    `External irreversible actions: ${card.externalIrreversibleActions}`,
    "",
    `Task id: ${card.taskId}`,
    `Proposal hash: ${card.proposalHash}`,
    `Chain: ${card.chain}`,
  ].join("\n");
}
