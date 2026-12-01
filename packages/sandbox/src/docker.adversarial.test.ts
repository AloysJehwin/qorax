/**
 * Adversarial tests, run for real against the local Docker backend. They skip (not fail)
 * when Docker or the qorax-sandbox-python image is unavailable; build it with
 * `pnpm sandbox:build-image`.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PROBES } from "./adversarial-probes.ts";
import { DockerBackend, dockerAvailable } from "./docker.ts";
import { SandboxRuntime } from "./runtime.ts";

const docker = await dockerAvailable();
const skip = docker.ok ? false : `Docker unavailable: ${docker.reason}`;

describe("adversarial: local Docker backend", { skip }, () => {
  const rt = new SandboxRuntime(new DockerBackend(), { maxConcurrentRuns: 2 });

  for (const probe of PROBES) {
    test(`${probe.title}`, { timeout: 120_000 }, async () => {
      const outcome = await probe.run(rt);
      assert.ok(outcome.pass, `${probe.id}: ${outcome.problem}\nobserved: ${JSON.stringify(outcome.observed, null, 2)}`);
    });
  }

  test("the run reports the isolation it used", async () => {
    const r = await rt.run({ language: "python", code: "print(1+1)", network: "none", timeoutMs: 10_000, memoryMb: 128 });
    assert.equal(r.stdout.trim(), "2");
    assert.equal(r.backend, "docker");
    assert.match(r.isolation, /network none/);
    assert.match(r.isolation, /uid 65534/);
  });
});
