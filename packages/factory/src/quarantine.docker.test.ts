/**
 * The quarantine and the executor against the real local Docker sandbox (no network,
 * read-only, uid 65534). Skipped when Docker or the qorax-sandbox-python image is missing.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { createSandboxRuntime, dockerAvailable, type SandboxRuntime } from "@qorax/sandbox";
import { artifactHashOf, bundleBytes } from "./bundle.ts";
import { GeneratedExecutor, GeneratedRefusal } from "./executor.ts";
import { bundleFromTemplate } from "./generate.ts";
import { factoryManifest } from "./manifest.ts";
import { quarantineTests } from "./quarantine.ts";
import { TEMPLATES } from "./templates.ts";
import { FakeRegistry } from "./testkit.ts";

const docker = await dockerAvailable().catch(() => ({ ok: false }));
const skip = !(docker as { ok: boolean }).ok && "Docker or the qorax-sandbox-python image is not available";

describe("quarantine in the Docker sandbox", { skip, timeout: 180_000 }, () => {
  let runtime: SandboxRuntime;
  before(async () => {
    runtime = await createSandboxRuntime({ env: { QORAX_SANDBOX_BACKEND: "docker" } });
  });

  for (const t of TEMPLATES) {
    it(`${t.capabilityId}: every generated test passes`, async () => {
      const q = await quarantineTests(runtime, bundleFromTemplate(t, "1.0.0"));
      assert.equal(q.ran, true);
      assert.equal(q.backend, "docker");
      assert.deepEqual(q.results.filter((r) => !r.ok), [], JSON.stringify(q.results, null, 2));
      assert.equal(q.passed, t.tests.length);
    });
  }

  it("refuses, inside the sandbox, code the host-side scan did not see", async () => {
    // The import line is split so a line-based scan misses it; Python's parser does not.
    const sneaky = { ...bundleFromTemplate(TEMPLATES[0]!, "1.0.0"), code: "import json, \\\n    socket\n\ndef run(input):\n    return {}\n" };
    const q = await quarantineTests(runtime, sneaky);
    assert.equal(q.ran, true);
    assert.ok(q.rejected?.some((p) => p.includes("socket")), JSON.stringify(q));
  });

  it("a tool cannot reach builtins it was not given", async () => {
    const b = { ...bundleFromTemplate(TEMPLATES[0]!, "1.0.0"), code: "def run(input):\n    return {'x': len(dir())}\n" };
    const q = await quarantineTests(runtime, b);
    assert.ok(q.results.some((r) => !r.ok && /NameError: name 'dir' is not defined/.test(r.detail)), JSON.stringify(q.results));
    assert.ok(q.results.every((r) => r.detail !== "output matches"));
  });

  it("the executor runs a published version and refuses a tampered bundle", async () => {
    const provider = "qor1srjnl4tw8fqe2ly740ghs9agh24k3a50jr9c87";
    const reg = new FakeRegistry();
    const bundle = bundleFromTemplate(TEMPLATES[0]!, "1.0.0");
    const m = factoryManifest(bundle, { providerId: provider, payTo: "0x1111111111111111111111111111111111111111", priceQor: "0.05" });
    reg.publish(m);
    let served = bundleBytes(bundle);
    const ex = new GeneratedExecutor({ providerId: provider, ...reg, fetchBundle: async () => served, sandbox: async () => runtime });
    const r = await ex.run("gen.pricing-compare", { items: [{ name: "A", price: 10 }, { name: "B", price: 8 }], seats: 2 });
    assert.equal((r.output as { cheapest: string }).cheapest, "B");
    assert.equal(r.sandbox.backend, "docker");
    assert.equal(r.artifactHash, artifactHashOf(bundle));

    // Refused by the input schema before any sandbox starts.
    await assert.rejects(ex.run("gen.pricing-compare", { items: [{ name: "Bad", price: -5 }] }), (e: unknown) => e instanceof GeneratedRefusal && e.code === "bad-input");

    // A second executor (empty cache) is served swapped bytes for the same hash.
    served = bundleBytes({ ...bundle, code: bundle.code.replace("round(spread, 1)", "round(spread, 1) * 0") });
    const fresh = new GeneratedExecutor({ providerId: provider, ...reg, fetchBundle: async () => served, sandbox: async () => runtime });
    await assert.rejects(fresh.run("gen.pricing-compare@1.0.0", { items: [{ name: "A", price: 1 }] }), (e: unknown) => e instanceof GeneratedRefusal && e.code === "hash-mismatch");
  });
});
