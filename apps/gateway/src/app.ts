import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { keccak256, type Address, type Hex } from "viem";
import {
  NonceStore,
  QORECHAIN_L2,
  X402_RECEIPT_DOMAIN,
  X402_VERSION,
  encodeX402Header,
  isQorAccountAddress,
  resultHashOf,
  signReceipt,
  uqorToWei,
  versionKey,
  verifyEnvelope,
  type Envelope,
  type MessageSigner,
  type PaymentRequirements,
  type PaymentResponse,
  type UsageReceipt,
} from "@qorax/core";
import type { DataAnalyzeCapability } from "@qorax/sandbox";
import type { CredentialBroker } from "@qorax/vault";
import { DATA_ANALYZE_ID, runDataAnalyze } from "./analyze.ts";
import { isDefiCapability, serveDefi, type DefiDeps } from "./defi.ts";
import { AuditLog } from "./audit.ts";
import { fmt } from "./budget.ts";
import { PolicyGate, type PolicyReader } from "./policy.ts";
import { CAPABILITIES, capabilityById, type CapabilityManifest } from "./capabilities.ts";
import { loadCredentials } from "./credentials.ts";
import { EgressDeniedError, type EgressOptions } from "./egress.ts";
import type { GeneratedCapabilities } from "./generated.ts";
import { ProviderAuthError, ProviderLimitError, callProvider } from "./provider.ts";
import type { CallModel, ModelRequest } from "./model.ts";
import { ModelUnavailableError } from "./model.ts";
import { sanitize, sanitizeModelMessage } from "./sanitize.ts";
import { PaymentLedger, paymentRequirements, verifyX402Payment, x402TermsSource, type X402Config } from "./x402.ts";
import { l2Requirement, paymentScheme, verifyX402L2Payment } from "./x402-l2.ts";

/** What the owner allows one agent to do through the gateway for one task. */
export interface GrantBody {
  /** The agent's qor1 address: only its signed messages are accepted for this task. */
  agent: string;
  capabilities: string[];
  maxCalls: number;
  /** Unix seconds. */
  expiresAt: number;
  /**
   * The task's root grant in PolicyManager. When set, every paid call is checked on chain
   * (authorizes) and budget-reserved, and the agent's delegated children are admitted.
   */
  policyGrant?: string;
}

/** A child agent presents its key and its on-chain child grant (see policy.ts). */
export interface DelegationBody {
  grantHash: string;
  /** Base64 ML-DSA-87 public key; the child grant's agent address commits to it. */
  publicKey: string;
  role?: string;
}

export interface InvokeBody {
  capability: string;
  input: Record<string, unknown>;
}

interface Grant extends Omit<GrantBody, "policyGrant"> {
  owner: string;
  calls: number;
  policyGrant?: Hex;
}

type SignedReceipt = Omit<UsageReceipt, "amountWei"> & { amountWei: string; signature: Hex };

export interface GatewayDeps {
  chainId: string;
  evmChainId: number;
  /** The gateway's own account: identity and receipt signer. */
  signer: MessageSigner;
  /** Registered ML-DSA-87 key of an address (chainKeyLookup in production). */
  publicKeyOf: (address: string) => Promise<Uint8Array | undefined>;
  /**
   * The credential vault: the only way the gateway uses a provider key. When absent, one
   * is built from the raw keys below (the pre-vault configuration, and tests).
   */
  credentials?: CredentialBroker;
  /** Raw provider keys, used only when `credentials` is absent. */
  upstreamApiKey?: string;
  modelApiKey?: string;
  tavilyApiKey?: string;
  /** Only this owner may create grants. */
  ownerAddress?: string;
  /** Receipts are signed only when both are set. */
  escrowAddress?: Address;
  providerAddress?: Address;
  /** Claude, with the key from the vault; absent when the gateway has none. */
  callModel?: CallModel;
  /** Pay-per-call at POST /x402/:capabilityId. Off when absent. */
  x402?: X402Config;
  /** Agent Factory capabilities (gen.*), run only in the sandbox after registry checks (generated.ts). */
  generated?: GeneratedCapabilities;
  /** PolicyManager reads (RegistryClient). Needed for on-chain task grants and child agents. */
  policy?: PolicyReader;
  /** Refuse task grants that do not name an on-chain PolicyManager grant. */
  requirePolicyGrant?: boolean;
  /** data.analyze in the isolated runtime (@qorax/sandbox); absent: the capability answers 503. */
  dataAnalyze?: DataAnalyzeCapability;
  /** Injected in tests: DNS and transport under the egress guard. */
  egress?: EgressOptions;
  /** oracle.price and pool.snapshot (defi.ts): network, addresses, clients. Defaults from the environment. */
  defi?: Omit<DefiDeps, "signer" | "evmChainId" | "egress">;
  now?: () => number;
  audit?: AuditLog;
}

