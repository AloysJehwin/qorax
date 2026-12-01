/**
 * On-chain grants at the gateway: the owner's root grant in PolicyManager, the child
 * grants the lead agent delegates from it, and the atomic budget reservation for each call.
 *
 * Authentication of a child agent: its ML-DSA-87 key is committed in its child grant. The
 * grant's `agent` field must equal childAgentAddress(publicKey) (packages/core/src/team.ts),
 * the address the child's messages come from. So a child proves who it is with nothing
 * but its key and the chain: no certificate from the parent, no key registry. The gateway
 * also checks that the child grant descends from this task's root grant.
 *
 * Before every paid call the gateway asks PolicyManager.authorizes(grant, agent, version,
 * price): the grant must be active (not expired, not revoked, no revoked ancestor, task
 * open), name this capability version and allow this price per call. Then it reserves the
 * price under every budget on the path (see budget.ts).
 */
import { childAgentAddress, evmOfQor, MLDSA87_PUBLIC_KEY_BYTES, ROOT_PARENT, uqorToWei, versionKey, type GrantRecord } from "@qorax/core";
import type { Address, Hex } from "viem";
import { BudgetLedger, fmt, type Bound, type Reservation } from "./budget.ts";

/** What the gateway reads from PolicyManager (RegistryClient implements it). */
export interface PolicyReader {
  getGrant(h: Hex): Promise<GrantRecord | null>;
  isGrantActive(h: Hex): Promise<boolean>;
  authorizes(h: Hex, agent: Address, capabilityVersionKey: Hex, amountWei: bigint): Promise<boolean>;
}

/** A delegated child agent, admitted for one task. */
export interface ChildAgent {
  /** qor1 spelling of the committed address: the `from` of its messages. */
  from: string;
  evm: Address;
  taskId: string;
  role: string;
  grantHash: Hex;
  publicKey: Uint8Array;
  /** The child grant as read at registration (budget, caps, expiry, parent). */
  grant: GrantRecord;
  /** Parent first, root last. */
  ancestors: { hash: Hex; budget: bigint }[];
}

/** The parts of the owner's task grant the policy checks need. */
export interface TaskGrantView {
  agent: string;
  maxCalls: number;
  expiresAt: number;
  policyGrant?: Hex;
}

export interface CapabilityView {
  id: string;
  version: string;
  priceUqor: string;
}

export type Admission =
  | { ok: true; reservation: Reservation; actor: { kind: "lead" | "child"; role: string; evm?: Address; grantHash?: Hex } }
  | { ok: false; status: 403 | 503; reason: string };

const unreadable = (e: unknown) => `PolicyManager could not be read (${e instanceof Error ? e.message.split("\n")[0] : String(e)}); refusing rather than guessing`;

const lc = (s: string) => s.toLowerCase();

export class PolicyGate {
  readonly ledger = new BudgetLedger();
  private readonly children = new Map<string, ChildAgent>();

  constructor(readonly reader?: PolicyReader) {}

  /** A child's registered key, for envelope verification. */
  childKey(from: string): Uint8Array | undefined {
    return this.children.get(from)?.publicKey;
  }

  child(from: string): ChildAgent | undefined {
    return this.children.get(from);
  }

  childrenOf(taskId: string): ChildAgent[] {
    return [...this.children.values()].filter((c) => lc(c.taskId) === lc(taskId));
  }

  /** The owner names a root grant for its task: check it is that task's, for that agent, from that owner, and live. */
  async checkRootGrant(h: Hex, taskId: string, ownerQor: string, agentQor: string): Promise<{ ok: true; grant: GrantRecord } | { ok: false; reason: string }> {
    try {
      return await this.rootGrantCheck(h, taskId, ownerQor, agentQor);
    } catch (e) {
      return { ok: false, reason: unreadable(e) };
    }
  }

  /**
   * A child agent presents its key and its grant. Accepted when the grant exists on chain,
   * commits to this key, belongs to this task, descends from the task's root grant and is active.
   */
  async registerChild(
    task: TaskGrantView,
    taskId: string,
    from: string,
    body: { grantHash?: unknown; publicKey?: unknown; role?: unknown },
  ): Promise<{ ok: true; child: ChildAgent } | { ok: false; reason: string }> {
    try {
      return await this.childCheck(task, taskId, from, body);
    } catch (e) {
      return { ok: false, reason: unreadable(e) };
    }
  }

