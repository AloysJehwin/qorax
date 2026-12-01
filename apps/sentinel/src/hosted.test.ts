import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHostedApp } from "../../hosted/src/app.ts";
import type { HostedContext } from "../../hosted/src/context.ts";

// The access-code guard runs before any chain call, so a context with only the code is enough.
const app = createHostedApp(async () => ({ accessCode: "judges-only" }) as HostedContext, { allowedOrigins: [] });

describe("hosted Security Center routes", () => {
  it("keeps revoking a grant behind the access code", async () => {
    const body = JSON.stringify({ grantHash: `0x${"11".repeat(32)}` });
    const res = await app.request("/api/security/revoke-grant", { method: "POST", body, headers: { "content-type": "application/json" } });
    assert.equal(res.status, 401);
    const bad = await app.request("/api/security/revoke-grant", {
      method: "POST",
      body: JSON.stringify({ grantHash: "x" }),
      headers: { "content-type": "application/json", "x-qorax-access": "judges-only" },
    });
    assert.equal(bad.status, 400, "with the code, the input is validated before any chain call");
  });
});
