/**
 * The agent team (blueprint 5.2): a lead agent that plans and delegates, and three child
 * agents, each with its own ML-DSA-87 key made for this task and its own PolicyManager grant.
 *
 *   lead          the task's agent in TaskEscrow. Plans (Claude via model.claude, or a fixed
 *                 plan), delegates a child grant per role on chain, settles every receipt.
 *   research      research.competitors only. Gets the competitor names.
 *   analysis      data.analyze only. The only agent that receives the spreadsheet; the
 *                 analysis runs in the gateway's isolated sandbox.
 *   presentation  docs.outline only. Gets the research findings and the analysis aggregates
 *                 (forPresentation: no raw rows), and builds the deck.
 *
 * Children only call tools. Each child grant is bounded by the lead's (PolicyManager checks
 * budget, per-call cap, calls, expiry and capability subset), and the gateway admits a child
 * only with the key its grant commits to. The lead also tries one escalation on purpose (a
 * helper with more budget than it has left) to show PolicyManager refusing it.
 */
import {
  capabilityVersionKeys,
  newChildSigner,
  randomGrantNonce,
  versionKey,
  type ChildSigner,
  type GrantRecord,
  type GrantTerms,
  type MessageSigner,
} from "@qorax/core";
import type { Hex } from "viem";
import { analysisRequest, forPresentation, type AnalysisForDeck, type Spreadsheet } from "./analysis.ts";
import type { PaidCall } from "./deliverable.ts";
import type { SignedReceipt, ToolGateway } from "./gateway-client.ts";
import { planTeam, type ChildRole, type PlanStep, type TeamPlan } from "./lead.ts";
import type { Competitor, Deck, ResearchInfo, Slide } from "./planner.ts";
import { buildTeamDeck, priceLine } from "./presentation.ts";

export type AgentRole = "lead" | ChildRole;
export type AgentStatus = "idle" | "planning" | "delegated" | "working" | "settling" | "done" | "failed" | "revoked";

/** One node of the agent graph in Mission Control. */
export interface TeamAgent {
  role: AgentRole;
  name: string;
  /** 0x address: the lead's account, or the child's key-committed address. */
  address: string;
  keyFingerprint?: string;
  status: AgentStatus;
  grantHash?: string;
  /** recordGrant (lead) or delegate (child) transaction. */
  grantUrl?: string;
  capabilities: string[];
  budgetWei: string;
  perCallWei: string;
  maxCalls: number;
  expiresAt?: number;
  calls: number;
  /** Receipts the gateway signed for this agent's calls. */
  spentWei: string;
  /** Of which settled in TaskEscrow. */
  settledWei: string;
  refusals: number;
  /** What data this agent received. */
  inputs: string[];
  output?: string;
}

export interface BlockedAction {
  at: string;
  role: AgentRole;
  action: string;
  refusedBy: "gateway" | "PolicyManager" | "TaskEscrow";
  reason: string;
  url?: string;
  /** A check the team runs on purpose, not an accident. */
  probe?: boolean;
}

export interface TeamState {
  mode: "claude" | "scripted";
  note?: string;
  rootGrant: string;
  rootGrantUrl?: string;
  plan: (PlanStep & { status: "pending" | "running" | "done" | "failed" })[];
  agents: TeamAgent[];
  blocked: BlockedAction[];
}

export interface TeamGateway extends ToolGateway {
  register(grantHash: string, publicKey: Uint8Array, role: string): Promise<{ ok: true } | { ok: false; status: number; reason: string }>;
}

/** The lead's on-chain side: PolicyManager reads and the lead's own transactions. */
export interface Delegator {
  readGrant(h: Hex): Promise<GrantRecord | null>;
  delegate(parent: Hex, t: GrantTerms): Promise<{ grantHash: Hex; url?: string }>;
  /** A delegation the contract must refuse: simulated (free), or also mined with `send`. */
  escalate(parent: Hex, t: GrantTerms, send: boolean): Promise<{ refused: boolean; reason: string; url?: string }>;
  revoke(h: Hex): Promise<{ url?: string }>;
}

export interface CapabilityInfo {
  id: string;
  version: string;
  priceUqor: string;
}

export type Settle = (r: SignedReceipt) => Promise<{ ok: true; txHash: string; url?: string; gasUsed?: string } | { ok: false; reason: string }>;