  private async rootGrantCheck(h: Hex, taskId: string, ownerQor: string, agentQor: string): Promise<{ ok: true; grant: GrantRecord } | { ok: false; reason: string }> {
    if (!this.reader) return { ok: false, reason: "this gateway cannot read PolicyManager" };
    if (!/^0x[0-9a-fA-F]{64}$/.test(h)) return { ok: false, reason: "policyGrant must be a 32-byte hex grant hash" };
    const g = await this.reader.getGrant(h);
    if (!g) return { ok: false, reason: "no such grant in PolicyManager" };
    if (g.parent !== ROOT_PARENT) return { ok: false, reason: "the task grant must be a root grant (recorded by the owner)" };
    if (lc(g.taskId) !== lc(taskId)) return { ok: false, reason: "the on-chain grant is for another task" };
    const agent = evmOfQor(agentQor);
    const owner = evmOfQor(ownerQor);
    if (!agent || lc(g.agent) !== lc(agent)) return { ok: false, reason: "the on-chain grant is for another agent" };
    if (!owner || lc(g.owner) !== lc(owner)) return { ok: false, reason: "the on-chain grant was recorded by someone else" };
    if (!(await this.reader.isGrantActive(h))) return { ok: false, reason: "the on-chain grant is not active (expired, revoked or its task closed)" };
    return { ok: true, grant: g };
  }

  private async childCheck(
    task: TaskGrantView,
    taskId: string,
    from: string,
    body: { grantHash?: unknown; publicKey?: unknown; role?: unknown },
  ): Promise<{ ok: true; child: ChildAgent } | { ok: false; reason: string }> {
    if (!this.reader) return { ok: false, reason: "this gateway cannot read PolicyManager" };
    if (!task.policyGrant) return { ok: false, reason: "this task has no on-chain grant to delegate from" };
    if (typeof body.grantHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(body.grantHash)) return { ok: false, reason: "grantHash must be a 32-byte hex grant hash" };
    if (typeof body.publicKey !== "string") return { ok: false, reason: "publicKey (base64 ML-DSA-87) is required" };
    const publicKey = Uint8Array.from(Buffer.from(body.publicKey, "base64"));
    if (publicKey.length !== MLDSA87_PUBLIC_KEY_BYTES) return { ok: false, reason: "publicKey is not an ML-DSA-87 public key" };
    const evm = childAgentAddress(publicKey);
    if (lc(evmOfQor(from) ?? "") !== lc(evm)) return { ok: false, reason: "the sender is not the address this key is committed to" };
    const grantHash = body.grantHash as Hex;
    const g = await this.reader.getGrant(grantHash);
    if (!g) return { ok: false, reason: "no such grant in PolicyManager (a delegation the contract refused does not exist)" };
    if (lc(g.taskId) !== lc(taskId)) return { ok: false, reason: "the child grant is for another task" };
    if (lc(g.agent) !== lc(evm)) return { ok: false, reason: "the child grant does not commit to this key" };
    if (g.parent === ROOT_PARENT) return { ok: false, reason: "a child grant must be delegated, not a root grant" };

    const ancestors: { hash: Hex; budget: bigint }[] = [];
    let cur = g.parent;
    for (let depth = 0; depth < 9 && cur !== ROOT_PARENT; depth++) {
      const p = await this.reader.getGrant(cur);
      if (!p) return { ok: false, reason: "the child grant's parent is missing" };
      ancestors.push({ hash: cur, budget: p.budget });
      if (p.parent === ROOT_PARENT) break;
      cur = p.parent;
    }
    const root = ancestors[ancestors.length - 1];
    if (!root || lc(root.hash) !== lc(task.policyGrant)) return { ok: false, reason: "the child grant does not descend from this task's grant" };
    if (!(await this.reader.isGrantActive(grantHash))) return { ok: false, reason: "the child grant is not active (expired, revoked or its task closed)" };

    const child: ChildAgent = { from, evm, taskId, role: typeof body.role === "string" ? body.role.slice(0, 40) : "child", grantHash, publicKey, grant: g, ancestors };
    this.children.set(from, child);
    return { ok: true, child };
  }

