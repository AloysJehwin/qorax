import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import { toHex, type Address } from "viem";
import {
  deliverableConnectImpl,
  deliverableVerificationJson,
  deriveOwnerKemKeypair,
  fetchSealedDeliverable,
  localSealedStore,
  openAnchoredDeliverable,
  verifyDeliverable,
  type UnifiedAccount,
} from "@qorax/core";
import { deliverConfigFromEnv, type DeliverConfig } from "../../agent/src/anchor.ts";
import type { HostedContext } from "./context.ts";

/**
 * Sealed delivery for the hosted function: on by default (built-in testnet contracts, or the env). Blobs
 * go to the instance's /tmp. Online the owner's phrase is in this function, so when the owner
 * has published no key and OWNER_MLKEM_PUBLIC_KEY is unset, the key is derived from it.
 */
export function hostedDeliverConfig(env: NodeJS.ProcessEnv = process.env, owner?: Pick<UnifiedAccount, "cosmos">): DeliverConfig | undefined {
  const cfg = deliverConfigFromEnv(env, { storeDir: join(tmpdir(), "qorax-sealed") });
  const phrase = env.QORE_MNEMONIC?.trim();
  if (cfg && !cfg.ownerKemKey && owner && phrase) cfg.ownerKemKey = toHex(deriveOwnerKemKeypair(owner, phrase).publicKey);
  return cfg;
}

/** Qore Connect's deliverable checks (apps/mcp deliverableVerifier) for the hosted function. */
export function hostedDeliverableImpl(ctx: Pick<HostedContext, "escrow">, env: NodeJS.ProcessEnv = process.env) {
  const cfg = hostedDeliverConfig(env);
  return deliverableConnectImpl({
    ...(cfg?.data ? { data: cfg.data } : {}),
    ...(cfg ? { store: localSealedStore(cfg.storeDir) } : {}),
    escrow: ctx.escrow as Address,
  });
}

const TOKEN = /^\d{1,30}$/;

/**
 * GET  /api/deliverables/:tokenId        verify a token from the chain (public, no key)
 * POST /api/deliverables/:tokenId/open   verify, fetch and decrypt with the owner's seal key
 *
 * Online the owner's phrase lives in this function, so "open" decrypts here and returns the
 * file to the console (behind the access code). Locally, `pnpm deliverable open` does the
 * same on the owner's machine and the key never leaves it. (`app` may have any base path.)
 */
export function deliverableRoutes(app: Hono<any, any, any>, getContext: () => Promise<HostedContext>, env: NodeJS.ProcessEnv = process.env): void {
  app.get("/deliverables/:tokenId", async (c) => {
    const cfg = hostedDeliverConfig(env);
    if (!cfg) return c.json({ ok: false, reason: "sealed delivery is off on this deployment (SEALED_DELIVERY=off)" }, 404);
    const id = c.req.param("tokenId");
    if (!TOKEN.test(id)) return c.json({ ok: false, reason: "bad token id" }, 400);
    const ctx = await getContext();
    const v = await verifyDeliverable(
      ctx.net,
      cfg.registry,
      BigInt(id),
      (r) => fetchSealedDeliverable(ctx.net, { data: cfg.data, store: localSealedStore(cfg.storeDir) }, r.sealedHash),
      { escrow: ctx.escrow as Address },
    );
    return c.json(deliverableVerificationJson(v));
  });

  app.post("/deliverables/:tokenId/open", async (c) => {
    const cfg = hostedDeliverConfig(env);
    if (!cfg) return c.json({ ok: false, reason: "sealed delivery is off on this deployment (SEALED_DELIVERY=off)" }, 404);
    const id = c.req.param("tokenId");
    if (!TOKEN.test(id)) return c.json({ ok: false, reason: "bad token id" }, 400);
    const phrase = env.QORE_MNEMONIC?.trim();
    if (!phrase) return c.json({ ok: false, reason: "this backend has no owner phrase to derive the seal key from" }, 501);
    const ctx = await getContext();
    const r = await openAnchoredDeliverable(
      ctx.net,
      cfg.registry,
      BigInt(id),
      deriveOwnerKemKeypair(ctx.owner, phrase),
      { data: cfg.data, store: localSealedStore(cfg.storeDir) },
      { escrow: ctx.escrow as Address },
    );
    if (!r.file) return c.json({ ok: false, reason: r.error ?? "could not open", verification: deliverableVerificationJson(r.verification) }, 422);
    return c.json({
      ok: true,
      name: r.file.name ?? `deliverable-${id}`,
      mime: r.file.mime ?? "application/octet-stream",
      base64: Buffer.from(r.file.plaintext).toString("base64"),
      contentHash: r.file.contentHash,
      sealedHash: r.file.sealedHash,
      verification: deliverableVerificationJson(r.verification),
    });
  });
}