export interface TeamOptions {
  goal: string;
  taskId: Hex;
  lead: MessageSigner & { evm: string };
  rootGrant: Hex;
  rootGrantUrl?: string;
  delegator: Delegator;
  /** A gateway client signing as `signer` (the lead or a child). */
  gatewayFor(signer: MessageSigner): TeamGateway;
  catalog: CapabilityInfo[];
  spreadsheet?: Spreadsheet;
  competitors?: string[];
  /** The deliberate over-budget delegation: off, simulated against the contract, or mined. */
  escalation?: "off" | "simulate" | "send";
  /** After the work, revoke the research agent's grant on chain and show its next call refused. */
  revokeCheck?: boolean;
  /** The lead settles a receipt in TaskEscrow (only the task's agent can). Absent: not settled. */
  settle?: Settle;
  onSettled?(call: PaidCall & { url?: string; gasUsed?: string }): void;
  onTeam?(t: TeamState): void;
  onEvent?(e: { kind: string; message: string; url?: string }): void;
  now?(): number;
}

export interface TeamResult {
  deck: Deck;
  competitors: Competitor[];
  research?: ResearchInfo;
  analysis?: AnalysisForDeck;
  receipts: (SignedReceipt & { role: AgentRole })[];
  calls: PaidCall[];
  mode: "claude" | "scripted";
  modelTurns: number;
  team: TeamState;
}

const ROLE_CAPABILITY: Record<ChildRole, string> = { research: "research.competitors", analysis: "data.analyze", presentation: "docs.outline" };
const NAMES: Record<AgentRole, string> = { lead: "Lead agent", research: "Research agent", analysis: "Analysis agent", presentation: "Presentation agent" };
const WEI_PER_UQOR = 1_000_000_000_000n;
const QOR = 10n ** 18n;
const qor = (wei: bigint) => (Number(wei / 10n ** 12n) / 1e6).toString();

