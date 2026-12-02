import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sandboxedDataAnalyze } from "../../gateway/src/team-deps.ts";
import { factorySandbox } from "./factory.ts";
import { currentOidcToken, requestContext } from "./oidc.ts";

describe("hosted: data.analyze on Vercel Sandbox", () => {
  it("makes each request's OIDC token visible to work that request started, and only to it", async () => {
    const seen = await Promise.all(
      ["token-a", "token-b"].map((t) =>
        requestContext.run({ oidc: t }, async () => {
          await new Promise((r) => setTimeout(r, 5));
          return currentOidcToken();
        }),
      ),
    );
    assert.deepEqual(seen, ["token-a", "token-b"]);
    assert.equal(currentOidcToken(), undefined);
  });

  it("picks Vercel Sandbox inside a Vercel Function, never an unsandboxed fallback", async () => {
    const onVercel = await sandboxedDataAnalyze({ VERCEL: "1" }, currentOidcToken);
    assert.ok(onVercel.capability);
    assert.match(onVercel.note, /isolated runtime \(vercel\)/);
    const nowhere = await sandboxedDataAnalyze({ QORAX_SANDBOX_BACKEND: "vercel" });
    assert.equal(nowhere.capability, undefined);
    assert.match(nowhere.note, /data\.analyze off/);
  });
});

describe("hosted: the Agent Factory's quarantine sandbox", () => {
  it("is offered on Vercel only when the request can authenticate to Vercel Sandbox, and locally falls through to the runtime", async () => {
    const sandbox = factorySandbox(async () => "runtime", {});
    assert.equal(await requestContext.run({}, () => sandbox()), undefined, "a Vercel request without an OIDC token");
    assert.equal(await requestContext.run({ oidc: "token" }, () => sandbox()), "runtime");
    assert.equal(await sandbox(), "runtime", "outside a Vercel request (local: Docker decides)");
    assert.equal(await requestContext.run({}, () => factorySandbox(async () => "runtime", { VERCEL_TOKEN: "t" })()), "runtime");
  });
});
