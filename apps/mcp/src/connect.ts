/**
 * Qore Connect: what the MCP tools and the console's approval routes do, independent of
 * transport and of where tasks run (the local control API or the hosted function).
 *
 * The rule it enforces: a model may search, inspect and PROPOSE; only an authorization
 * reference produced by the owner's approval screen (an ML-DSA-87 signature by the escrow
 * owner over the exact proposal) lets run_task fund and start anything.
 */
import type { Address, Hex } from "viem";
import { formatEther } from "viem";
import type { MessageSigner, QoreNetwork } from "@qorax/core";
import type { Store } from "@qorax/store";
import {
  decodeReference,
  encodeReference,
  signAuthorization,
  verifyAuthorization,
  AUTH_TTL,
  authorizationSignText,
  unsignedAuthorization,
  walletSignedAuthorization,
  type UnsignedAuthorization,
} from "./authorization.ts";
import { CLOCK_SKEW, QORESIGN_SCHEME } from "@qorax/core";
import { searchCatalog, uqorToQor, type CatalogEntry, type CatalogSource, type SearchConstraints } from "./catalog.ts";
import { chainReceipt, chainTaskStatus, type ChainReader, type ChainTaskView } from "./chain.ts";
import type { DeliverableVerifier } from "./deliverables.ts";
import { PROPOSAL_TTL, newTaskId, openProposal, permissionCard, proposalHash, sealProposal, type PermissionCard, type Proposal } from "./proposal.ts";

/** The task as the control API and the hosted runner take it (apps/control NewTaskInput). */
export interface TaskInput {
  goal: string;
  capabilities: string[];
  budgetQor: string;
  perCallQor: string;
  hours: number;
  maxCalls: number;
  competitors?: string[];
}

export interface RunStep {
  kind: string;
  message: string;
  url?: string;
  at?: string;
}

export interface RunSettlement {
  capability: string;
  amountWei: string;
  txHash?: string;
  url?: string;
  reason?: string;
}

export interface RunOutcome {
  status: "done" | "failed" | "running";
  error?: string;
  steps: RunStep[];
  settlements: RunSettlement[];
  deliverables?: { deckTitle: string; slides: number; mode: string; report?: string; pptxBase64?: string; downloadUrl?: string; reportUrl?: string };
  /** Agent F's on-chain deliverable, when the run minted one. */
  deliverable?: { tokenId?: string; sealedHash?: string; uri?: string };
}

/** Where tasks actually run. */
export interface TaskRunner {
  /**
   * Fund, grant and run a task under the proposal's task id. Resolves when it finishes,
   * or with status "running" once `deadlineMs` has passed (the task keeps going).
   */
  run(input: TaskInput, taskId: Hex, onStep: (s: RunStep) => void, o: { deadlineMs: number }): Promise<RunOutcome>;
  /** A task is being driven right now (the local control API runs one at a time). */
  busy?(): boolean;
  /** What the local control API remembers about a task. */
  local?(taskId: Hex): Promise<RunOutcome | undefined>;
}

export interface ConnectDeps {
  mode: "local" | "hosted";
  net: QoreNetwork;
  escrow: Address;
  provider: Address;
  /** The escrow owner: qor1 (whose approval counts) and 0x (who owns escrow tasks). */
  owner: { cosmos: string; evm: string };
  /** Signs approvals. Only the console's approve route reaches it, never a tool. */
  ownerSigner: MessageSigner;
  /** HMAC key for proposal tokens (proposalSealKey). */
  sealKey: Uint8Array;
  catalog: CatalogSource;
  catalogNote?: string;
  store?: Store;
  chain: ChainReader;
  /** ML-DSA-87 key registered on chain for an address (chainKeyLookup). */
  publicKeyOf: (address: string) => Promise<Uint8Array | undefined>;
  /** apps/control validateTask. */
  validateTask: (input: Partial<TaskInput>, known: string[]) => string | undefined;
  /** Console link for a proposal token. */
  approvalUrl: (token: string) => string;
  runner: TaskRunner;
  closeTask: (taskId: Hex) => Promise<{ url: string }>;
  deliverables: DeliverableVerifier;
  /** How long run_task waits before returning "running", ms. */
  runDeadlineMs?: number;
  now?: () => number;
  /** The Liquidity Guardian (packages/guardian guardianMcpSource); its tools fail politely without it. */
  guardian?: GuardianToolSource;
}

