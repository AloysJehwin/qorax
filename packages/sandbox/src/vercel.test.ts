/**
 * The Vercel Sandbox backend against a fake SDK: what it asks Vercel for, in what order,
 * and what it refuses. No credentials or network needed. The live check is in
 * vercel.live.test.ts and runs only when QORAX_SANDBOX_LIVE_VERCEL=1.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Writable } from "node:stream";
import { resolveRun } from "./limits.ts";
import { SandboxRuntime } from "./runtime.ts";
import { DEFAULT_LIMITS, SandboxBackendError, SandboxInputError, SandboxOutputLimitError } from "./types.ts";
import {
  BOOTSTRAP_HOSTS,
  BOOTSTRAP_IMAGE,
  credentialsFromOidcToken,
  programArgv,
  vercelCredentialsFromEnv,
  VercelSandboxBackend,
  type VercelSandboxLike,
} from "./vercel.ts";

type Call = { op: string; detail: unknown };

interface FakeOpts {
  egress?: "closed" | "open";
  listing?: string;
  files?: Record<string, string>;
  programExit?: number;
  programOut?: string;
  failInstall?: boolean;
}

function fakeVercel(o: FakeOpts = {}) {
  const calls: Call[] = [];
  let created: Record<string, unknown> | undefined;
  const write = (w: Writable | undefined, s: string) => w?.write(Buffer.from(s));
  const sbx: VercelSandboxLike = {
    async runCommand(p) {
      calls.push({ op: "run", detail: p });
      const script = p.cmd === "/bin/sh" ? (p.args?.[1] ?? "") : "";
      if (script.startsWith("'prlimit'")) {
        write(p.stdout, o.programOut ?? "hello\n");
        return { exitCode: o.programExit ?? 0 };
      }
      if (script.includes("pip install")) return { exitCode: o.failInstall ? 1 : 0 };
      if (script.includes("socket.create_connection")) {
        write(p.stdout, `${o.egress ?? "closed"}\n`);
        return { exitCode: 0 };
      }
      if (script === "id -un") {
        write(p.stdout, "vercel-sandbox\n");
        return { exitCode: 0 };
      }
      if (script.includes("find /out")) {
        write(p.stdout, o.listing ?? "f 2 result.json\n");
        return { exitCode: 0 };
      }
      return { exitCode: 0 };
    },
    async writeFiles(files) {
      calls.push({ op: "write", detail: files.map((f) => f.path) });
    },
    async readFileToBuffer(f) {
      calls.push({ op: "read", detail: f.path });
      const name = f.path.replace("/out/", "");
      return Buffer.from((o.files ?? { "result.json": "{}" })[name] ?? "");
    },
    async update(p) {
      calls.push({ op: "update", detail: p });
    },
    async stop() {
      calls.push({ op: "stop", detail: null });
    },
    async delete() {
      calls.push({ op: "delete", detail: null });
    },
  };
  return {
    calls,
    created: () => created,
    create: async (params: Record<string, unknown>) => {
      created = params;
      calls.push({ op: "create", detail: params });
      return sbx;
    },
  };
}

const run = (over: object = {}) =>
  resolveRun({ language: "python", code: "print('hello')", network: "none", files: { "data.csv": new TextEncoder().encode("a\n1\n") }, timeoutMs: 5000, memoryMb: 256, ...over }, DEFAULT_LIMITS);

test("prepared image: created deny-all, not persistent, no env, with the given credentials", async () => {
  const f = fakeVercel();
  const b = new VercelSandboxBackend({ create: f.create, image: "qorax-sandbox-python:1", credentials: () => ({ token: "tok", teamId: "team_1", projectId: "prj_1" }) });
  const r = await b.run(run());
  const p = f.created()!;
  assert.equal(p.networkPolicy, "deny-all");
  assert.equal(p.persistent, false);
  assert.deepEqual(p.env, {});
  assert.equal(p.image, "qorax-sandbox-python:1");
  assert.deepEqual(p.resources, { vcpus: 1 });
  assert.equal(p.token, "tok");
  assert.equal(p.teamId, "team_1");
  assert.equal(r.stdout, "hello\n");
  assert.deepEqual(Object.keys(r.outputs), ["result.json"]);
  // No bootstrap, so no network change.
  assert.ok(!f.calls.some((c) => c.op === "update"));
  assert.deepEqual(f.calls.slice(-2).map((c) => c.op), ["stop", "delete"]);
});

test("bootstrap: PyPI only, then deny-all, then an egress check, all before any input is written", async () => {
  const f = fakeVercel();
  await new VercelSandboxBackend({ create: f.create }).run(run());
  const p = f.created()!;
  assert.equal(p.image, BOOTSTRAP_IMAGE);
  assert.deepEqual(p.networkPolicy, { allow: BOOTSTRAP_HOSTS });

  const ops = f.calls.map((c) => {
    if (c.op !== "run") return c.op === "write" ? `write ${(c.detail as string[]).join(",")}` : c.op;
    const d = c.detail as { cmd: string; args?: string[] };
    const s = d.cmd === "/bin/sh" ? d.args![1]! : d.cmd;
    if (s.includes("pip install")) return "install";
    if (s.includes("socket.create_connection")) return "egress-check";
    if (s.includes("useradd")) return "layout";
    if (s.includes("chown -R root:root")) return "lock-inputs";
    if (s.startsWith("'prlimit'")) return "program";
    if (s.includes("find /out")) return "collect";
    return s;
  });
  const at = (x: string) => ops.indexOf(x);
  assert.ok(at("install") < at("update"), ops.join(" > "));
  assert.ok(at("update") < at("egress-check"));
  assert.ok(at("egress-check") < at("write /in/data.csv,/code/main.py"));
  assert.ok(at("write /in/data.csv,/code/main.py") < at("lock-inputs"));
  assert.ok(at("lock-inputs") < at("program"));
  assert.ok(at("program") < at("collect"));
  const update = f.calls.find((c) => c.op === "update")!.detail as { networkPolicy: unknown };
  assert.equal(update.networkPolicy, "deny-all");
  // The lock is installed with hashes, wheels only.
  const install = f.calls.find((c) => c.op === "run" && JSON.stringify(c.detail).includes("pip install"))!.detail as { args: string[]; sudo: boolean };
  assert.match(install.args[1]!, /--require-hashes --only-binary=:all: --no-deps/);
});

test("refuses to run when the network is still open after deny-all", async () => {
  const f = fakeVercel({ egress: "open" });
  await assert.rejects(new VercelSandboxBackend({ create: f.create }).run(run()), (e: unknown) => {
    assert.ok(e instanceof SandboxBackendError);
    assert.match((e as Error).message, /still has network access/);
    return true;
  });
  assert.ok(!f.calls.some((c) => c.op === "write" && (c.detail as string[]).includes("/in/data.csv")), "inputs must never be written");
  assert.ok(!f.calls.some((c) => c.op === "run" && JSON.stringify(c.detail).includes("prlimit")));
  assert.deepEqual(f.calls.slice(-2).map((c) => c.op), ["stop", "delete"]);
});

test("a failed bootstrap stops the VM and reports why", async () => {
  const f = fakeVercel({ failInstall: true });
  await assert.rejects(new VercelSandboxBackend({ create: f.create }).run(run()), /installing the analysis libraries failed/);
  assert.deepEqual(f.calls.slice(-2).map((c) => c.op), ["stop", "delete"]);
});

test("the program runs as an unprivileged user with an empty environment and rlimits", async () => {
  const f = fakeVercel();
  await new VercelSandboxBackend({ create: f.create, snapshotId: "snap_1", python: "/usr/local/bin/python" }).run(run({ memoryMb: 300 }));
  assert.deepEqual(f.created()!.source, { type: "snapshot", snapshotId: "snap_1" });
  const prog = f.calls.find((c) => c.op === "run" && JSON.stringify(c.detail).includes("prlimit"))!.detail as { args: string[]; env?: unknown; timeoutMs: number; sudo: boolean };
  const script = prog.args[1]!;
  const argv = programArgv(run({ memoryMb: 300 }), "/usr/local/bin/python");
  // The root shell runs exactly the quoted argv, then kills the run user's leftovers and keeps the exit code.
  assert.equal(script, `${argv.map((a) => `'${a}'`).join(" ")}; rc=$?; runuser -u qxrun -- /bin/sh -c 'kill -9 -1' 2>/dev/null; exit $rc`);
  const a = argv.join(" ");
  assert.match(a, new RegExp(`--as=${300 * 1024 * 1024}`));
  assert.match(a, new RegExp(`--fsize=${DEFAULT_LIMITS.maxOutputFileBytes + 1}`));
  assert.match(a, /--nproc=128/);
  assert.match(a, /runuser -u qxrun -- env -i PATH=/);
  assert.match(a, /\/usr\/local\/bin\/python -I -B \/code\/main\.py$/);
  assert.equal(prog.env, undefined, "no environment passed through the SDK");
  assert.equal(prog.timeoutMs, 5000);
  // Only fixed KEY=value pairs follow env -i.
  const envPart = argv.slice(argv.indexOf("-i") + 1, argv.indexOf("/usr/local/bin/python"));
  assert.ok(envPart.every((kv) => /^[A-Z_]+=[^$'"]*$/.test(kv)), envPart.join(" "));
});

test("outputs: only top-level regular files, every entry counted against the caps", async () => {
  const listing = "d 0 sub\nf 5 sub/inner.txt\nl 0 link\nf 2 result.json\n";
  const f = fakeVercel({ listing, files: { "result.json": "{}" } });
  const r = await new VercelSandboxBackend({ create: f.create, image: "img" }).run(run());
  assert.deepEqual(Object.keys(r.outputs), ["result.json"]);
  assert.deepEqual(f.calls.filter((c) => c.op === "read").map((c) => c.detail), ["/out/result.json"]);

  const flood = Array.from({ length: 40 }, (_, i) => `f 1 f${i}.txt`).join("\n");
  await assert.rejects(new VercelSandboxBackend({ create: fakeVercel({ listing: flood }).create, image: "img" }).run(run()), SandboxOutputLimitError);
  const huge = `f ${20 * 1024 * 1024} big.bin\n`;
  await assert.rejects(new VercelSandboxBackend({ create: fakeVercel({ listing: huge }).create, image: "img" }).run(run()), SandboxOutputLimitError);
});

test("through the runtime: backend name and isolation are reported", async () => {
  const f = fakeVercel();
  const rt = new SandboxRuntime(new VercelSandboxBackend({ create: f.create, image: "img" }));
  const r = await rt.run({ language: "python", code: "print(1)", network: "none", cpus: 2 });
  assert.equal(r.backend, "vercel");
  assert.match(r.isolation, /Firecracker microVM/);
  assert.match(r.isolation, /network deny-all/);
  assert.deepEqual(f.created()!.resources, { vcpus: 2 });
});

test("credentials: access-token trio, or decoded from an OIDC token", () => {
  assert.equal(vercelCredentialsFromEnv({}), undefined);
  assert.deepEqual(vercelCredentialsFromEnv({ VERCEL_TOKEN: "t", VERCEL_TEAM_ID: "team", VERCEL_PROJECT_ID: "prj" }), { token: "t", teamId: "team", projectId: "prj" });
  assert.throws(() => vercelCredentialsFromEnv({ VERCEL_TOKEN: "t", VERCEL_TEAM_ID: "team" }), SandboxInputError);

  const payload = Buffer.from(JSON.stringify({ owner_id: "team_abc", project_id: "prj_def", exp: 9999999999 })).toString("base64url");
  const token = `eyJhbGciOiJSUzI1NiJ9.${payload}.sig`;
  assert.deepEqual(credentialsFromOidcToken(token), { token, teamId: "team_abc", projectId: "prj_def" });
  assert.throws(() => credentialsFromOidcToken("garbage"), SandboxInputError);
  assert.throws(() => credentialsFromOidcToken(`x.${Buffer.from("{}").toString("base64url")}.y`), SandboxInputError);
});
