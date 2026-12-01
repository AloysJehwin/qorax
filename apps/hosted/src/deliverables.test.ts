import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { createHostedApp } from "./app.ts";
import type { HostedContext } from "./context.ts";
import { deliverableRoutes, hostedDeliverConfig } from "./deliverables.ts";

// The guards run before any chain call, so a context with only an access code is enough.
const ctx = async () => ({ accessCode: "judges-only" }) as HostedContext;

describe("hosted deliverable routes", () => {
  it("answer 404 when sealed delivery is switched off", async () => {
    const app = new Hono().basePath("/api");
    deliverableRoutes(app, ctx, { SEALED_DELIVERY: "off" });
    assert.equal((await app.request("/api/deliverables/1")).status, 404);
    const res = await app.request("/api/deliverables/1/open", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    assert.equal(res.status, 404);
  });

  it("refuse a malformed token id", async () => {
    const app = new Hono().basePath("/api");
    deliverableRoutes(app, ctx, { DELIVERABLE_REGISTRY_ADDRESS: "0x2222222222222222222222222222222222222222" });
    assert.equal((await app.request("/api/deliverables/abc")).status, 400);
    const res = await app.request("/api/deliverables/1x/open", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    assert.equal(res.status, 400);
  });

  it("need the owner's phrase to open", async () => {
    const app = new Hono().basePath("/api");
    deliverableRoutes(app, ctx, { DELIVERABLE_REGISTRY_ADDRESS: "0x2222222222222222222222222222222222222222" });
    const res = await app.request("/api/deliverables/1/open", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    assert.equal(res.status, 501);
  });

  it("seal to a key derived from the hosted owner's phrase when none is published", () => {
    const env = { DELIVERABLE_REGISTRY_ADDRESS: "0x2222222222222222222222222222222222222222", QORE_MNEMONIC: `${"abandon ".repeat(23)}art` };
    const cfg = hostedDeliverConfig(env, { cosmos: "qor1example" });
    assert.equal(cfg?.ownerKemKey?.length, 2 + 1600 * 2);
    assert.equal(hostedDeliverConfig({ ...env, OWNER_MLKEM_PUBLIC_KEY: "0xab" }, { cosmos: "qor1example" })?.ownerKemKey, "0xab");
    // On by default with the built-in testnet contracts; off only when switched off.
    const builtIn = hostedDeliverConfig({ QORE_MNEMONIC: env.QORE_MNEMONIC }, { cosmos: "qor1example" });
    assert.equal(builtIn?.registry, "0x79Fa108AF605bA093Dc5aa0Ad59F11a14206feB6");
    assert.equal(builtIn?.data, "0x9A9d641E03Bb98bd3fe78F64820A667B027bA606");
    assert.equal(hostedDeliverConfig({ QORE_MNEMONIC: env.QORE_MNEMONIC, SEALED_DELIVERY: "off" }, { cosmos: "qor1example" }), undefined);
  });

  it("keep opening behind the access code in the hosted app", async () => {
    const app = createHostedApp(ctx, { allowedOrigins: [] });
    const res = await app.request("/api/deliverables/1/open", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    assert.equal(res.status, 401);
  });
});
