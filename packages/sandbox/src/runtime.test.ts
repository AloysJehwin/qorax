import assert from "node:assert/strict";
import { test } from "node:test";
import { dockerCliEnv, dockerRunArgs } from "./docker.ts";
import { CappedText, resolveRun } from "./limits.ts";
import { createSandboxRuntime, SandboxRuntime } from "./runtime.ts";
import {
  DEFAULT_LIMITS,
  SandboxInputError,
  SandboxOutputLimitError,
  SandboxUnavailableError,
  type BackendRunResult,
  type ResolvedRun,
  type SandboxBackend,
} from "./types.ts";
import { VercelSandboxBackend } from "./vercel.ts";

const ok = { language: "python" as const, code: "print(1)", network: "none" as const };

test("requests: only python, only network none, flat file names, bounded limits", () => {
  const r = resolveRun(ok, DEFAULT_LIMITS);
  assert.equal(r.timeoutMs, DEFAULT_LIMITS.defaultTimeoutMs);
  assert.equal(r.memoryMb, DEFAULT_LIMITS.defaultMemoryMb);
  assert.equal(r.cpus, 1);

  const refused = (req: object, re: RegExp) => assert.throws(() => resolveRun({ ...ok, ...req } as never, DEFAULT_LIMITS), (e: unknown) => e instanceof SandboxInputError && re.test((e as Error).message));
  refused({ language: "bash" }, /only python/);
  refused({ network: "egress" }, /no network/);
  refused({ network: undefined }, /no network/);
  refused({ code: "" }, /non-empty/);
  refused({ files: { "../etc/passwd": new Uint8Array(1) } }, /not allowed/);
  refused({ files: { "a/b.csv": new Uint8Array(1) } }, /not allowed/);
  refused({ files: { ".env": new Uint8Array(1) } }, /not allowed/);
  refused({ files: { "x.csv": "text" } }, /Uint8Array/);
  refused({ files: { "x.bin": new Uint8Array(DEFAULT_LIMITS.maxInputFileBytes + 1) } }, /larger than/);
  refused({ timeoutMs: DEFAULT_LIMITS.maxTimeoutMs + 1 }, /timeoutMs/);
  refused({ memoryMb: 16 }, /memoryMb/);
  refused({ memoryMb: 99_999 }, /memoryMb/);
  refused({ cpus: 64 }, /cpus/);
  refused({ code: "x".repeat(DEFAULT_LIMITS.maxCodeBytes + 1) }, /larger than/);
});

test("logs are cut, not refused", () => {
  const t = new CappedText(5);
  t.push("abc");
  t.push(Buffer.from("defgh"));
  assert.equal(t.text(), "abcde");
  assert.equal(t.truncated, true);
});

class FakeBackend implements SandboxBackend {
  readonly name = "docker" as const;
  runs = 0;
  peak = 0;
  private active = 0;
  constructor(private readonly result: Partial<BackendRunResult> = {}) {}
  describe(run: ResolvedRun) {
    return `fake, ${run.memoryMb} MiB`;
  }
  async run(): Promise<BackendRunResult> {
    this.runs++;
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    await new Promise((r) => setTimeout(r, 20));
    this.active--;
    return { stdout: "", stderr: "", exitCode: 0, outputs: {}, durationMs: 1, timedOut: false, stdoutTruncated: false, stderrTruncated: false, ...this.result };
  }
}

