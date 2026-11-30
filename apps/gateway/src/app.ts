import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import type { Address, Hex } from "viem";
import {
  NonceStore,
  resultHashOf,
  signReceipt,
  uqorToWei,
  verifyEnvelope,
  type Envelope,
  type MessageSigner,
  type UsageReceipt,
} from "@qorax/core";
import { AuditLog } from "./audit.ts";
import { CAPABILITIES, capabilityById } from "./capabilities.ts";
import { ProviderAuthError, ProviderLimitError, callProvider } from "./provider.ts";
import type { CallModel, ModelRequest } from "./model.ts";
import { ModelUnavailableError } from "./model.ts";
import { sanitize, sanitizeModelMessage } from "./sanitize.ts";

/** What the owner allows one agent to do through the gateway for one task. */
export interface GrantBody {
  /** The agent's qor1 address: only its signed messages are accepted for this task. */
  agent: string;
  capabilities: string[];
  maxCalls: number;
  /** Unix seconds. */
  expiresAt: number;
}

export interface InvokeBody {
  capability: string;
  input: Record<string, unknown>;
}

interface Grant extends GrantBody {
  owner: string;
  calls: number;
}

export interface GatewayDeps {
  chainId: string;
  evmChainId: number;
  /** The gateway's own account: identity and receipt signer. */
  signer: MessageSigner;
  /** Registered ML-DSA-87 key of an address (chainKeyLookup in production). */
  publicKeyOf: (address: string) => Promise<Uint8Array | undefined>;
  /** The provider's secret. Read only by the gateway. */
  upstreamApiKey: string;
  /** Only this owner may create grants. */
  ownerAddress?: string;
  /** Receipts are signed only when both are set. */
  escrowAddress?: Address;
  providerAddress?: Address;
  /** Claude, called with the gateway's own key; absent when the gateway has none. */
  callModel?: CallModel;
  /** Redacted from every response, like the upstream key. */
  modelApiKey?: string;
  /** Live web research for research.competitors; sample data when absent. */
  tavilyApiKey?: string;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
  now?: () => number;
  audit?: AuditLog;
}

export function createGateway(deps: GatewayDeps) {
  const audit = deps.audit ?? new AuditLog();
  const nonces = new NonceStore();
  const grants = new Map<string, Grant>();
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const verify = (env: Envelope, type: string) =>
    verifyEnvelope(env, { chainId: deps.chainId, expectedTo: "gateway", expectedType: type, publicKeyOf: deps.publicKeyOf, nonces, now: now() });

  const app = new Hono();
  app.use("/v1/*", cors());

  app.get("/health", (c) => c.json({ ok: true, gateway: deps.signer.cosmos, model: Boolean(deps.callModel) }));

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
    const unknown = b.capabilities.filter((id) => !capabilityById(id));
    if (unknown.length || !(b.maxCalls > 0) || !(b.expiresAt > now())) {
      return c.json({ ok: false, reason: unknown.length ? `unknown capabilities: ${unknown.join(", ")}` : "bad limits" }, 400);
    }
    grants.set(env.taskId, { ...b, owner: env.from, calls: 0 });
    audit.record({
      kind: "grant",
      taskId: env.taskId,
      actor: env.from,
      message: `owner granted ${b.capabilities.join(", ")} to ${b.agent} (max ${b.maxCalls} calls)`,
      data: { capabilities: b.capabilities, maxCalls: b.maxCalls, expiresAt: b.expiresAt },
    });
    return c.json({ ok: true });
  });

  // The agent calls a tool. The gateway checks identity and grant, then uses ITS key upstream.
  app.post("/v1/invoke", async (c) => {
    const env = (await c.req.json()) as Envelope<InvokeBody>;
    const deny = (status: 401 | 403 | 404 | 502 | 503, reason: string) => {
      audit.record({ kind: "blocked", taskId: env?.taskId, actor: env?.from, message: `invoke blocked: ${reason}`, data: { capability: env?.body?.capability } });
      return c.json({ ok: false, reason }, status);
    };

    const v = await verify(env, "invoke");
    if (!v.ok) return deny(401, v.reason);
    const grant = grants.get(env.taskId);
    if (!grant) return deny(403, "no grant for this task");
    if (grant.agent !== env.from) return deny(403, "sender is not the task's agent");
    if (now() > grant.expiresAt) return deny(403, "grant expired");
    const cap = capabilityById(env.body.capability);
    if (!cap) return deny(404, `unknown capability "${env.body.capability}"`);
    if (!grant.capabilities.includes(cap.id)) return deny(403, `capability "${cap.id}" is not in the grant`);
    if (grant.calls >= grant.maxCalls) return deny(403, "call limit reached");

    const isModel = cap.id === "model.claude";
    if (isModel && !deps.callModel) return deny(503, "model provider not configured on the gateway");

    let raw: unknown;
    try {
      raw = isModel
        ? await deps.callModel!(env.body.input as unknown as ModelRequest)
        : await callProvider(
            { capability: cap.id, input: env.body.input ?? {} },
            { upstreamApiKey: deps.upstreamApiKey, tavilyApiKey: deps.tavilyApiKey, fetchImpl: deps.fetchImpl },
          );
    } catch (e) {
      if (e instanceof ModelUnavailableError) return deny(503, e.message);
      const reason =
        e instanceof ProviderAuthError || e instanceof ProviderLimitError || isModel
          ? (e as Error).message
          : `upstream error: ${(e as Error).message}`;
      audit.record({ kind: "error", taskId: env.taskId, actor: env.from, message: reason });
      return c.json({ ok: false, reason }, 502);
    }
    grant.calls++;

    const secrets = [deps.upstreamApiKey, ...(deps.modelApiKey ? [deps.modelApiKey] : []), ...(deps.tavilyApiKey ? [deps.tavilyApiKey] : [])];
    const { value: result, redactions } = isModel
      ? sanitizeModelMessage(raw as { content?: unknown }, secrets)
      : sanitize(raw, secrets);
    if (redactions > 0) {
      audit.record({ kind: "redacted", taskId: env.taskId, actor: env.from, message: `removed ${redactions} credential(s) from the ${cap.id} response`, data: { capability: cap.id, redactions } });
    }
    audit.record({ kind: "invoke", taskId: env.taskId, actor: env.from, message: `${cap.id} served (${grant.calls}/${grant.maxCalls})`, data: { capability: cap.id, priceUqor: cap.priceUqor } });

    let receipt: (Omit<UsageReceipt, "amountWei"> & { amountWei: string; signature: Hex }) | undefined;
    if (deps.escrowAddress && deps.providerAddress) {
      const r: UsageReceipt = {
        taskId: env.taskId as Hex,
        receiptId: `0x${randomBytes(32).toString("hex")}`,
        provider: deps.providerAddress,
        amountWei: uqorToWei(BigInt(cap.priceUqor)),
        resultHash: resultHashOf(result),
      };
      const signature = signReceipt(deps.signer, deps.evmChainId, deps.escrowAddress, r);
      receipt = { ...r, amountWei: r.amountWei.toString(), signature };
      audit.record({ kind: "receipt", taskId: env.taskId, actor: deps.signer.cosmos, message: `signed ML-DSA-87 receipt for ${cap.id}`, data: { receiptId: r.receiptId, amountWei: receipt.amountWei } });
    }
    return c.json({ ok: true, capability: cap.id, result, receipt });
  });

  return { app, audit };
}
