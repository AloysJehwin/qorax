import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { stream } from "hono/streaming";
import type { Hex } from "viem";
import {
  agentLimitsOnChain,
  agentLinkProof,
  closeEscrowTask,
  formatUqor,
  linkAgent,
  openWindow,
  pqcKeyState,
  qorToUqor,
  readEscrowTask,
  registerPqcKey,
  revokeAgent,
  txUrl,
  windowStatus,
} from "@qorax/core";
import { CAPABILITIES } from "../../gateway/src/capabilities.ts";
import { validateLimits, validateTask, type LimitsInput, type NewTaskInput } from "../../control/src/app.ts";
import { hostedSecurityRoutes } from "../../sentinel/src/hosted.ts";
import { hostedConnectRoutes } from "./connect.ts";
import type { HostedContext } from "./context.ts";
import { deliverableRoutes } from "./deliverables.ts";
import { hostedFactoryRoutes } from "./factory.ts";
import { hostedGuardianRoutes } from "./guardian.ts";
import { runHostedTask } from "./run-task.ts";
import { isPublicX402Path, x402Routes } from "./x402.ts";
import { marketOptionsFor, marketRoutes } from "../../control/src/market.ts";
import * as core from "@qorax/core";
import { PUBLIC_WALLET_POSTS, chainReads, l2FromCore, ownerExecutor, walletRoutes } from "../../control/src/wallet.ts";

const sameCode = (given: string, expected: string) => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

async function balance(ctx: HostedContext, address: string): Promise<string> {
  const r = await fetch(`${ctx.net.rest}/cosmos/bank/v1beta1/balances/${address}`);
  if (!r.ok) return "0";
  const b = (await r.json()) as { balances?: { denom: string; amount: string }[] };
  return b.balances?.find((x) => x.denom === "uqor")?.amount ?? "0";
}

/**
 * The hosted API: the same routes as the local control API, but stateless. A task runs
 * inside its POST request and streams its progress; refunds, limits and keys are single
 * chain actions. Every write needs the access code (header x-qorax-access).
 */
