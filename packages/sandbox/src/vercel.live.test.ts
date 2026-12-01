/**
 * Live check of the Vercel Sandbox backend. Opt-in only, because it creates real microVMs
 * on the linked Vercel team (counted against the plan's Sandbox usage):
 *
 *   QORAX_SANDBOX_LIVE_VERCEL=1 VERCEL_TOKEN=... VERCEL_TEAM_ID=... VERCEL_PROJECT_ID=... \
 *     pnpm --filter @qorax/sandbox test
 *
 * (or VERCEL_OIDC_TOKEN instead of the three). It runs the egress, metadata, host-env and
 * read-only probes and one data.analyze call in fresh microVMs.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PROBES } from "./adversarial-probes.ts";
import { createDataAnalyzeCapability } from "./data-analyze.ts";
import { createSandboxRuntime } from "./runtime.ts";

const wanted = process.env.QORAX_SANDBOX_LIVE_VERCEL === "1";
const hasAuth = Boolean((process.env.VERCEL_TOKEN && process.env.VERCEL_TEAM_ID && process.env.VERCEL_PROJECT_ID) || process.env.VERCEL_OIDC_TOKEN);
const skip = !wanted ? "set QORAX_SANDBOX_LIVE_VERCEL=1 to run against real Vercel Sandbox" : !hasAuth ? "no Vercel Sandbox credentials in the environment" : false;

describe("live: Vercel Sandbox backend", { skip }, () => {
  test("probes hold and data.analyze works in a microVM", { timeout: 600_000 }, async () => {
    const rt = await createSandboxRuntime({ env: { ...process.env, QORAX_SANDBOX_BACKEND: "vercel" } });
    assert.equal(rt.backend.name, "vercel");
    for (const id of ["egress", "metadata", "host-env", "readonly"]) {
      const probe = PROBES.find((p) => p.id === id)!;
      const outcome = await probe.run(rt);
      assert.ok(outcome.pass, `${id}: ${outcome.problem} ${JSON.stringify(outcome.observed)}`);
    }
    const r = await createDataAnalyzeCapability(rt).invoke({
      file: { name: "s.csv", text: "region,revenue\nEU,10\nUS,20\nEU,5\n" },
      spec: { groupBy: ["region"], metrics: [{ column: "revenue", op: "sum" }] },
    });
    assert.deepEqual(r.tables[0]!.rows[0], ["US", 20]);
    assert.equal(r.sandbox.backend, "vercel");
  });
});