/** What the Guardian tools need (implemented by @qorax/guardian's guardianMcpSource). */
export interface GuardianToolSource {
  status(): Promise<Record<string, unknown>>;
  decisions(limit: number): Promise<object[]>;
  proposeMandate(
    draft: {
      pool: string;
      maxPerTx: string;
      maxPerDay: string;
      maxSlippageBps: number;
      cashOut: { kind: "none" } | { kind: "price-below"; price: string } | { kind: "drawdown"; pct: number } | { kind: "at-expiry" };
      dataBudgetQor: string;
      dataPerCallQor: string;
      maxDataCalls: number;
      expiryHours: number;
    },
    o?: { vault?: string; rationale?: string },
  ): Promise<{ token: string; approvalUrl: string; proposal: object; card: string[] }>;
}

export class ConnectError extends Error {}

export interface ProposeInput {
  goal: string;
  inputs?: { competitors?: string[]; capabilities?: string[] };
  budget: { totalQor: string; perCallQor?: string; maxCalls?: number; hours?: number };
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
export const checkTaskId = (id: string): Hex => {
  if (!HEX32.test(id)) throw new ConnectError("task_id must be 0x followed by 64 hex characters");
  return id.toLowerCase() as Hex;
};

/** Default services for the research-to-deck task. */
const DEFAULT_CAPS = ["research.competitors", "docs.outline", "model.claude"];

const short = (s: string | undefined, n: number) => (s && s.length > n ? `${s.slice(0, n)}... [truncated, ${s.length} chars]` : s);

export function createConnect(d: ConnectDeps) {
  const now = d.now ?? (() => Math.floor(Date.now() / 1000));
  const usedNonces = new Set<string>();
  const results = new Map<string, RunOutcome>();
  const deadline = d.runDeadlineMs ?? 270_000;

  async function entries(): Promise<CatalogEntry[]> {
    return d.catalog.list();
  }

  /** Approval and run both re-check the terms against today's catalog. */
  async function checkTerms(p: Proposal): Promise<string | undefined> {
    if (p.chainId !== d.net.chainId || p.evmChainId !== d.net.evmChainId) return "the proposal is for another chain";
    if (p.escrow.toLowerCase() !== d.escrow.toLowerCase()) return "the proposal names another escrow contract";
    if (p.owner !== d.owner.cosmos) return "the proposal names another owner";
    if (p.provider.toLowerCase() !== d.provider.toLowerCase()) return "the proposal names another provider";
    const list = await entries();
    for (const c of p.capabilities) {
      const e = list.find((x) => x.capabilityId === c.id);
      if (!e || !e.available) return `capability ${c.id} is no longer available`;
      if (e.version !== c.version) return `capability ${c.id} changed version (${c.version} approved, ${e.version} now)`;
      if (BigInt(e.priceUqor) > BigInt(c.priceUqor)) return `capability ${c.id} now costs more than approved`;
    }
    return d.validateTask(toInput(p), list.filter((e) => e.available).map((e) => e.capabilityId));
  }

  const toInput = (p: Proposal): TaskInput => ({
    goal: p.goal,
    capabilities: p.capabilities.map((c) => c.id),
    budgetQor: p.budget.totalQor,
    perCallQor: p.budget.perCallQor,
    hours: p.hours,
    maxCalls: p.budget.maxCalls,
    ...(p.inputs.competitors?.length ? { competitors: p.inputs.competitors } : {}),
  });

  async function chainView(taskId: Hex): Promise<ChainTaskView | { error: string }> {
    try {
      return await chainTaskStatus(d.chain, d.net, taskId);
    } catch (e) {
      return { error: `chain read failed: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  async function localOutcome(taskId: Hex): Promise<RunOutcome | undefined> {
    return results.get(taskId) ?? (await d.runner.local?.(taskId)) ?? (await d.store?.get<RunOutcome>(`results/${taskId}`));
  }

  return {
    mode: d.mode,
    /** The Liquidity Guardian tools' source (guardian_status, guardian_decisions, propose_mandate). */
    guardian(): GuardianToolSource {
      if (!d.guardian) throw new ConnectError("the Liquidity Guardian is not enabled on this backend");
      return d.guardian;
    },
    get catalogKind() {
      return d.catalog.kind;
    },
    get catalogNote() {
      return d.catalog.note ?? d.catalogNote;
    },
    hasStore: Boolean(d.store),

    async search(query: string, constraints: SearchConstraints = {}) {
      const found = searchCatalog(await entries(), query, constraints);
      // Read after listing: a fallback catalog says which source answered.
      const note = d.catalog.note ?? d.catalogNote;
      return {
        source: d.catalog.kind,
        ...(note ? { note } : {}),
        count: found.length,
        capabilities: found.map((e) => ({
          capability_id: e.capabilityId,
          version: e.version,
          title: e.title,
          description: short(e.description, 300),
          price_qor_per_call: e.priceQor,
          destinations: e.allowedDestinations,
          available: e.available,
          ...(e.unavailableReason ? { unavailable_reason: e.unavailableReason } : {}),
        })),
      };
    },

    async inspect(id: string, version?: string) {
      const list = await entries();
      const all = list.filter((e) => e.capabilityId === id);
      if (all.length === 0) throw new ConnectError(`no capability "${id}"; use search_capabilities`);
      const e = version ? all.find((x) => x.version === version) : all[0];
      if (!e) throw new ConnectError(`capability ${id} has no version ${version}; available: ${all.map((x) => x.version).join(", ")}`);
      return {
        capability_id: e.capabilityId,
        version: e.version,
        title: e.title,
        description: short(e.description, 1000),
        provider_id: e.providerId,
        pricing: { asset: "QOR", unit: "call", amount: e.priceQor },
        allowed_destinations: e.allowedDestinations,
        required_permissions: e.requiredPermissions,
        signature_algorithm: e.signatureAlgorithm,
        source: e.source,
        registered_on_chain: e.source === "on-chain",
        ...(e.manifest
          ? {
              verified_against_chain: Boolean(e.verified),
              capability_registry: e.registry ?? null,
              manifest_hash: e.manifestHash ?? null,
              artifact_hash: e.manifest.artifactHash,
              input_schema_hash: e.manifest.inputSchemaHash,
              runtime_profile: e.manifest.runtimeProfile,
              x402: e.manifest.x402,
            }
          : { note: "Served by the Qorax gateway's built-in list; it has no signed on-chain manifest, artifact hash or x402 terms." }),
        available: e.available,
        ...(e.unavailableReason ? { unavailable_reason: e.unavailableReason } : {}),
        how_it_is_paid: "Each call returns a gateway receipt signed with ML-DSA-87; TaskEscrow pays the provider only after pqcVerify accepts it, within the approved cap.",
      };
    },

    async propose(input: ProposeInput) {
      const list = (await entries()).filter((e) => e.available);
      const wanted = input.inputs?.capabilities?.length ? input.inputs.capabilities : DEFAULT_CAPS.filter((id) => list.some((e) => e.capabilityId === id));
      const chosen: CatalogEntry[] = [];
      for (const id of [...new Set(wanted)]) {
        const e = list.find((x) => x.capabilityId === id);
        if (!e) throw new ConnectError(`capability "${id}" is not available here; use search_capabilities`);
        chosen.push(e);
      }
      const total = input.budget.totalQor;
      const perCall = input.budget.perCallQor ?? (Number(total) >= 1 ? "1" : total);
      const task: TaskInput = {
        goal: (input.goal ?? "").trim(),
        capabilities: chosen.map((c) => c.capabilityId),
        budgetQor: total,
        perCallQor: perCall,
        hours: input.budget.hours ?? 1,
        maxCalls: input.budget.maxCalls ?? 10,
        ...(input.inputs?.competitors?.length ? { competitors: input.inputs.competitors.map((s) => String(s).trim()).filter(Boolean) } : {}),
      };
      const problem = d.validateTask(task, list.map((e) => e.capabilityId));
      if (problem) throw new ConnectError(problem);
      const tooDear = chosen.find((c) => Number(c.priceQor) > Number(perCall));
      if (tooDear) throw new ConnectError(`the per-call cap ${perCall} QOR is below the price of ${tooDear.capabilityId} (${tooDear.priceQor} QOR)`);

      const t = now();
      const proposal: Proposal = {
        v: 1,
        kind: "qorax/proposal",
        taskId: newTaskId(),
        chainId: d.net.chainId,
        evmChainId: d.net.evmChainId,
        escrow: d.escrow,
        owner: d.owner.cosmos,
        provider: d.provider,
        goal: task.goal,
        inputs: task.competitors ? { competitors: task.competitors } : {},
        capabilities: chosen.map((c) => ({ id: c.capabilityId, version: c.version, title: c.title, priceUqor: c.priceUqor, destinations: c.allowedDestinations })),
        budget: { asset: "QOR", totalQor: task.budgetQor, perCallQor: task.perCallQor, maxCalls: task.maxCalls },
        hours: task.hours,
        createdAt: t,
        approveBy: t + PROPOSAL_TTL,
      };
      const token = sealProposal(d.sealKey, proposal);
      await d.store?.put(`proposals/${proposal.taskId}`, { token, createdAt: t }).catch(() => undefined);
      return { proposal, token, hash: proposalHash(proposal), card: permissionCard(proposal), approvalUrl: d.approvalUrl(token) };
    },

    /** The console's view of a proposal before approving. */
    async inspectProposal(token: unknown) {
      const o = openProposal(d.sealKey, token);
      if (!o.ok) throw new ConnectError(o.reason);
      const problem = await checkTerms(o.proposal);
      const onChain = await d.chain.task(o.proposal.taskId).catch(() => null);
      return {
        proposal: o.proposal,
        hash: o.hash,
        card: permissionCard(o.proposal),
        expired: now() > o.proposal.approveBy,
        alreadyUsed: Boolean(onChain),
        ...(problem ? { problem } : {}),
      };
    },

    /**
     * The owner approves: sign the authorization with the owner's ML-DSA-87 key. Reached
     * only from the console's approval route (access code in hosted mode), never a tool.
     */
    async approve(token: unknown) {
      const o = openProposal(d.sealKey, token);
      if (!o.ok) throw new ConnectError(o.reason);
      if (now() > o.proposal.approveBy) throw new ConnectError("this proposal expired; ask the assistant to propose again");
      const problem = await checkTerms(o.proposal);
      if (problem) throw new ConnectError(problem);
      if (await d.chain.task(o.proposal.taskId)) throw new ConnectError("this task already exists on chain");
      const auth = signAuthorization(d.ownerSigner, {
        chainId: d.net.chainId,
        taskId: o.proposal.taskId,
        proposalHash: o.hash,
        ttlSeconds: AUTH_TTL,
        now: now(),
      });
      const reference = encodeReference(token as string, auth);
      await d.store?.put(`approvals/${o.proposal.taskId}`, { reference, approvedAt: auth.issuedAt, expiresAt: auth.expiresAt });
      return { reference, taskId: o.proposal.taskId, proposalHash: o.hash, expiresAt: auth.expiresAt };
    },

    /**
     * Browser approval, step 1: the exact text the owner's wallet must sign (QoreX
     * signArbitrary). Nothing is signed or stored here; any page may ask.
     */
    async approvalRequest(token: unknown) {
      const o = openProposal(d.sealKey, token);
      if (!o.ok) throw new ConnectError(o.reason);
      if (now() > o.proposal.approveBy) throw new ConnectError("this proposal expired; ask the assistant to propose again");
      const problem = await checkTerms(o.proposal);
      if (problem) throw new ConnectError(problem);
      if (await d.chain.task(o.proposal.taskId)) throw new ConnectError("this task already exists on chain");
      const unsigned = unsignedAuthorization({
        chainId: d.net.chainId,
        from: d.owner.cosmos,
        taskId: o.proposal.taskId,
        proposalHash: o.hash,
        ttlSeconds: AUTH_TTL,
        now: now(),
        scheme: QORESIGN_SCHEME,
      });
      return { authorization: unsigned, text: authorizationSignText(unsigned), signer: d.owner.cosmos, signerEvm: d.owner.evm, chainId: d.net.chainId };
    },

    /**
     * Browser approval, step 2: the owner's wallet signed the text. The signature must verify
     * (classical half and ML-DSA-87 half, the latter against the owner's key on chain) before a
     * reference is issued. The backend's own key signs nothing here.
     */
    async approveSigned(token: unknown, authorization: unknown, signature: unknown) {
      const o = openProposal(d.sealKey, token);
      if (!o.ok) throw new ConnectError(o.reason);
      if (now() > o.proposal.approveBy) throw new ConnectError("this proposal expired; ask the assistant to propose again");
      const a = (authorization ?? {}) as Partial<UnsignedAuthorization>;
      if (a.scheme !== QORESIGN_SCHEME) throw new ConnectError("not a wallet-signed authorization");
      if (a.taskId !== o.proposal.taskId || a.proposalHash !== o.hash) throw new ConnectError("the signed authorization is for another proposal");
      if (a.from !== d.owner.cosmos) throw new ConnectError(`only the task owner ${d.owner.cosmos} can approve; the wallet signed as ${String(a.from)}`);
      if (typeof a.issuedAt !== "number" || typeof a.expiresAt !== "number" || a.issuedAt > now() + CLOCK_SKEW || a.issuedAt < now() - AUTH_TTL || a.expiresAt - a.issuedAt > AUTH_TTL) {
        throw new ConnectError("the signed authorization's times are out of range; ask for a fresh approval request");
      }
      const problem = await checkTerms(o.proposal);
      if (problem) throw new ConnectError(problem);
      if (await d.chain.task(o.proposal.taskId)) throw new ConnectError("this task already exists on chain");
      const auth = walletSignedAuthorization(a as UnsignedAuthorization, signature);
      const check = await verifyAuthorization(auth, {
        chainId: d.net.chainId,
        owner: d.owner.cosmos,
        taskId: o.proposal.taskId,
        proposalHash: o.hash,
        approveBy: o.proposal.approveBy,
        publicKeyOf: d.publicKeyOf,
        now: now(),
      });
      if (!check.ok) throw new ConnectError(check.reason);
      const reference = encodeReference(token as string, auth);
      await d.store?.put(`approvals/${o.proposal.taskId}`, { reference, approvedAt: auth.issuedAt, expiresAt: auth.expiresAt, signedBy: "owner's wallet (QoreSign)" });
      return { reference, taskId: o.proposal.taskId, proposalHash: o.hash, expiresAt: auth.expiresAt, scheme: QORESIGN_SCHEME };
    },

    async authorizationStatus(taskIdRaw: string, token?: string) {
      const taskId = checkTaskId(taskIdRaw);
      const saved = token ? undefined : await d.store?.get<{ token: string }>(`proposals/${taskId}`);
      const t = token ?? saved?.token;
      let approvalUrl: string | undefined;
      if (t) {
        const o = openProposal(d.sealKey, t);
        if (!o.ok) throw new ConnectError(o.reason);
        if (o.proposal.taskId !== taskId) throw new ConnectError("that proposal is for another task");
        approvalUrl = d.approvalUrl(t);
      }
      if (await d.chain.task(taskId).catch(() => null)) return { status: "used", task_id: taskId, message: "This task is already funded on chain; use get_task_status." };
      if (d.store) {
        const a = await d.store.get<{ reference: string; expiresAt: number }>(`approvals/${taskId}`);
        if (a && a.expiresAt > now()) return { status: "approved", task_id: taskId, authorization_reference: a.reference, expires_at: new Date(a.expiresAt * 1000).toISOString() };
        if (a) return { status: "expired", task_id: taskId, ...(approvalUrl ? { approval_url: approvalUrl } : {}), message: "The approval expired; ask the owner to approve again." };
        return {
          status: "pending",
          task_id: taskId,
          ...(approvalUrl ? { approval_url: approvalUrl } : {}),
          message: "Not approved yet. Ask the owner to open the approval link, review the permission card and approve. Then call request_authorization again.",
        };
      }
      return {
        status: "unknown",
        task_id: taskId,
        ...(approvalUrl ? { approval_url: approvalUrl } : {}),
        message:
          "This server keeps no state. Ask the owner to open the approval link and approve; the console then shows an authorization reference. Ask them to paste it here, then call run_task with it.",
      };
    },

    /** Verify the owner's authorization, then fund and run. Nothing is funded before every check passes. */
    async run(taskIdRaw: string, reference: unknown, onStep: (s: RunStep) => void = () => {}) {
      const taskId = checkTaskId(taskIdRaw);
      const ref = decodeReference(reference);
      if (!ref.ok) throw new ConnectError(ref.reason);
      const o = openProposal(d.sealKey, ref.proposalToken);
      if (!o.ok) throw new ConnectError(`authorization refused: ${o.reason}`);
      if (o.proposal.taskId !== taskId) throw new ConnectError("authorization refused: the reference is for another task");
      const check = await verifyAuthorization(ref.auth, {
        chainId: d.net.chainId,
        owner: d.owner.cosmos,
        taskId,
        proposalHash: o.hash,
        approveBy: o.proposal.approveBy,
        publicKeyOf: d.publicKeyOf,
        now: now(),
      });
      if (!check.ok) throw new ConnectError(`authorization refused: ${check.reason}`);
      const problem = await checkTerms(o.proposal);
      if (problem) throw new ConnectError(`authorization refused: ${problem}`);
      // Replay: the chain is the final word (a funded task id cannot be opened again) ...
      if (await d.chain.task(taskId)) throw new ConnectError("authorization refused: already used (this task exists on chain)");
      if (d.runner.busy?.()) throw new ConnectError("another task is running here; try again when it finishes");
      // ... and the nonce is claimed before any money moves, so two concurrent calls cannot both pass.
      const nonceKey = `${ref.auth.from}:${ref.auth.nonce}`;
      if (usedNonces.has(nonceKey)) throw new ConnectError("authorization refused: replayed (this reference was already used)");
      if (d.store && !(await d.store.putIfAbsent(`auth-nonces/${ref.auth.nonce}`, { taskId, at: now() }))) {
        throw new ConnectError("authorization refused: replayed (this reference was already used)");
      }
      usedNonces.add(nonceKey);

      onStep({ kind: "authorized", message: `Owner's ML-DSA-87 approval verified for proposal ${o.hash.slice(0, 10)}...` });
      const outcome = await d.runner.run(toInput(o.proposal), taskId, onStep, { deadlineMs: deadline });
      results.set(taskId, outcome);
      if (d.store && outcome.status !== "running") {
        const { pptxBase64, ...rest } = outcome.deliverables ?? ({} as NonNullable<RunOutcome["deliverables"]>);
        await d.store.put(`results/${taskId}`, { ...outcome, ...(outcome.deliverables ? { deliverables: rest } : {}) }).catch(() => undefined);
        if (pptxBase64) await d.store.putBlob(`files/${taskId}/presentation.pptx`, Buffer.from(pptxBase64, "base64")).catch(() => undefined);
      }
      return summarize(taskId, outcome);
    },

    async status(taskIdRaw: string) {
      const taskId = checkTaskId(taskIdRaw);
      const [chain, local] = await Promise.all([chainView(taskId), localOutcome(taskId)]);
      const chainState = "state" in chain ? chain.state : undefined;
      if (!local && chainState === "not-found") {
        return { task_id: taskId, status: "not-found", message: "No such task on chain. If it was just proposed, it runs only after the owner approves and run_task is called." };
      }
      return {
        task_id: taskId,
        status: chainState === "closed" ? "closed" : (local?.status ?? chainState ?? "unknown"),
        ...(local ? { run: { status: local.status, error: local.error, recent_steps: local.steps.slice(-15) } } : {}),
        chain,
        source_of_truth: "TaskEscrow on chain" + (local ? " (plus this backend's run log)" : " (this backend keeps no task log)"),
      };
    },

    async result(taskIdRaw: string) {
      const taskId = checkTaskId(taskIdRaw);
      const [chain, local] = await Promise.all([chainView(taskId), localOutcome(taskId)]);
      const tokenId = local?.deliverable?.tokenId ?? (await d.deliverables.tokenForTask?.(taskId).catch(() => undefined))?.toString();
      const deliverable = tokenId
        ? { token_id: tokenId, ...(await d.deliverables.verify(BigInt(tokenId))) }
        : { ok: false, problems: [d.deliverables.wired ? "no deliverable token recorded for this task" : (d.deliverables.reason ?? "deliverable verification is not configured")] };
      const deliv = local?.deliverables;
      return {
        task_id: taskId,
        status: local?.status ?? ("state" in chain ? chain.state : "unknown"),
        ...(deliv
          ? {
              deck: { title: deliv.deckTitle, slides: deliv.slides, planned_by: deliv.mode },
              ...(deliv.downloadUrl ? { download: { presentation: deliv.downloadUrl, report: deliv.reportUrl } } : {}),
              ...(deliv.report ? { report_markdown: short(deliv.report, 6000) } : {}),
            }
          : { note: d.store || d.mode === "local" ? "No deliverables recorded for this task yet." : "This backend keeps no results (no store configured). run_task returned the report when it finished; payments are on chain below." }),
        payments: "charges" in chain ? chain.charges : chain,
        deliverable_on_chain: deliverable,
      };
    },

    async cancel(taskIdRaw: string) {
      const taskId = checkTaskId(taskIdRaw);
      const st = await d.chain.task(taskId);
      if (!st) throw new ConnectError("no such task on chain: nothing to cancel (an unapproved proposal simply expires)");
      if (st.owner.toLowerCase() !== d.owner.evm.toLowerCase()) throw new ConnectError("this task belongs to another owner");
      if (st.closed) return { task_id: taskId, closed: true, already: true, message: "Already closed; the remaining budget was refunded then." };
      if (d.runner.busy?.() && (await d.runner.local?.(taskId))?.status === "running") {
        throw new ConnectError("the agent is still running this task here; cancel when the run finishes");
      }
      // TaskEscrow's `budget` is the unspent balance: exactly what close() refunds.
      const refund = st.budgetWei;
      const { url } = await d.closeTask(taskId);
      return { task_id: taskId, closed: true, refund_qor: formatEther(refund), spent_qor: formatEther(st.spentWei), tx: url };
    },

    async verifyReceipt(receiptIdRaw: string) {
      const id = checkTaskId(receiptIdRaw);
      return chainReceipt(d.chain, d.net, id);
    },

    async verifyDeliverable(tokenId: string) {
      if (!/^\d{1,78}$/.test(tokenId)) throw new ConnectError("token_id must be a decimal token number");
      const registry = d.deliverables.registry;
      return {
        token_id: tokenId,
        registry: registry ?? null,
        ...(registry ? { token_explorer: `${d.net.explorer}/token/${registry}` } : {}),
        ...(await d.deliverables.verify(BigInt(tokenId))),
      };
    },

    /** For the permission-card resource. */
    card(token: string): PermissionCard {
      const o = openProposal(d.sealKey, token);
      if (!o.ok) throw new ConnectError(o.reason);
      return permissionCard(o.proposal);
    },

    async listProposals(): Promise<{ taskId: string; token: string }[]> {
      if (!d.store) return [];
      const keys = (await d.store.list("proposals/")).slice(-20);
      const out: { taskId: string; token: string }[] = [];
      for (const k of keys) {
        const v = await d.store.get<{ token: string }>(k);
        if (v) out.push({ taskId: k.slice("proposals/".length), token: v.token });
      }
      return out;
    },
  };
}

export type Connect = ReturnType<typeof createConnect>;

function summarize(taskId: Hex, o: RunOutcome) {
  const paid = o.settlements.filter((s) => s.txHash).reduce((s, x) => s + BigInt(x.amountWei), 0n);
  return {
    task_id: taskId,
    status: o.status,
    ...(o.error ? { error: short(o.error, 500) } : {}),
    spent_qor: formatEther(paid),
    settlements: o.settlements.map((s) => ({ capability: s.capability, amount_qor: formatEther(BigInt(s.amountWei)), ...(s.url ? { tx: s.url } : { refused: s.reason }) })),
    ...(o.deliverables
      ? {
          deck: { title: o.deliverables.deckTitle, slides: o.deliverables.slides, planned_by: o.deliverables.mode },
          ...(o.deliverables.report ? { report_markdown: short(o.deliverables.report, 4000) } : {}),
          ...(o.deliverables.downloadUrl ? { download: o.deliverables.downloadUrl } : {}),
        }
      : {}),
    steps: o.steps.slice(-20).map((s) => ({ kind: s.kind, message: short(s.message, 300), ...(s.url ? { url: s.url } : {}) })),
    next:
      o.status === "running"
        ? "Still running: poll get_task_status, then get_task_result."
        : "Call get_task_result for the deliverables and receipts, then cancel_task to close the escrow and refund what was not spent.",
  };
}

export { uqorToQor };
