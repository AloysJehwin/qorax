import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHostedApp } from "./app.ts";
import type { HostedContext } from "./context.ts";

// The access-code guard runs before the factory builds anything, so a bare context is enough.
const app = createHostedApp(async () => ({ accessCode: "judges-only" }) as HostedContext, { allowedOrigins: ["https://qorax-navy.vercel.app"] });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });

describe("hosted Agent Factory guards", () => {
  it("every Studio write needs the access code: propose, approve, publish, revoke, roll back", async () => {
    for (const [path, body] of [
      ["/api/factory/propose", { need: "compare subscription prices per seat" }],
      ["/api/factory/approve", { token: "qxf1.x.y" }],
      ["/api/factory/reject", { token: "qxf1.x.y" }],
      ["/api/factory/publish", { token: "qxf1.x.y" }],
      ["/api/factory/revoke", { capabilityId: "gen.pricing-compare", version: "1.0.0", reason: "x" }],
      ["/api/factory/rollback", { capabilityId: "gen.pricing-compare", version: "1.0.0" }],
      ["/api/factory/skill", { task: {} }],
    ] as const) {
      assert.equal((await post(path, body)).status, 401, path);
      assert.equal((await post(path, body, { "x-qorax-access": "wrong" })).status, 401, path);
    }
  });
});
