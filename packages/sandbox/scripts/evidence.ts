/**
 * Runs every adversarial probe against the local Docker backend and prints what was
 * observed, as Markdown, for docs/sandbox.md.
 *
 *   pnpm --filter @qorax/sandbox evidence
 */
import { PROBES } from "../src/adversarial-probes.ts";
import { DockerBackend, dockerAvailable, dockerRunArgs } from "../src/docker.ts";
import { DEFAULT_LIMITS, SandboxRuntime } from "../src/index.ts";

const check = await dockerAvailable();
if (!check.ok) {
  console.error(check.reason);
  process.exit(1);
}
const rt = new SandboxRuntime(new DockerBackend(), { maxConcurrentRuns: 2 });

const args = dockerRunArgs({
  name: "qorax-sbx-<uuid>",
  image: "qorax-sandbox-python",
  inDir: "<run>/in",
  codeDir: "<run>/code",
  outDir: "<run>/out",
  run: { memoryMb: 256, cpus: 1, limits: DEFAULT_LIMITS },
});
console.log("Command used for every run (256 MiB example):\n\n```\ndocker " + args.join(" ") + "\n```\n");

let failed = 0;
for (const p of PROBES) {
  const started = Date.now();
  const o = await p.run(rt);
  if (!o.pass) failed++;
  console.log(`### ${p.title}\n`);
  console.log(`Threat: ${p.threat}. Result: **${o.pass ? "blocked as expected" : `FAILED: ${o.problem}`}** (${Date.now() - started} ms)\n`);
  console.log("```json\n" + JSON.stringify(o.observed, null, 2) + "\n```\n");
}
console.log(`${PROBES.length - failed}/${PROBES.length} probes held.`);
process.exit(failed ? 1 : 0);
