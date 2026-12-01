/**
 * The Vercel backend's in-VM steps (user, layout, input lock, prlimit + runuser + env -i,
 * cleanup, output listing) run for real against a Linux userland: a local container with
 * no network stands in for the microVM, and a small adapter plays the SDK (root for
 * `sudo`, a non-root default user otherwise, like Vercel's). This checks the shell the
 * backend sends; it does not test Firecracker or Vercel's firewall (vercel.live.test.ts does).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import { PROBES } from "./adversarial-probes.ts";
import { createDataAnalyzeCapability } from "./data-analyze.ts";
import { DEFAULT_DOCKER_IMAGE, dockerAvailable, dockerCliEnv } from "./docker.ts";
import { SandboxRuntime } from "./runtime.ts";
import { VercelSandboxBackend, type VercelSandboxLike } from "./vercel.ts";

const docker = await dockerAvailable();
const skip = docker.ok ? false : `Docker unavailable: ${docker.reason}`;
const DEFAULT_USER = "vercel-sandbox";

function sh(args: string[], input?: Uint8Array | string, onOut?: (b: Buffer) => void, onErr?: (b: Buffer) => void): Promise<{ code: number; out: Buffer }> {
  return new Promise((resolve, reject) => {
    const p = spawn("docker", args, { env: dockerCliEnv(), stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    p.stdout.on("data", (c: Buffer) => (onOut ? onOut(c) : chunks.push(c)));
    p.stderr.on("data", (c: Buffer) => onErr?.(c));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code: code ?? 137, out: Buffer.concat(chunks) }));
    p.stdin.end(input ?? "");
  });
}

const vms: string[] = [];
after(async () => {
  for (const name of vms) await sh(["rm", "-f", name]);
});

/** create(): one fresh root container per run, like one fresh microVM. */
async function emulatedCreate(params: Record<string, unknown>): Promise<VercelSandboxLike> {
  assert.equal(params.networkPolicy, "deny-all");
  assert.equal(params.persistent, false);
  const name = `qorax-vm-emu-${randomUUID()}`;
  vms.push(name);
  const start = await sh(["run", "-d", "--rm", "--name", name, "--network", "none", "--user", "0", "--pull", "never", DEFAULT_DOCKER_IMAGE, "sleep", "600"]);
  assert.equal(start.code, 0, "emulated VM did not start");
  await sh(["exec", name, "useradd", "-m", DEFAULT_USER]);
  const user = (sudo?: boolean) => (sudo ? "0" : DEFAULT_USER);
  return {
    async runCommand(p) {
      const secs = Math.max(1, Math.ceil((p.timeoutMs ?? 60_000) / 1000));
      const r = await sh(
        ["exec", "-u", user(p.sudo), "-w", p.cwd ?? "/tmp", name, "timeout", "-s", "KILL", String(secs), p.cmd, ...(p.args ?? [])],
        undefined,
        (c) => p.stdout?.write(c),
        (c) => p.stderr?.write(c),
      );
      return { exitCode: r.code };
    },
    async writeFiles(files) {
      for (const f of files) {
        const r = await sh(["exec", "-i", "-u", DEFAULT_USER, name, "sh", "-c", 'cat > "$1"', "sh", f.path], f.content);
        if (r.code !== 0) throw new Error(`write ${f.path} failed`);
      }
    },
    async readFileToBuffer(f) {
      const r = await sh(["exec", "-u", DEFAULT_USER, name, "cat", f.path]);
      return r.code === 0 ? r.out : null;
    },
    async update() {},
    async stop() {
      await sh(["rm", "-f", name]);
    },
    async delete() {},
  };
}

describe("Vercel backend steps in an emulated VM", { skip }, () => {
  const rt = new SandboxRuntime(new VercelSandboxBackend({ create: emulatedCreate, image: "emulated", python: "python3" }));

  test("data.analyze runs end to end", { timeout: 120_000 }, async () => {
    const r = await createDataAnalyzeCapability(rt).invoke({
      file: { name: "s.csv", text: "region,revenue\nEU,10\nUS,20\nEU,5\n" },
      spec: { groupBy: ["region"], metrics: [{ column: "revenue", op: "sum" }], chart: { type: "bar" } },
    });
    assert.deepEqual(r.tables[0]!.rows, [["US", 20], ["EU", 15]]);
    assert.equal(r.charts.length, 1);
    assert.equal(r.sandbox.backend, "vercel");
  });

  test("the program runs unprivileged with an empty environment and limits", { timeout: 60_000 }, async () => {
    const r = await rt.run({
      language: "python",
      network: "none",
      memoryMb: 256,
      code: "import os, resource, json\nprint(json.dumps({'uid': os.getuid(), 'env': sorted(os.environ), 'as': resource.getrlimit(resource.RLIMIT_AS)[0], 'nproc': resource.getrlimit(resource.RLIMIT_NPROC)[0]}))",
    });
    const o = JSON.parse(r.stdout) as { uid: number; env: string[]; as: number; nproc: number };
    assert.notEqual(o.uid, 0);
    assert.equal(o.as, 256 * 1024 * 1024);
    assert.equal(o.nproc, 128);
    assert.deepEqual(o.env.filter((k) => !["HOME", "LANG", "LC_CTYPE", "MPLBACKEND", "MPLCONFIGDIR", "OPENBLAS_NUM_THREADS", "PATH", "PYTHONDONTWRITEBYTECODE", "QORAX_IN", "QORAX_OUT"].includes(k)), []);
  });

  for (const id of ["readonly", "host-env", "timeout"]) {
    test(`probe: ${id}`, { timeout: 60_000 }, async () => {
      const outcome = await PROBES.find((p) => p.id === id)!.run(rt);
      assert.ok(outcome.pass, `${outcome.problem}\n${JSON.stringify(outcome.observed, null, 2)}`);
    });
  }

  test("leftover background processes are killed before outputs are collected", { timeout: 60_000 }, async () => {
    const r = await rt.run({
      language: "python",
      network: "none",
      code: "import subprocess\nsubprocess.Popen(['sh', '-c', 'sleep 2; head -c 20000000 /dev/zero > /out/late.bin'])\nopen('/out/ok.txt', 'w').write('ok')",
    });
    assert.deepEqual(Object.keys(r.outputs), ["ok.txt"]);
    assert.equal(r.exitCode, 0);
    const failing = await rt.run({ language: "python", network: "none", code: "import sys\nsys.exit(3)" });
    assert.equal(failing.exitCode, 3);
  });
});