export function createHostedApp(getContext: () => Promise<HostedContext>, opts: { allowedOrigins: string[] }) {
  const app = new Hono().basePath("/api");
  app.use(
    "*",
    cors({ origin: opts.allowedOrigins, allowMethods: ["GET", "POST"], allowHeaders: ["content-type", "x-qorax-access", "x-payment"], exposeHeaders: ["x-payment-response"] }),
  );

  app.use("*", async (c, next) => {
    if (c.req.method !== "POST") return next();
    // MCP checks its own bearer token (connect.ts); everything else needs the console's access code.
    if (c.req.path === "/api/mcp") return next();
    // Pay per call: the x402 payment, checked by the gateway, is the authorization.
    if (isPublicX402Path(c.req.path)) return next();
    // Wallet routes that sign and spend nothing, and an MCP approval signed by the owner's own wallet
    // (verified against the owner's ML-DSA-87 key on chain): the signature is the authorization.
    if (PUBLIC_WALLET_POSTS.includes(c.req.path) || c.req.path === "/api/proposals/approve-signed") return next();
    // QoreAgent L2: every payment and withdrawal carries its payer's ML-DSA-87 signature.
    if (c.req.path.startsWith("/api/l2/") && c.req.path !== "/api/l2/flush") return next();
    if (!(c.req.header("content-type") ?? "").includes("application/json")) return c.json({ ok: false, reason: "send JSON" }, 415);
    const ctx = await getContext();
    if (ctx.accessCode && !sameCode(c.req.header("x-qorax-access") ?? "", ctx.accessCode)) {
      return c.json({ ok: false, reason: "a valid access code is required" }, 401);
    }
    return next();
  });

  app.onError((e, c) => c.json({ ok: false, reason: e instanceof Error ? e.message : String(e) }, 500));

  // Qore Connect: /api/mcp, /api/proposals/inspect, /api/proposals/approve.
  app.route("/", hostedConnectRoutes(getContext));
  // Qore Sentinel: /api/sentinel, /api/security/revoke-grant (docs/sentinel.md).
  app.route("/", hostedSecurityRoutes(getContext));

  app.get("/status", async (c) => {
    const ctx = await getContext();
    const { net, owner, agent, gatewayAccount } = ctx;
    const [ownerBal, ownerKey, ownerWin, agentBal, agentKeyState, agentWin, gatewayBal, limits] = await Promise.all([
      balance(ctx, owner.cosmos),
      pqcKeyState(net, owner),
      windowStatus(net, owner.cosmos),
      balance(ctx, agent.cosmos),
      pqcKeyState(net, agent),
      windowStatus(net, agent.cosmos),
      balance(ctx, gatewayAccount.cosmos),
      agentLimitsOnChain(net, owner.cosmos, ctx.agentKey).catch(() => null),
    ]);
    const rule = limits?.rules.find((r) => r.id === "qorax-agent");
    return c.json({
      mode: "hosted",
      accessRequired: Boolean(ctx.accessCode),
      network: { name: net.name, chainId: net.chainId, evmChainId: net.evmChainId, explorer: net.explorer },
      escrow: ctx.escrow,
      provider: ctx.provider,
      owner: { evm: owner.evm, cosmos: owner.cosmos, balance: formatUqor(ownerBal), pqcKey: ownerKey, window: { live: ownerWin.live, remainingTxs: ownerWin.remainingTxs.toString() } },
      agent: {
        evm: agent.evm,
        cosmos: agent.cosmos,
        balance: formatUqor(agentBal),
        pqcKey: agentKeyState,
        window: { found: agentWin.found, live: agentWin.live, remainingTxs: agentWin.remainingTxs.toString(), allowedTargets: agentWin.allowedTargets },
        spendingKey: Buffer.from(ctx.agentKey.publicKey).toString("hex"),
      },
      gateway: {
        online: true,
        url: "in this function",
        cosmos: gatewayAccount.cosmos,
        model: ctx.modelEnabled,
        balance: formatUqor(gatewayBal),
        capabilities: CAPABILITIES.map(({ id, title, description, priceUqor }) => ({ id, title, description, priceUqor })),
      },
      limits:
        limits?.link && rule
          ? {
              perTx: formatUqor(rule.perTxLimit),
              daily: formatUqor(rule.dailyLimit),
              permissions: limits.link.permissions,
              expires: new Date(Number(limits.link.expiryUnix) * 1000).toISOString(),
              revoked: limits.link.revoked,
              paymentsMade: limits.paymentsMade.toString(),
            }
          : null,
    });
  });

  // Online the console keeps its own task history; this API keeps none.
  app.get("/tasks", (c) => c.json({ tasks: [] }));

  app.post("/tasks", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<NewTaskInput>;
    const problem = validateTask(body, CAPABILITIES.map((x) => x.id));
    if (problem) return c.json({ ok: false, reason: problem }, 400);
    const ctx = await getContext();
    c.header("content-type", "application/x-ndjson; charset=utf-8");
    c.header("cache-control", "no-store");
    return stream(c, async (s) => {
      const lines: Promise<unknown>[] = [];
      await runHostedTask(ctx, body as NewTaskInput, (e) => void lines.push(s.writeln(JSON.stringify(e))));
      await Promise.all(lines);
    });
  });

  app.post("/tasks/:id/close", async (c) => {
    const ctx = await getContext();
    const id = c.req.param("id") as Hex;
    const state = await readEscrowTask(ctx.net, ctx.escrow, id);
    if (!state) return c.json({ ok: false, reason: "the escrow has no such task" }, 404);
    if (state.closed) return c.json({ ok: false, reason: "already closed" }, 409);
    const w = await openWindow(ctx.net, ctx.owner, { blocks: 300, maxTxs: 1, allowedTargets: [ctx.escrow], maxValueUqor: qorToUqor("0.5") });
    if (w.code !== 0) return c.json({ ok: false, reason: `the chain refused the owner's window: ${w.rawLog}` }, 502);
    const hash = await closeEscrowTask(ctx.net, ctx.owner, ctx.escrow, id);
    return c.json({ ok: true, url: txUrl(ctx.net, hash) });
  });

  app.post("/agent/limits", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<LimitsInput>;
    const problem = validateLimits(body);
    if (problem) return c.json({ ok: false, reason: problem }, 400);
    const ctx = await getContext();
    const l = body as LimitsInput;
    const res = await linkAgent(ctx.net, ctx.owner, agentLinkProof(ctx.net, ctx.owner.cosmos, ctx.agentKey), {
      perTxUqor: qorToUqor(l.perTxQor),
      dailyUqor: qorToUqor(l.dailyQor),
      expiresInHours: l.hours,
    });
    if (res.code !== 0) return c.json({ ok: false, reason: `the chain refused the link: ${res.rawLog}` }, 502);
    return c.json({ ok: true, url: txUrl(ctx.net, res.transactionHash) });
  });

  app.post("/agent/revoke", async (c) => {
    const ctx = await getContext();
    const res = await revokeAgent(ctx.net, ctx.owner, ctx.agentKey);
    if (res.code !== 0) return c.json({ ok: false, reason: `the chain refused the revocation: ${res.rawLog}` }, 502);
    return c.json({ ok: true, url: txUrl(ctx.net, res.transactionHash) });
  });

  app.post("/setup/register", async (c) => {
    const { who } = (await c.req.json().catch(() => ({}))) as { who?: string };
    const ctx = await getContext();
    const acc = who === "owner" ? ctx.owner : who === "agent" ? ctx.agent : who === "gateway" ? ctx.gatewayAccount : undefined;
    if (!acc) return c.json({ ok: false, reason: "who must be owner, agent or gateway" }, 400);
    const res = await registerPqcKey(ctx.net, acc);
    return c.json({ ok: true, message: res ? `${who} key registered` : `${who} key already registered`, ...(res ? { url: txUrl(ctx.net, res.transactionHash) } : {}) });
  });

  deliverableRoutes(app, getContext);
  x402Routes(app, getContext);
  // QoreAgent L2 sequencer (L2_SEQUENCER=on): /api/l2/*, a batch posted before each payment's answer when L2_POST_ON_REQUEST=1 (docs/l2.md).
  app.all("/l2/*", async (c) => {
    const l2 = (await getContext()).l2;
    if (!l2) return c.json({ error: "the QoreAgent L2 sequencer is not enabled here (L2_SEQUENCER=on)" }, 404);
    return (await l2.handler(c.req.raw)) ?? c.notFound();
  });
  // Explore: GET /api/market, the registries read from the chain (public, read-only).
  app.route(
    "/",
    marketRoutes(async () => {
      const ctx = await getContext();
      return {
        net: ctx.net,
        ...(ctx.x402?.registry ? { reader: ctx.x402.registry } : {}),
        options: () => marketOptionsFor(CAPABILITIES, ctx.gatewayAccount.cosmos),
      };
    }),
  );
  // The user's wallet (docs/wallet.md): reads, prepared transactions, the ledger; demo routes are server-signed.
  const coreExports = core as unknown as Record<string, unknown>;
  app.route(
    "/",
    walletRoutes(async () => {
      const ctx = await getContext();
      return {
        net: ctx.net,
        mode: "hosted" as const,
        escrow: ctx.escrow,
        provider: ctx.provider,
        owner: { evm: ctx.owner.evm, cosmos: ctx.owner.cosmos },
        agent: async () => ({ evm: ctx.agent.evm, cosmos: ctx.agent.cosmos }),
        capabilities: async () => CAPABILITIES.map(({ id, priceUqor }) => ({ id, priceUqor })),
        contracts: core.resolveWalletContracts(ctx.net, { escrow: ctx.escrow, coreExports }),
        chain: chainReads(ctx.net),
        l2: l2FromCore(ctx.net, coreExports),
        execute: ownerExecutor(ctx.net, ctx.owner),
        ownerAccount: ctx.owner,
        publicKeyOf: core.chainKeyLookup(ctx.net),
      };
    }),
  );
  // Agent Factory (Studio): stateless, proposals travel as sealed tokens.
  app.route("/factory", hostedFactoryRoutes(getContext));
  // Liquidity Guardian (docs/guardian.md): reads, and a session streamed inside one request (access code).
  app.route("/guardian", hostedGuardianRoutes(getContext));
  return app;
}