test("the runtime re-checks every backend's outputs against the caps", async () => {
  const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}.txt`, new Uint8Array(1)]));
  await assert.rejects(new SandboxRuntime(new FakeBackend({ outputs: many })).run(ok), SandboxOutputLimitError);
  const big = { "big.bin": new Uint8Array(DEFAULT_LIMITS.maxOutputFileBytes + 1) };
  await assert.rejects(new SandboxRuntime(new FakeBackend({ outputs: big })).run(ok), SandboxOutputLimitError);
  const sneaky = { "../escape": new Uint8Array(1) };
  await assert.rejects(new SandboxRuntime(new FakeBackend({ outputs: sneaky })).run(ok), SandboxOutputLimitError);

  const fine = await new SandboxRuntime(new FakeBackend({ outputs: { "r.json": new Uint8Array(3) } })).run(ok);
  assert.equal(fine.backend, "docker");
  assert.equal(fine.isolation, "fake, 512 MiB");
});

test("the runtime limits concurrent runs", async () => {
  const b = new FakeBackend();
  const rt = new SandboxRuntime(b, { maxConcurrentRuns: 2 });
  await Promise.all(Array.from({ length: 6 }, () => rt.run(ok)));
  assert.equal(b.runs, 6);
  assert.equal(b.peak, 2);
});

const noDocker = async () => ({ ok: false as const, reason: "Docker daemon not reachable (test)" });
const yesDocker = async () => ({ ok: true as const });

test("no backend: refuses with a clear error, never runs unsandboxed", async () => {
  await assert.rejects(createSandboxRuntime({ env: {}, dockerCheck: noDocker }), (e: unknown) => {
    assert.ok(e instanceof SandboxUnavailableError);
    assert.match((e as Error).message, /never runs it unsandboxed/);
    assert.match((e as Error).message, /pnpm sandbox:build-image/);
    return true;
  });
  await assert.rejects(createSandboxRuntime({ env: { QORAX_SANDBOX_BACKEND: "docker" }, dockerCheck: noDocker }), SandboxUnavailableError);
  await assert.rejects(createSandboxRuntime({ env: { QORAX_SANDBOX_BACKEND: "vercel" }, dockerCheck: yesDocker }), SandboxUnavailableError);
  await assert.rejects(createSandboxRuntime({ env: { QORAX_SANDBOX_BACKEND: "unsafe-local" }, dockerCheck: yesDocker }), SandboxUnavailableError);
});

test("backend choice: Vercel when its auth is present, else Docker", async () => {
  const trio = { VERCEL_TOKEN: "t", VERCEL_TEAM_ID: "team_x", VERCEL_PROJECT_ID: "prj_x" };
  assert.ok((await createSandboxRuntime({ env: trio, dockerCheck: noDocker })).backend instanceof VercelSandboxBackend);
  assert.ok((await createSandboxRuntime({ env: { VERCEL: "1" }, dockerCheck: noDocker })).backend instanceof VercelSandboxBackend);
  assert.ok((await createSandboxRuntime({ env: {}, vercelOidcToken: "a.b.c", dockerCheck: noDocker })).backend instanceof VercelSandboxBackend);
  assert.equal((await createSandboxRuntime({ env: {}, dockerCheck: yesDocker })).backend.name, "docker");
  // Forcing docker ignores Vercel auth.
  assert.equal((await createSandboxRuntime({ env: { ...trio, QORAX_SANDBOX_BACKEND: "docker" }, dockerCheck: yesDocker })).backend.name, "docker");
  // Half-configured access-token auth is an error, not a silent fallback.
  await assert.rejects(createSandboxRuntime({ env: { VERCEL_TOKEN: "t" }, dockerCheck: yesDocker }), SandboxInputError);
});

test("docker run flags: no network, read-only, caps dropped, unprivileged, bounded", () => {
  const args = dockerRunArgs({ name: "n", image: "img", inDir: "/h/in", codeDir: "/h/code", outDir: "/h/out", run: { memoryMb: 256, cpus: 1, limits: DEFAULT_LIMITS } });
  const s = args.join(" ");
  for (const f of [
    "--rm",
    "--network none",
    "--read-only",
    "--tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m",
    "--memory 256m",
    "--memory-swap 256m",
    "--cpus 1",
    "--pids-limit 128",
    "--cap-drop ALL",
    "--security-opt no-new-privileges",
    "--user 65534:65534",
    "-v /h/in:/in:ro",
    "-v /h/code:/code:ro",
    "-v /h/out:/out:rw",
    `--ulimit fsize=${DEFAULT_LIMITS.maxOutputFileBytes + 1}`,
  ]) {
    assert.ok(s.includes(f), `missing ${f}`);
  }
  assert.ok(!s.includes("--privileged") && !s.includes("docker.sock") && !s.includes("--env-file"));
  // Every -e is a fixed value, never a pass-through of a host variable.
  const envs = args.flatMap((a, i) => (a === "-e" ? [args[i + 1]!] : []));
  assert.ok(envs.every((e) => /^[A-Z_]+=.+/.test(e)), envs.join(" "));
});

test("the docker CLI is started with a minimal environment", () => {
  const env = dockerCliEnv({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "sk-ant-x", QORE_MNEMONIC: "words", DOCKER_HOST: "unix:///s" });
  assert.deepEqual(Object.keys(env).sort(), ["DOCKER_HOST", "HOME", "PATH"]);
});
