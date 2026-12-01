/**
 * An in-memory model of PolicyManager (contracts/contracts/PolicyManager.sol), for tests:
 * the same grant hashes (grantHash from @qorax/core), the same rules and the same custom
 * error names. The Hardhat suite (contracts/test/AgentTeam.ts) runs the gateway against
 * the real contract; this model lets the gateway and agent suites run without a chain.
 */
import { ROOT_PARENT, grantHash, type GrantRecord, type GrantTerms } from "@qorax/core";
import { getAddress, type Address, type Hex } from "viem";
import type { PolicyReader } from "./policy.ts";

const MAX_DEPTH = 8;

/** A refusal with the contract's custom error name, e.g. ExceedsParentBudget. */
export class PolicyRefusal extends Error {
  constructor(
    readonly errorName: string,
    readonly args: unknown[] = [],
  ) {
    super(`${errorName}(${args.map(String).join(", ")})`);
  }
}

interface TaskState {
  owner: Address;
  agent: Address;
  budget: bigint;
  perCallCap: bigint;
  expiresAt: number;
  closed: boolean;
}

export class MemoryPolicyManager implements PolicyReader {
  private readonly tasks = new Map<string, TaskState>();
  private readonly grants = new Map<string, GrantRecord>();
  private readonly nonces = new Set<string>();
  /** Every recorded grant hash, in order. */
  readonly recorded: Hex[] = [];
  /** Delay on every read, so concurrent callers interleave as they would over RPC. */
  readDelayMs = 0;

  constructor(
    readonly o: { chainId: number; address: Address; now: () => number; usable?: (versionKey: Hex) => boolean },
  ) {}

  openTask(taskId: Hex, t: Omit<TaskState, "closed">): void {
    this.tasks.set(taskId.toLowerCase(), { ...t, owner: getAddress(t.owner), agent: getAddress(t.agent), closed: false });
  }

  closeTask(taskId: Hex): void {
    const t = this.tasks.get(taskId.toLowerCase());
    if (t) t.closed = true;
  }

  recordGrant(sender: Address, t: GrantTerms): Hex {
    const task = this.tasks.get(t.taskId.toLowerCase());
    if (!task) throw new PolicyRefusal("UnknownTask");
    if (task.closed) throw new PolicyRefusal("TaskClosed");
    if (getAddress(sender) !== task.owner) throw new PolicyRefusal("NotTaskOwner");
    if (getAddress(t.agent) !== task.agent) throw new PolicyRefusal("AgentMismatch");
    if (t.budget > task.budget || t.perCallCap > task.perCallCap || Number(t.expiresAt) > task.expiresAt) throw new PolicyRefusal("ExceedsTask");
    this.checkTerms(sender, t);
    return this.store(sender, t, task.owner, ROOT_PARENT, 0);
  }

  delegate(sender: Address, parentHash: Hex, t: GrantTerms): Hex {
    const p = this.grants.get(parentHash.toLowerCase());
    if (!p) throw new PolicyRefusal("UnknownGrant");
    if (getAddress(sender) !== getAddress(p.agent)) throw new PolicyRefusal("NotGrantee");
    if (!this.active(parentHash)) throw new PolicyRefusal("GrantNotActive");
    if (p.depth >= MAX_DEPTH) throw new PolicyRefusal("TooDeep");
    if (t.taskId.toLowerCase() !== p.taskId.toLowerCase()) throw new PolicyRefusal("TaskMismatch");
    this.checkTerms(sender, t);
    const available = p.budget - p.delegated;
    if (t.budget > available) throw new PolicyRefusal("ExceedsParentBudget", [t.budget, available]);
    if (t.perCallCap > p.perCallCap) throw new PolicyRefusal("ExceedsParentPerCallCap");
    if (t.maxCalls > p.maxCalls) throw new PolicyRefusal("ExceedsParentCalls");
    if (Number(t.expiresAt) > p.expiresAt) throw new PolicyRefusal("ExceedsParentExpiry");
    const parentCaps = new Set(p.capabilities.map((k) => k.toLowerCase()));
    for (const k of t.capabilities) if (!parentCaps.has(k.toLowerCase())) throw new PolicyRefusal("CapabilityNotInParent", [k]);
    p.delegated += t.budget;
    return this.store(sender, t, p.owner, parentHash, p.depth + 1);
  }