  /**
   * Admit one paid call: who is calling, is it allowed on chain, and does it fit every budget.
   * Everything async happens first; the reservation itself is one synchronous step.
   */
  async admit(task: TaskGrantView, taskId: string, from: string, cap: CapabilityView, now: number): Promise<Admission> {
    const deny = (reason: string): Admission => ({ ok: false, status: 403, reason });
    const amount = uqorToWei(BigInt(cap.priceUqor));
    const vk = versionKey(cap.id, cap.version);
    const taskBound: Bound = { key: `task:${lc(taskId)}`, callLimit: task.maxCalls, label: "the owner's call limit for this task" };

    const child = from === task.agent ? undefined : this.children.get(from);
    if (from !== task.agent && (!child || lc(child.taskId) !== lc(taskId))) return deny("sender is not the task's agent or one of its delegated agents");

    // Fast refusals from what is already known, before any chain read.
    if (child) {
      if (now > child.grant.expiresAt) return deny(`the ${child.role} agent's grant expired`);
      if (!child.grant.capabilities.some((k) => lc(k) === lc(vk))) return deny(`capability "${cap.id}" is not in the ${child.role} agent's grant`);
      if (amount > child.grant.perCallCap) return deny(`price ${fmt(amount)} QOR is above the ${child.role} agent's per-call cap`);
    }

    const grantHash = child ? child.grantHash : task.policyGrant;
    if (!grantHash) {
      // No on-chain grant for this task: only the owner's envelope grant (calls) applies.
      const r = this.ledger.reserve([taskBound], amount);
      return r.ok ? { ok: true, reservation: r.reservation, actor: { kind: "lead", role: "lead" } } : deny(r.reason);
    }
    if (!this.reader) return deny("this gateway cannot read PolicyManager");
    const agentEvm = child ? child.evm : evmOfQor(task.agent);
    if (!agentEvm) return deny("the task's agent has no EVM address");

    let authorized: boolean;
    let fresh: GrantRecord | null;
    try {
      [authorized, fresh] = await Promise.all([this.reader.authorizes(grantHash, agentEvm, vk, amount), this.reader.getGrant(grantHash)]);
      if (!authorized) return deny(await this.explain(grantHash, fresh, vk, amount, now));
    } catch (e) {
      return { ok: false, status: 503, reason: unreadable(e) };
    }
    if (!fresh) return deny("the grant disappeared from PolicyManager");

    const who = child ? `the ${child.role} agent` : "the lead agent";
    const bounds: Bound[] = [
      { key: `own:${lc(grantHash)}`, amountLimit: fresh.budget - fresh.delegated, callLimit: fresh.maxCalls, label: `${who}'s own allowance (budget not delegated)` },
      { key: `tree:${lc(grantHash)}`, amountLimit: fresh.budget, label: `${who}'s grant budget` },
      ...(child?.ancestors ?? []).map((a, i, all) => ({
        key: `tree:${lc(a.hash)}`,
        amountLimit: a.budget,
        label: i === all.length - 1 ? "the task's root grant budget" : "a parent grant's budget",
      })),
      taskBound,
    ];
    const r = this.ledger.reserve(bounds, amount);
    if (!r.ok) return deny(r.reason);
    return { ok: true, reservation: r.reservation, actor: { kind: child ? "child" : "lead", role: child?.role ?? "lead", evm: agentEvm, grantHash } };
  }

  /** Why PolicyManager said no, for the refusal message. */
  private async explain(h: Hex, g: GrantRecord | null, vk: Hex, amount: bigint, now: number): Promise<string> {
    if (!g) return "PolicyManager has no such grant";
    if (g.revoked) return "PolicyManager: the grant was revoked";
    if (now > g.expiresAt) return "PolicyManager: the grant expired";
    if (!(await this.reader!.isGrantActive(h))) return "PolicyManager: the grant is no longer active (a parent was revoked or the task closed)";
    if (!g.capabilities.some((k) => lc(k) === lc(vk))) return "PolicyManager: this capability version is not in the grant";
    if (amount > g.perCallCap) return "PolicyManager: the price is above the grant's per-call cap";
    return "PolicyManager does not authorize this call";
  }
}