type Served = { ok: true; result: unknown } | { ok: false; status: 400 | 403 | 422 | 502 | 503; reason: string; blocked?: boolean };

export function createGateway(deps: GatewayDeps) {
  const audit = deps.audit ?? new AuditLog();
  const nonces = new NonceStore();
  const grants = new Map<string, Grant>();
  const ledger = new PaymentLedger();
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const gate = new PolicyGate(deps.policy);
  // A malformed sender has no key: the chain's API rejects the lookup, and that becomes a 401
  // that is audited, not a 500. A failed lookup for a well-formed address still surfaces, so a
  // chain outage is never reported as "unknown sender".
  const chainKey = async (address: string) => {
    try {
      return await deps.publicKeyOf(address);
    } catch (e) {
      if (!isQorAccountAddress(address)) return undefined;
      throw e;
    }
  };
  // Child agents have no key on chain: theirs is committed in their child grant (policy.ts).
  const publicKeyOf = async (address: string) => gate.childKey(address) ?? (await chainKey(address));
  const capabilityOfKey = new Map(CAPABILITIES.map((c) => [versionKey(c.id, c.version).toLowerCase(), c.id]));
  const credentials =
    deps.credentials ??
    loadCredentials({ UPSTREAM_API_KEY: deps.upstreamApiKey, TAVILY_API_KEY: deps.tavilyApiKey, ANTHROPIC_API_KEY: deps.modelApiKey }).vault;
  credentials.subscribe((e) =>
    audit.record({
      kind: e.outcome === "released" ? "credential" : "blocked",
      actor: "vault",
      message:
        e.outcome === "released"
          ? `vault released "${e.name}" v${e.version} to ${e.capabilityId} for ${e.destination}`
          : `vault refused a credential to ${e.capabilityId} for ${e.destination || "?"}: ${e.reason}`,
      data: { capability: e.capabilityId, destination: e.destination, credential: e.name, version: e.version, outcome: e.outcome },
    }),
  );
  const verify = (env: Envelope, type: string) =>
    verifyEnvelope(env, { chainId: deps.chainId, expectedTo: "gateway", expectedType: type, publicKeyOf, nonces, now: now() });

  /** Run a capability and sanitize its result. Shared by the granted path and x402. */
  async function serve(cap: CapabilityManifest, input: Record<string, unknown>, who: { taskId?: string; actor?: string }): Promise<Served> {
    if (deps.generated?.handles(cap.id)) return deps.generated.serve(cap.id, input, who, audit);
    const isModel = cap.id === "model.claude";
    if (isModel && !deps.callModel) return { ok: false, status: 503, reason: "model provider not configured on the gateway", blocked: true };
    let raw: unknown;
    if (cap.id === DATA_ANALYZE_ID) {
      // The isolated runtime: no network, no secrets, a fresh sandbox per call (analyze.ts).
      const r = await runDataAnalyze(deps.dataAnalyze, input);
      if (!r.ok) {
        audit.record({ kind: r.status === 503 ? "blocked" : "error", taskId: who.taskId, actor: who.actor, message: `${cap.id}: ${r.reason}`, data: { capability: cap.id } });
        return { ok: false, status: r.status, reason: r.reason, blocked: r.status === 503 };
      }
      return { ok: true, result: sanitize(r.result, [], (t) => credentials.scrub(t)).value };
    }
    if (isDefiCapability(cap.id)) {
      // Public prices and chain reads, signed with the gateway's ML-DSA-87 key; no provider credential.
      const r = await serveDefi(cap.id, input, { ...deps.defi, signer: deps.signer, evmChainId: deps.evmChainId, egress: deps.egress });
      if (!r.ok) {
        audit.record({ kind: r.status === 503 ? "blocked" : "error", taskId: who.taskId, actor: who.actor, message: `${cap.id}: ${r.reason}`, data: { capability: cap.id } });
        return { ok: false, status: r.status, reason: r.reason, blocked: r.status === 503 };
      }
      return { ok: true, result: r.result };
    }
    try {
      raw = isModel
        ? await deps.callModel!(input as unknown as ModelRequest)
        : await callProvider({ capability: cap.id, input: input ?? {} }, { credentials, egress: deps.egress });
    } catch (e) {
      if (e instanceof ModelUnavailableError) return { ok: false, status: 503, reason: e.message, blocked: true };
      if (e instanceof EgressDeniedError) {
        audit.record({ kind: "blocked", taskId: who.taskId, actor: who.actor, message: `${cap.id}: ${e.message}`, data: { capability: cap.id, egress: e.code } });
        return { ok: false, status: 502, reason: e.message };
      }
      const reason =
        e instanceof ProviderAuthError || e instanceof ProviderLimitError || isModel ? (e as Error).message : `upstream error: ${(e as Error).message}`;
      audit.record({ kind: "error", taskId: who.taskId, actor: who.actor, message: reason });
      return { ok: false, status: 502, reason };
    }
    const secrets = [deps.upstreamApiKey, deps.modelApiKey, deps.tavilyApiKey].filter((s): s is string => Boolean(s));
    const scrub = (t: string) => credentials.scrub(t);
    const { value: result, redactions } = isModel ? sanitizeModelMessage(raw as { content?: unknown }, secrets, scrub) : sanitize(raw, secrets, scrub);
    if (redactions > 0) {
      audit.record({ kind: "redacted", taskId: who.taskId, actor: who.actor, message: `removed ${redactions} credential(s) from the ${cap.id} response`, data: { capability: cap.id, redactions } });
    }
    return { ok: true, result };
  }

  function receiptFor(cap: CapabilityManifest, result: unknown, r: { taskId: Hex; receiptId: Hex; provider: Address; escrow: Address; amountWei?: bigint }): SignedReceipt {
    const receipt: UsageReceipt = {
      taskId: r.taskId,
      receiptId: r.receiptId,
      provider: r.provider,
      amountWei: r.amountWei ?? uqorToWei(BigInt(cap.priceUqor)),
      resultHash: resultHashOf(result),
    };
    const signature = signReceipt(deps.signer, deps.evmChainId, r.escrow, receipt);
    return { ...receipt, amountWei: receipt.amountWei.toString(), signature };
  }

  const app = new Hono();
  app.use("/v1/*", cors());
  app.use("/x402/*", cors({ allowHeaders: ["content-type", "x-payment"], exposeHeaders: ["x-payment-response"] }));

  const termsOf = deps.x402 ? x402TermsSource(deps.x402, deps.chainId, now) : undefined;

  app.get("/health", (c) =>
    c.json({
      ok: true,
      gateway: deps.signer.cosmos,
      model: Boolean(deps.callModel),
      x402: Boolean(deps.x402?.payTo || deps.x402?.registry),
      ...(deps.x402 ? { x402Terms: deps.x402.registry ? "CapabilityRegistry" : "local price list" } : {}),
    }),
  );

  // x402 usage receipts waiting to be anchored in ReceiptRegistry (commitments only).
  app.get("/v1/x402/receipts", (c) => {
    const book = deps.x402?.receipts;
    if (!book) return c.json({ ok: false, reason: "x402 receipt anchoring is not configured" }, 404);
    return c.json({
      ok: true,
      receiptRegistry: book.registry,
      dropped: book.droppedCount,
      pending: book.pending().map(({ receiptId, commitment, capabilityId, amountWei, servedAt }) => ({ receiptId, commitment, capabilityId, amountWei, servedAt })),
    });
  });

  // The pending receipts as one batch signed by the gateway's ML-DSA-87 key: any funded
  // account (the owner, `pnpm x402:anchor`) relays it with ReceiptRegistry.anchorBatch.
  app.get("/v1/x402/receipts/batch", async (c) => {
    const book = deps.x402?.receipts;
    if (!book) return c.json({ ok: false, reason: "x402 receipt anchoring is not configured" }, 404);
    const batch = await book.signedBatch();
    return c.json({ ok: true, batch: batch ?? null });
  });

  app.get("/v1/capabilities", (c) => c.json({ capabilities: CAPABILITIES }));

  app.get("/v1/events/recent", (c) => c.json({ events: audit.recent() }));

  app.get("/v1/events", (c) =>
    streamSSE(c, async (stream) => {
      for (const e of audit.recent()) await stream.writeSSE({ data: JSON.stringify(e), event: "audit", id: String(e.id) });
      const queue: string[] = [];
      let wake: (() => void) | undefined;
      const off = audit.subscribe((e) => {
        queue.push(JSON.stringify(e));
        wake?.();
      });
      stream.onAbort(off);
      while (!stream.aborted) {
        if (queue.length === 0) await new Promise<void>((r) => (wake = r));
        while (queue.length) await stream.writeSSE({ data: queue.shift()!, event: "audit" });
      }
    }),
  );

  // The owner registers a grant: a signed, expiring allow-list for one agent and one task.
  app.post("/v1/grants", async (c) => {
    const env = (await c.req.json()) as Envelope<GrantBody>;
    const v = await verify(env, "grant");
    if (!v.ok) {
      audit.record({ kind: "blocked", taskId: env?.taskId, actor: env?.from, message: `grant rejected: ${v.reason}` });
      return c.json({ ok: false, reason: v.reason }, 401);
    }
    if (deps.ownerAddress && env.from !== deps.ownerAddress) {
      audit.record({ kind: "blocked", taskId: env.taskId, actor: env.from, message: "grant rejected: not the owner" });
      return c.json({ ok: false, reason: "only the owner can grant" }, 403);
    }
    const b = env.body;
    const unknown = b.capabilities.filter((id) => !capabilityById(id) && !deps.generated?.handles(id));
    if (unknown.length || !(b.maxCalls > 0) || !(b.expiresAt > now())) {
      return c.json({ ok: false, reason: unknown.length ? `unknown capabilities: ${unknown.join(", ")}` : "bad limits" }, 400);
    }
    // The on-chain root grant, when named: this task's, for this agent, recorded by this owner, live.
    let policyGrant: Hex | undefined;
    if (b.policyGrant !== undefined) {
      const r = await gate.checkRootGrant(b.policyGrant as Hex, env.taskId, env.from, b.agent);
      if (!r.ok) {
        audit.record({ kind: "blocked", taskId: env.taskId, actor: env.from, message: `grant rejected: ${r.reason}` });
        return c.json({ ok: false, reason: r.reason }, 400);
      }
      policyGrant = b.policyGrant as Hex;
    } else if (deps.requirePolicyGrant) {
      return c.json({ ok: false, reason: "this gateway requires an on-chain PolicyManager grant (policyGrant)" }, 403);
    }
    grants.set(env.taskId, { ...b, owner: env.from, calls: 0, policyGrant });
    audit.record({
      kind: "grant",
      taskId: env.taskId,
      actor: env.from,
      message: `owner granted ${b.capabilities.join(", ")} to ${b.agent} (max ${b.maxCalls} calls)${policyGrant ? `, on chain as PolicyManager grant ${policyGrant.slice(0, 10)}…` : ""}`,
      data: { capabilities: b.capabilities, maxCalls: b.maxCalls, expiresAt: b.expiresAt, ...(policyGrant ? { policyGrant } : {}) },
    });
    return c.json({ ok: true });
  });

  // A child agent of the task's lead joins: its key must be the one its on-chain child grant commits to.
  app.post("/v1/delegations", async (c) => {
    const env = (await c.req.json().catch(() => null)) as Envelope<Partial<DelegationBody>> | null;
    const refuse = (status: 400 | 401 | 403, reason: string) => {
      audit.record({ kind: "blocked", taskId: env?.taskId, actor: env?.from, message: `delegation refused: ${reason}` });
      return c.json({ ok: false, reason }, status);
    };
    if (!env || typeof env.from !== "string" || !env.body || typeof env.body !== "object") return refuse(400, "malformed envelope");
    const grant = grants.get(env.taskId);
    if (!grant) return refuse(403, "no grant for this task");
    // Signed by the key the child presents; registerChild then checks the chain commits to that key.
    const presented = typeof env.body.publicKey === "string" ? Uint8Array.from(Buffer.from(env.body.publicKey, "base64")) : undefined;
    const v = await verifyEnvelope(env, {
      chainId: deps.chainId,
      expectedTo: "gateway",
      expectedType: "delegation",
      publicKeyOf: async (a) => (a === env.from ? presented : undefined),
      nonces,
      now: now(),
    });
    if (!v.ok) return refuse(401, v.reason);
    const r = await gate.registerChild(grant, env.taskId, env.from, env.body);
    if (!r.ok) return refuse(403, r.reason);
    const g = r.child.grant;
    const caps = g.capabilities.map((k) => capabilityOfKey.get(k.toLowerCase()) ?? `${k.slice(0, 10)}…`);
    audit.record({
      kind: "delegation",
      taskId: env.taskId,
      actor: env.from,
      message: `${r.child.role} agent admitted: key committed in child grant ${r.child.grantHash.slice(0, 10)}…, ${caps.join(", ")}, budget ${fmt(g.budget)} QOR, max ${g.maxCalls} calls`,
      data: { role: r.child.role, grantHash: r.child.grantHash, parent: g.parent, capabilities: caps, budgetWei: g.budget.toString(), maxCalls: g.maxCalls, expiresAt: g.expiresAt },
    });
    return c.json({ ok: true, role: r.child.role, grantHash: r.child.grantHash, capabilities: caps, budgetWei: g.budget.toString(), maxCalls: g.maxCalls, expiresAt: g.expiresAt });
  });

  // The agent calls a tool. The gateway checks identity and grant, then uses ITS key upstream.
  app.post("/v1/invoke", async (c) => {
    const env = (await c.req.json()) as Envelope<InvokeBody>;
    const deny = (status: 400 | 401 | 403 | 404 | 422 | 502 | 503, reason: string) => {
      audit.record({ kind: "blocked", taskId: env?.taskId, actor: env?.from, message: `invoke blocked: ${reason}`, data: { capability: env?.body?.capability } });
      return c.json({ ok: false, reason }, status);
    };

    const v = await verify(env, "invoke");
    if (!v.ok) return deny(401, v.reason);
    const grant = grants.get(env.taskId);
    if (!grant) return deny(403, "no grant for this task");
    if (grant.agent !== env.from && !gate.child(env.from)) return deny(403, "sender is not the task's agent");
    if (now() > grant.expiresAt) return deny(403, "grant expired");
    const cap = capabilityById(env.body.capability) ?? (await deps.generated?.resolve(env.body.capability));
    if (!cap) return deny(404, `unknown capability "${env.body.capability}"`);
    if (!grant.capabilities.includes(cap.id)) return deny(403, `capability "${cap.id}" is not in the grant`);
    // On chain (PolicyManager.authorizes) when the task has a root grant, then one atomic
    // reservation under every budget on the caller's path (policy.ts, budget.ts).
    const admission = await gate.admit(grant, env.taskId, env.from, cap, now());
    if (!admission.ok) return deny(admission.status, admission.reason);
    const { reservation, actor } = admission;
    const role = actor.kind === "child" ? `${actor.role} agent` : "agent";

    // The reservation above was taken before awaiting the provider, so concurrent invokes can
    // never exceed the task's maxCalls or any budget on the path; a failed call is released.
    const served = await serve(cap, env.body.input ?? {}, { taskId: env.taskId, actor: env.from });
    if (!served.ok) {
      gate.ledger.release(reservation);
      if (served.blocked) return deny(served.status, served.reason);
      return c.json({ ok: false, reason: served.reason }, served.status);
    }

    let receipt: SignedReceipt | undefined;
    try {
      if (deps.escrowAddress && deps.providerAddress) {
        receipt = receiptFor(cap, served.result, {
          taskId: env.taskId as Hex,
          receiptId: `0x${randomBytes(32).toString("hex")}`,
          provider: deps.providerAddress,
          escrow: deps.escrowAddress,
        });
      }
    } catch (e) {
      gate.ledger.release(reservation);
      throw e;
    }
    gate.ledger.commit(reservation);
    grant.calls++;
    audit.record({
      kind: "invoke",
      taskId: env.taskId,
      actor: env.from,
      message: `${cap.id} served to the ${role} (${grant.calls}/${grant.maxCalls} task calls)${actor.grantHash ? ", authorized on chain" : ""}`,
      data: { capability: cap.id, priceUqor: cap.priceUqor, role: actor.role, ...(actor.grantHash ? { grantHash: actor.grantHash } : {}) },
    });
    if (receipt) {
      audit.record({ kind: "receipt", taskId: env.taskId, actor: deps.signer.cosmos, message: `signed ML-DSA-87 receipt for ${cap.id}`, data: { receiptId: receipt.receiptId, amountWei: receipt.amountWei, role: actor.role } });
    }
    return c.json({ ok: true, capability: cap.id, result: served.result, receipt });
  });

  // Pay per call (x402 HTTP shapes, custom "qorechain-exact" scheme; see x402.ts).
  /**
   * What /x402 sells: this gateway's own capabilities marked x402, or a published Agent Factory
   * tool (gen.*), but only when the terms come from CapabilityRegistry. A gen.* tool is pinned to
   * the one version it resolved to, so the terms, the payee (its creator) and the code that runs
   * all belong to that version even if a newer one is published mid-request.
   */
  async function sellable(ref: string): Promise<{ cap: CapabilityManifest; termsKey: CapabilityManifest } | undefined> {
    const own = capabilityById(ref);
    if (own) return own.x402 ? { cap: own, termsKey: own } : undefined;
    if (!deps.x402?.registry || !deps.generated?.handles(ref)) return undefined;
    const g = await deps.generated.resolve(ref);
    if (!g) return undefined;
    const capabilityId = ref.split("@")[0]!;
    const pinned: CapabilityManifest = { ...g, id: `${capabilityId}@${g.version}`, x402: true };
    return { cap: pinned, termsKey: { ...pinned, id: capabilityId } };
  }

  app.post("/x402/:capabilityId", async (c) => {
    const x = deps.x402;
    if (!x) return c.json({ ok: false, reason: "x402 is not enabled on this gateway" }, 404);
    const found = await sellable(c.req.param("capabilityId"));
    if (!found) return c.json({ ok: false, reason: `no capability "${c.req.param("capabilityId")}" is sold per call` }, 404);
    const { cap } = found;
    // The terms: from CapabilityRegistry (pinned, not revoked, this provider) or the local list.
    const t = await termsOf!(found.termsKey);
    if (!t.ok) {
      audit.record({ kind: "blocked", actor: "x402", message: `x402 ${cap.id} not sold: ${t.reason}`, data: { capability: cap.id } });
      return c.json({ ok: false, reason: t.reason }, t.status);
    }
    const requirements = paymentRequirements(cap, t.terms, { ...x, evmChainId: deps.evmChainId }, t.registry);
    // The same terms on the QoreAgent L2, when a bonded sequencer answers (x402-l2.ts).
    let l2Offer: PaymentRequirements | undefined;
    if (x.l2) {
      try {
        l2Offer = l2Requirement(requirements, x.l2, (await x.l2.sequencer()).id);
      } catch {
        l2Offer = undefined; // no sequencer reachable: offer L1 only
      }
    }
    const paymentRequired = (error: string) => c.json({ x402Version: X402_VERSION, accepts: l2Offer ? [requirements, l2Offer] : [requirements], error }, 402);

    const bodyText = await c.req.text();
    let input: Record<string, unknown>;
    try {
      const parsed: unknown = bodyText ? JSON.parse(bodyText) : {};
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      input = parsed as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, reason: "the body must be a JSON object (the capability's input)" }, 400);
    }

    const header = c.req.header("x-payment");
    if (!header) return paymentRequired("X-PAYMENT header is required");

    const overL2 = paymentScheme(header) === QORECHAIN_L2;
    const verdict =
      overL2 && x.l2 && l2Offer
        ? await verifyX402L2Payment(header, l2Offer, bodyText, { chainId: deps.chainId, publicKeyOf: chainKey, nonces, ledger, now: now(), l2: x.l2 })
        : await verifyX402Payment(header, requirements, bodyText, {
            chainId: deps.chainId,
            publicKeyOf: chainKey,
            nonces,
            ledger,
            chain: x.chain,
            now: now(),
            ...(x.isReceiptAnchored ? { isReceiptAnchored: x.isReceiptAnchored } : {}),
          });
    if (!verdict.ok) {
      audit.record({ kind: "blocked", actor: "x402", message: `x402 payment refused for ${cap.id}: ${verdict.reason}`, data: { capability: cap.id } });
      return paymentRequired(verdict.reason);
    }
    const p = verdict.payment;
    audit.record({
      kind: "payment",
      actor: p.signer,
      message: overL2 ? `x402: ${p.amountWei} wei from ${p.payer} paid on the QoreAgent L2 (sequencer receipt verified) for ${cap.id}` : `x402: ${p.amountWei} wei from ${p.payer} verified on chain for ${cap.id}`,
      data: { capability: cap.id, txHash: p.txHash, payer: p.payer, amountWei: p.amountWei.toString(), rail: overL2 ? "l2" : "l1" },
    });

    const served = await serve(cap, input, { taskId: p.txHash, actor: p.signer });
    if (!served.ok) {
      // Not served, not spent: the same payment can be used again with a new envelope.
      ledger.release(p.txHash);
      return c.json({ ok: false, reason: served.reason, payment: "unspent: retry with the same transaction" }, served.status);
    }
    // The usage receipt, signed over TaskEscrow's layout but bound to the x402 domain, so it
    // proves the call without ever being payable a second time.
    let receipt: SignedReceipt;
    try {
      receipt = receiptFor(cap, served.result, {
        taskId: keccak256(p.txHash),
        receiptId: p.txHash,
        provider: requirements.payTo,
        escrow: X402_RECEIPT_DOMAIN,
        amountWei: t.priceWei,
      });
    } catch (e) {
      ledger.release(p.txHash);
      throw e;
    }
    ledger.commit(p.txHash, now());
    audit.record({ kind: "invoke", actor: p.signer, message: `${cap.id} served over x402`, data: { capability: cap.id, priceUqor: requirements.extra.priceUqor, txHash: p.txHash } });
    audit.record({ kind: "receipt", actor: deps.signer.cosmos, message: `signed ML-DSA-87 receipt for ${cap.id} (x402)`, data: { receiptId: receipt.receiptId, amountWei: receipt.amountWei } });
    // Salted commitment, queued for ReceiptRegistry; the payer keeps the salt to check it.
    const anchor = x.receipts?.record(receipt, { capabilityId: cap.id, amountWei: receipt.amountWei });
    if (anchor) {
      audit.record({ kind: "receipt", actor: deps.signer.cosmos, message: `receipt commitment queued for ReceiptRegistry (${anchor.commitment.slice(0, 10)}...)`, data: { receiptId: anchor.receiptId } });
    }

    const response: PaymentResponse = { success: true, transaction: p.txHash, network: deps.chainId, payer: p.payer };
    c.header("X-PAYMENT-RESPONSE", encodeX402Header(response));
    return c.json({ ok: true, capability: cap.id, result: served.result, receipt, ...(anchor ? { anchor } : {}), ...(t.registry ? { registry: t.registry } : {}) });
  });

  deps.generated?.mount(app, { verify, audit, ownerAddress: deps.ownerAddress });

  return { app, audit, credentials };
}