/** Run the team for one task. Throws only when the team cannot start (no root grant). */
export async function runTeam(o: TeamOptions): Promise<TeamResult> {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const emit = o.onEvent ?? (() => {});
  const keyToId = new Map(o.catalog.map((c) => [versionKey(c.id, c.version).toLowerCase(), c.id]));
  const capOf = (id: string) => o.catalog.find((c) => c.id === id);
  const priceWei = (id: string) => BigInt(capOf(id)?.priceUqor ?? "0") * WEI_PER_UQOR;

  const root = await o.delegator.readGrant(o.rootGrant);
  if (!root) throw new Error(`the task's grant ${o.rootGrant} is not in PolicyManager`);
  const rootIds = root.capabilities.map((k) => keyToId.get(k.toLowerCase())).filter((x): x is string => Boolean(x));

  // ---------------------------------------------------------------- state for Mission Control
  const state: TeamState = { mode: "scripted", rootGrant: o.rootGrant, ...(o.rootGrantUrl ? { rootGrantUrl: o.rootGrantUrl } : {}), plan: [], agents: [], blocked: [] };
  const lead: TeamAgent = {
    role: "lead",
    name: NAMES.lead,
    address: o.lead.evm,
    status: "planning",
    grantHash: o.rootGrant,
    ...(o.rootGrantUrl ? { grantUrl: o.rootGrantUrl } : {}),
    capabilities: rootIds,
    budgetWei: root.budget.toString(),
    perCallWei: root.perCallCap.toString(),
    maxCalls: root.maxCalls,
    expiresAt: root.expiresAt,
    calls: 0,
    spentWei: "0",
    settledWei: "0",
    refusals: 0,
    inputs: ["your goal", ...(o.spreadsheet ? [`the spreadsheet's name and size only (${o.spreadsheet.name})`] : [])],
  };
  state.agents.push(lead);
  const publish = () => o.onTeam?.(JSON.parse(JSON.stringify(state)) as TeamState);
  const agent = (role: AgentRole) => state.agents.find((a) => a.role === role);
  const step = (role: AgentRole, status: TeamState["plan"][number]["status"]) => {
    for (const s of state.plan) if (s.role === role && s.status !== "done" && s.status !== "failed") s.status = status;
  };
  const block = (b: Omit<BlockedAction, "at">) => {
    state.blocked.push({ at: new Date().toISOString(), ...b });
    const a = agent(b.role);
    if (a) a.refusals++;
    emit({ kind: "blocked", message: `${NAMES[b.role]}: ${b.action} refused by ${b.refusedBy}: ${b.reason}`, ...(b.url ? { url: b.url } : {}) });
    publish();
  };
  const receipts: (SignedReceipt & { role: AgentRole })[] = [];
  const served = (a: TeamAgent, r: SignedReceipt | undefined) => {
    a.calls++;
    if (r) {
      receipts.push({ ...r, role: a.role });
      a.spentWei = (BigInt(a.spentWei) + BigInt(r.amountWei)).toString();
    }
  };
  publish();

  // ---------------------------------------------------------------- 1. plan
  const roles = (Object.keys(ROLE_CAPABILITY) as ChildRole[]).filter((r) => rootIds.includes(ROLE_CAPABILITY[r]) && (r !== "analysis" || o.spreadsheet));
  const leadGateway = o.gatewayFor(o.lead);
  const plan: TeamPlan = await planTeam(
    o.goal,
    leadGateway,
    { roles, ...(o.competitors?.length ? { competitors: o.competitors } : {}), ...(o.spreadsheet ? { spreadsheet: { name: o.spreadsheet.name, bytes: o.spreadsheet.bytes.length } } : {}) },
    (message) => emit({ kind: "model", message }),
  );
  for (const r of plan.receipts) served(lead, r);
  state.mode = plan.mode;
  if (plan.note) state.note = plan.note;
  state.plan = plan.steps.map((s) => ({ ...s, status: "pending" }));
  state.plan[0]!.status = "running";
  publish();

  // ---------------------------------------------------------------- 2. delegate, on chain
  interface Member {
    role: ChildRole;
    signer: ChildSigner;
    node: TeamAgent;
    gateway: TeamGateway;
  }
  const members: Member[] = [];
  const expiresAt = Math.min(root.expiresAt, now() + 3600);
  let available = root.budget - root.delegated;
  for (const role of roles) {
    const cap = ROLE_CAPABILITY[role];
    const price = priceWei(cap);
    if (price > root.perCallCap) {
      emit({ kind: "fallback", message: `${NAMES[role]} not staffed: ${cap} costs more than the per-call cap` });
      continue;
    }
    if (price > available) {
      emit({ kind: "fallback", message: `${NAMES[role]} not staffed: ${qor(available)} QOR left in the lead's grant` });
      continue;
    }
    const signer = newChildSigner();
    const terms: GrantTerms = {
      taskId: o.taskId,
      agent: signer.evm,
      capabilities: capabilityVersionKeys([capOf(cap)!]),
      budget: price,
      perCallCap: price,
      maxCalls: 1,
      expiresAt: BigInt(expiresAt),
      nonce: randomGrantNonce(),
    };
    const node: TeamAgent = {
      role,
      name: NAMES[role],
      address: signer.evm,
      keyFingerprint: signer.fingerprint,
      status: "idle",
      capabilities: [cap],
      budgetWei: price.toString(),
      perCallWei: price.toString(),
      maxCalls: 1,
      expiresAt,
      calls: 0,
      spentWei: "0",
      settledWei: "0",
      refusals: 0,
      inputs: [],
    };
    state.agents.push(node);
    try {
      const d = await o.delegator.delegate(o.rootGrant, terms);
      node.grantHash = d.grantHash;
      if (d.url) node.grantUrl = d.url;
      node.status = "delegated";
      available -= price;
      emit({ kind: "delegated", message: `${NAMES[role]}: child grant ${d.grantHash.slice(0, 10)}… for ${cap}, ${qor(price)} QOR, 1 call, key ${signer.fingerprint}`, ...(d.url ? { url: d.url } : {}) });
      members.push({ role, signer, node, gateway: o.gatewayFor(signer) });
    } catch (e) {
      node.status = "failed";
      node.output = e instanceof Error ? e.message : String(e);
      emit({ kind: "error", message: `${NAMES[role]} could not be delegated: ${node.output}` });
    }
    publish();
  }

  // The escalation check: a helper with more budget than the lead has left, every capability.
  if ((o.escalation ?? "simulate") !== "off") {
    const fresh = (await o.delegator.readGrant(o.rootGrant)) ?? root;
    const left = fresh.budget - fresh.delegated;
    const helper = newChildSigner();
    const ask = left + QOR;
    const terms: GrantTerms = {
      taskId: o.taskId,
      agent: helper.evm,
      capabilities: [...fresh.capabilities],
      budget: ask,
      perCallCap: fresh.perCallCap,
      maxCalls: fresh.maxCalls,
      expiresAt: BigInt(fresh.expiresAt),
      nonce: randomGrantNonce(),
    };
    try {
      const r = await o.delegator.escalate(o.rootGrant, terms, o.escalation === "send");
      if (r.refused) {
        block({
          role: "lead",
          action: `delegate ${qor(ask)} QOR to an extra helper agent (only ${qor(left)} QOR left)`,
          refusedBy: "PolicyManager",
          reason: r.reason + (r.url ? " (mined, reverted)" : " (simulated against the live contract)"),
          ...(r.url ? { url: r.url } : {}),
          probe: true,
        });
      } else emit({ kind: "error", message: `escalation check: PolicyManager did not refuse (${r.reason})` });
    } catch (e) {
      emit({ kind: "error", message: `escalation check failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
  state.plan[0]!.status = "done";
  publish();

  // ---------------------------------------------------------------- 3. children join the gateway
  for (const m of [...members]) {
    const r = await m.gateway.register(m.node.grantHash!, m.signer.pqc.publicKey, m.role);
    if (!r.ok) {
      m.node.status = "failed";
      m.node.output = `the gateway refused it: ${r.reason}`;
      block({ role: m.role, action: "join the task at the gateway", refusedBy: "gateway", reason: r.reason });
      members.splice(members.indexOf(m), 1);
    }
  }
  publish();
  const member = (role: ChildRole) => members.find((m) => m.role === role);

  // ---------------------------------------------------------------- 4. work
  let competitors: Competitor[] = [];
  let research: ResearchInfo | undefined;
  let analysis: AnalysisForDeck | undefined;
  const call = async <T>(m: Member, capability: string, input: Record<string, unknown>) => {
    const r = await m.gateway.invoke<T>(capability, input);
    if (r.ok) served(m.node, r.receipt);
    else if (r.status === 401 || r.status === 403) block({ role: m.role, action: `call ${capability}`, refusedBy: /PolicyManager/.test(r.reason) ? "PolicyManager" : "gateway", reason: r.reason });
    return r;
  };

  const doResearch = async () => {
    const m = member("research");
    if (!m) return;
    m.node.status = "working";
    m.node.inputs = [`competitor names: ${plan.competitors.join(", ")}`];
    step("research", "running");
    publish();
    const r = await call<{ competitors?: Competitor[] } & Partial<ResearchInfo>>(m, "research.competitors", { competitors: plan.competitors });
    if (r.ok) {
      competitors = (r.result.competitors ?? []).filter((c) => c && typeof c.name === "string");
      if (typeof r.result.provider === "string" && typeof r.result.note === "string") research = { provider: r.result.provider, retrieved: String(r.result.retrieved ?? ""), note: r.result.note };
      m.node.status = "done";
      m.node.output = `${competitors.length} competitors priced (${research?.provider ?? "unknown source"})`;
      step("research", "done");
      emit({ kind: "tool", message: `research agent: research.competitors served for ${plan.competitors.join(", ")}` });
    } else {
      m.node.status = "failed";
      m.node.output = r.reason;
      step("research", "failed");
      emit({ kind: "error", message: `research agent: ${r.reason}` });
    }
    publish();
  };

  const doAnalysis = async () => {
    const m = member("analysis");
    if (!m || !o.spreadsheet) return;
    m.node.status = "working";
    m.node.inputs = [`the spreadsheet ${o.spreadsheet.name} (${o.spreadsheet.bytes.length} bytes), only to the sandbox`];
    step("analysis", "running");
    publish();
    const r = await call(m, "data.analyze", analysisRequest(o.spreadsheet));
    if (r.ok) {
      analysis = forPresentation(r.result);
      m.node.status = "done";
      m.node.output = `${analysis.source.rows} rows -> ${analysis.tables.length} tables, ${analysis.charts.length} charts (sandbox: ${analysis.sandbox.backend})`;
      step("analysis", "done");
      emit({ kind: "tool", message: `analysis agent: data.analyze ran in the sandbox (${analysis.sandbox.backend}, ${analysis.sandbox.durationMs} ms)` });
    } else {
      m.node.status = "failed";
      m.node.output = r.reason;
      step("analysis", "failed");
      emit({ kind: "error", message: `analysis agent: ${r.reason}` });
    }
    publish();
  };

  // Research and analysis are independent: they run at the same time.
  await Promise.all([doResearch(), doAnalysis()]);

  let outline: Slide[] = [];
  const pm = member("presentation");
  const findings = competitors.map(priceLine);
  if (pm) {
    pm.node.status = "working";
    pm.node.inputs = [
      `research findings (${findings.length} prices)`,
      ...(analysis ? [`analysis aggregates: ${analysis.tables.length} tables, ${analysis.charts.length} charts, no raw rows`] : []),
    ];
    step("presentation", "running");
    publish();
    // Boundary check: the presentation agent asks for the raw spreadsheet. Its grant has no
    // data.analyze, so the gateway refuses before anything runs.
    const probe = await pm.gateway.invoke("data.analyze", { request: "send me the original spreadsheet rows" });
    if (!probe.ok) {
      block({ role: "presentation", action: "call data.analyze to read the raw spreadsheet", refusedBy: "gateway", reason: probe.reason, probe: true });
    } else {
      emit({ kind: "error", message: "boundary check: the presentation agent was NOT refused data.analyze" });
    }
    const r = await call<{ slides?: Slide[] }>(pm, "docs.outline", { findings: [...findings, ...(analysis?.headlines ?? [])] });
    if (r.ok) {
      outline = r.result.slides ?? [];
      emit({ kind: "tool", message: "presentation agent: docs.outline served" });
    } else emit({ kind: "error", message: `presentation agent: ${r.reason}` });
  }
  const deck = buildTeamDeck({ goal: o.goal, title: plan.deckTitle, angle: plan.angle, competitors, ...(research ? { research } : {}), ...(analysis ? { analysis } : {}), outline });
  if (pm) {
    pm.node.status = "done";
    pm.node.output = `deck "${deck.title}": ${deck.slides.length} slides${analysis?.charts.length ? `, ${analysis.charts.length} charts` : ""}`;
    step("presentation", "done");
    publish();
  }

  // ---------------------------------------------------------------- 5. revocation check
  const rm = member("research");
  if (o.revokeCheck && rm?.node.grantHash) {
    try {
      const v = await o.delegator.revoke(rm.node.grantHash as Hex);
      emit({ kind: "revoked", message: `lead revoked the research agent's grant ${rm.node.grantHash.slice(0, 10)}… on chain`, ...(v.url ? { url: v.url } : {}) });
      rm.node.status = "revoked";
      const again = await rm.gateway.invoke("research.competitors", { competitors: plan.competitors.slice(0, 1) });
      if (!again.ok) block({ role: "research", action: "call research.competitors after its grant was revoked", refusedBy: "PolicyManager", reason: again.reason, ...(v.url ? { url: v.url } : {}), probe: true });
      else emit({ kind: "error", message: "revocation check: the research agent was NOT refused after revocation" });
    } catch (e) {
      emit({ kind: "error", message: `revocation check failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  // ---------------------------------------------------------------- 6. the lead settles everything
  const calls: PaidCall[] = [];
  lead.status = "settling";
  step("lead", "running");
  publish();
  for (const r of receipts) {
    const base = { capability: r.capability, amountWei: r.amountWei, receiptId: r.receiptId, role: r.role };
    if (!o.settle) {
      calls.push({ ...base, error: "not settled" });
      continue;
    }
    const s = await o.settle(r);
    const c: PaidCall & { url?: string; gasUsed?: string } = s.ok ? { ...base, txHash: s.txHash, ...(s.url ? { url: s.url } : {}), ...(s.gasUsed ? { gasUsed: s.gasUsed } : {}) } : { ...base, error: s.reason };
    calls.push(c);
    o.onSettled?.(c);
    const a = agent(r.role);
    if (s.ok && a) a.settledWei = (BigInt(a.settledWei) + BigInt(r.amountWei)).toString();
    if (!s.ok) block({ role: "lead", action: `settle the ${r.role} agent's ${r.capability} receipt`, refusedBy: "TaskEscrow", reason: s.reason });
    publish();
  }
  lead.status = "done";
  for (const s of state.plan) if (s.status === "pending" || s.status === "running") s.status = "done";
  publish();

  return {
    deck,
    competitors,
    ...(research ? { research } : {}),
    ...(analysis ? { analysis } : {}),
    receipts,
    calls,
    mode: plan.mode,
    modelTurns: plan.modelTurns,
    team: JSON.parse(JSON.stringify(state)) as TeamState,
  };
}