  revoke(sender: Address, h: Hex): void {
    const g = this.grants.get(h.toLowerCase());
    if (!g) throw new PolicyRefusal("UnknownGrant");
    if (getAddress(sender) !== getAddress(g.owner) && getAddress(sender) !== getAddress(g.issuer)) throw new PolicyRefusal("NotAuthorized");
    if (g.revoked) throw new PolicyRefusal("AlreadyRevoked");
    g.revoked = true;
  }

  // ---------------------------------------------------------------- PolicyReader

  async getGrant(h: Hex): Promise<GrantRecord | null> {
    await this.pause();
    const g = this.grants.get(h.toLowerCase());
    return g ? { ...g, capabilities: [...g.capabilities] } : null;
  }

  async isGrantActive(h: Hex): Promise<boolean> {
    await this.pause();
    return this.active(h);
  }

  async authorizes(h: Hex, agent: Address, versionKey: Hex, amount: bigint): Promise<boolean> {
    await this.pause();
    const g = this.grants.get(h.toLowerCase());
    if (!g) return false;
    return getAddress(g.agent) === getAddress(agent) && amount <= g.perCallCap && g.capabilities.some((k) => k.toLowerCase() === versionKey.toLowerCase()) && this.active(h);
  }

  // ---------------------------------------------------------------- internal

  private active(h: Hex): boolean {
    const g = this.grants.get(h.toLowerCase());
    if (!g || this.o.now() > g.expiresAt) return false;
    let cur: GrantRecord | undefined = g;
    for (let i = 0; i <= MAX_DEPTH && cur; i++) {
      if (cur.revoked) return false;
      if (cur.parent === ROOT_PARENT) break;
      cur = this.grants.get(cur.parent.toLowerCase());
    }
    return !this.tasks.get(g.taskId.toLowerCase())?.closed;
  }

  private checkTerms(sender: Address, t: GrantTerms): void {
    if (Number(t.expiresAt) <= this.o.now()) throw new PolicyRefusal("BadExpiry");
    if (t.maxCalls === 0 || t.perCallCap > t.budget) throw new PolicyRefusal("BadLimits");
    if (t.capabilities.length === 0) throw new PolicyRefusal("NoCapabilities");
    for (let i = 0; i < t.capabilities.length; i++) {
      if (i > 0 && BigInt(t.capabilities[i]!) <= BigInt(t.capabilities[i - 1]!)) throw new PolicyRefusal("CapabilitiesNotSorted");
      if (this.o.usable && !this.o.usable(t.capabilities[i]!)) throw new PolicyRefusal("CapabilityNotUsable", [t.capabilities[i]]);
    }
    if (this.nonces.has(`${getAddress(sender)}|${t.nonce}`)) throw new PolicyRefusal("NonceUsed");
  }

  private store(sender: Address, t: GrantTerms, owner: Address, parent: Hex, depth: number): Hex {
    const h = grantHash(this.o.chainId, this.o.address, owner, parent, t);
    if (this.grants.has(h.toLowerCase())) throw new PolicyRefusal("GrantExists");
    this.nonces.add(`${getAddress(sender)}|${t.nonce}`);
    this.grants.set(h.toLowerCase(), {
      grantHash: h,
      taskId: t.taskId,
      owner,
      issuer: getAddress(sender),
      agent: getAddress(t.agent),
      parent,
      depth,
      revoked: false,
      maxCalls: t.maxCalls,
      expiresAt: Number(t.expiresAt),
      createdAt: this.o.now(),
      budget: t.budget,
      perCallCap: t.perCallCap,
      delegated: 0n,
      nonce: t.nonce,
      capabilities: [...t.capabilities],
    });
    this.recorded.push(h);
    return h;
  }

  private pause(): Promise<void> {
    return this.readDelayMs > 0 ? new Promise((r) => setTimeout(r, this.readDelayMs)) : Promise.resolve();
  }
}
