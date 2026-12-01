/**
 * Pay-per-call in the hosted function. The gateway runs in-process here, so these routes
 * forward to its /x402 and /v1/x402 routes:
 *
 *   POST /api/x402/<capability>     public: the x402 payment is the authorization (also at /x402/<capability>)
 *   GET  /api/x402/receipts         receipts waiting to be anchored (ids and commitments only)
 *   POST /api/x402/anchor           access code: the owner relays the gateway-signed batch to
 *                                   ReceiptRegistry and pays the gas (the gateway's account has little QOR)
 *
 * The gateway's identity in AgentRegistry has this deployment as its endpoint, and each
 * manifest's x402 resource is /x402/<capability>, so an agent that discovers a capability on
 * chain finds it here.
 */
import type { Hono } from "hono";
import { openWindow, qorToUqor, relayReceiptBatch, txUrl } from "@qorax/core";
import type { HostedContext } from "./context.ts";

/** POST paths that need no access code (the payment, or nothing, authorizes them). */
export const isPublicX402Path = (path: string): boolean => /^\/api\/x402\/[^/]+$/.test(path) && path !== "/api/x402/anchor";

/** (`app` has the /api base path.) */
export function x402Routes(app: Hono<any, any, any>, getContext: () => Promise<HostedContext>): void {
  app.get("/x402/receipts", async (c) => {
    const ctx = await getContext();
    const res = await ctx.gatewayFetch(`${ctx.gatewayUrl}/v1/x402/receipts`);
    return c.json(await res.json(), res.status as 200);
  });

  app.post("/x402/anchor", async (c) => {
    const ctx = await getContext();
    const book = ctx.x402?.receipts;
    const reg = ctx.x402?.registry;
    if (!book || !reg) return c.json({ ok: false, reason: "x402 receipt anchoring is not configured (X402_TERMS=local?)" }, 404);
    const batch = await book.signedBatch();
    if (!batch) return c.json({ ok: true, anchored: 0, reason: "no receipt is waiting" });
    const w = await openWindow(ctx.net, ctx.owner, { blocks: 300, maxTxs: 1, perTxGas: 1_500_000n, allowedTargets: [reg.addresses.receiptRegistry], maxValueUqor: qorToUqor("0.5") });
    if (w.code !== 0) return c.json({ ok: false, reason: `the chain refused the owner's window: ${w.rawLog}` }, 502);
    const tx = await relayReceiptBatch(reg, ctx.owner, batch);
    book.markAnchored(batch.receiptIds);
    const checks = await Promise.all(batch.receiptIds.map((id, i) => reg.verifyReceiptCommitment(id, batch.commitments[i]!)));
    return c.json({
      ok: true,
      anchored: batch.receiptIds.length,
      root: batch.root,
      signer: batch.signer,
      windowUrl: txUrl(ctx.net, w.transactionHash),
      url: tx.url,
      gasUsed: tx.gasUsed.toString(),
      verified: checks.every(Boolean),
    });
  });

  app.post("/x402/:capabilityId", async (c) => {
    const ctx = await getContext();
    const headers = new Headers({ "content-type": c.req.header("content-type") ?? "application/json" });
    const payment = c.req.header("x-payment");
    if (payment) headers.set("x-payment", payment);
    const res = await ctx.gatewayFetch(`${ctx.gatewayUrl}/x402/${encodeURIComponent(c.req.param("capabilityId"))}`, {
      method: "POST",
      headers,
      body: await c.req.text(),
    });
    const out = new Headers({ "content-type": res.headers.get("content-type") ?? "application/json" });
    const pr = res.headers.get("x-payment-response");
    if (pr) out.set("x-payment-response", pr);
    return new Response(res.body, { status: res.status, headers: out });
  });
}

