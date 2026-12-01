/**
 * Hosted backend: Vercel Sandbox (https://vercel.com/docs/vercel-sandbox), one fresh
 * Firecracker microVM per run, with its own kernel, created with `persistent: false`,
 * stopped and deleted when the run ends.
 *
 * Network: the VM starts with `networkPolicy: "deny-all"` (no egress, no DNS). The one
 * exception is the bootstrap path, used when no prepared image or snapshot is configured:
 * the VM then starts allowed to reach PyPI only, installs the hash-checked lock, switches
 * to deny-all, and proves egress is closed BEFORE any input or code is written into it.
 *
 * Inside the VM the program runs as a fresh unprivileged user (`qxrun`, no sudo) with
 * `env -i` (no inherited variables) and rlimits on address space, file size, processes and
 * open files. Inputs are root-owned and read-only; only /out is writable besides /tmp.
 *
 * Auth (one of):
 *   - inside a Vercel Function: the request's OIDC token (x-vercel-oidc-token header), passed
 *     in by the caller, or found by the SDK in the request context;
 *   - elsewhere: VERCEL_TOKEN + VERCEL_TEAM_ID + VERCEL_PROJECT_ID, or VERCEL_OIDC_TOKEN.
 */
import { Writable } from "node:stream";
import { CappedText, FILE_NAME_RE, OutputTally } from "./limits.ts";
import { REQUIREMENTS_LOCK } from "./requirements.ts";
import {
  SandboxBackendError,
  SandboxInputError,
  type BackendRunResult,
  type ResolvedRun,
  type SandboxBackend,
} from "./types.ts";

/** The part of @vercel/sandbox's `Sandbox` this backend uses (lets tests inject a fake). */
export interface VercelSandboxLike {
  runCommand(params: {
    cmd: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    sudo?: boolean;
    stdout?: Writable;
    stderr?: Writable;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ exitCode: number | null }>;
  writeFiles(files: { path: string; content: string | Uint8Array; mode?: number }[], opts?: { signal?: AbortSignal }): Promise<void>;
  readFileToBuffer(file: { path: string }, opts?: { signal?: AbortSignal }): Promise<Buffer | null>;
  update(params: { networkPolicy?: "deny-all" | "allow-all" | { allow?: string[] } }, opts?: { signal?: AbortSignal }): Promise<unknown>;
  stop(opts?: { signal?: AbortSignal }): Promise<unknown>;
  delete?(opts?: { signal?: AbortSignal }): Promise<void>;
}

export type CreateVercelSandbox = (params: Record<string, unknown>) => Promise<VercelSandboxLike>;

export interface VercelCredentials {
  token: string;
  teamId: string;
  projectId: string;
}

export interface VercelSandboxBackendOptions {
  /**
   * Credentials per run. Return undefined to let the SDK find them itself (the OIDC token
   * in a Vercel Function's request context, or VERCEL_OIDC_TOKEN).
   */
  credentials?: () => VercelCredentials | undefined | Promise<VercelCredentials | undefined>;
  /** Prepared VCR image with the analysis libraries (skips the bootstrap install). */
  image?: string;
  /** Prepared snapshot id with the analysis libraries (skips the bootstrap install). */
  snapshotId?: string;
  /** Python in the prepared image (default python3) or snapshot (default /opt/qorax-py/bin/python). */
  python?: string;
  region?: string;
  /** Injected in tests; defaults to @vercel/sandbox's Sandbox.create. */
  create?: CreateVercelSandbox;
}

/** Managed image used on the bootstrap path. */
export const BOOTSTRAP_IMAGE = "vercel/sandbox/python:3.14";
/** The only hosts the bootstrap phase may reach, and only before any input exists in the VM. */
export const BOOTSTRAP_HOSTS = ["pypi.org", "files.pythonhosted.org"];
const BOOTSTRAP_PYTHON = "/opt/qorax-py/bin/python";
const RUN_USER = "qxrun";
const BOOTSTRAP_BUDGET_MS = 150_000;

/** Prints "closed" only if no outbound connection (by name or by IP) succeeds. */
export const EGRESS_PROBE = [
  "import socket",
  "def probe(host, port):",
  "    try:",
  "        socket.create_connection((host, port), timeout=3).close()",
  "        return 'open'",
  "    except Exception:",
  "        return 'closed'",
  "r = [probe('pypi.org', 443), probe('1.1.1.1', 443), probe('169.254.169.254', 80)]",
  "print('closed' if all(x == 'closed' for x in r) else 'open')",
].join("\n");

/** Decodes the team and project from a Vercel OIDC token (the Vercel API verifies it). */
export function credentialsFromOidcToken(token: string): VercelCredentials {
  const part = token.split(".")[1];
  if (!part) throw new SandboxInputError("not a Vercel OIDC token");
  let payload: { owner_id?: unknown; project_id?: unknown };
  try {
    payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    throw new SandboxInputError("not a Vercel OIDC token");
  }
  if (typeof payload.owner_id !== "string" || typeof payload.project_id !== "string") {
    throw new SandboxInputError("Vercel OIDC token has no owner_id/project_id");
  }
  return { token, teamId: payload.owner_id, projectId: payload.project_id };
}

/** Access-token credentials from the environment: all three or none. */
export function vercelCredentialsFromEnv(env: NodeJS.ProcessEnv): VercelCredentials | undefined {
  const token = env.VERCEL_TOKEN?.trim();
  const teamId = env.VERCEL_TEAM_ID?.trim();
  const projectId = env.VERCEL_PROJECT_ID?.trim();
  const set = [token, teamId, projectId].filter(Boolean).length;
  if (set === 0) return undefined;
  if (set < 3) throw new SandboxInputError("Vercel Sandbox access-token auth needs all of VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID");
  return { token: token!, teamId: teamId!, projectId: projectId! };
}

const defaultCreate: CreateVercelSandbox = async (params) => {
  const { Sandbox } = await import("@vercel/sandbox");
  return (await Sandbox.create(params as Parameters<typeof Sandbox.create>[0])) as unknown as VercelSandboxLike;
};

/** A Writable that keeps at most `max` bytes. */
function sink(text: CappedText): Writable {
  return new Writable({
    write(chunk: Buffer, _enc, cb) {
      text.push(chunk);
      cb();
    },
  });
}

/** Single-quotes a value for /bin/sh. */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class VercelSandboxBackend implements SandboxBackend {
  readonly name = "vercel" as const;
  private readonly create: CreateVercelSandbox;

  constructor(private readonly opts: VercelSandboxBackendOptions = {}) {
    this.create = opts.create ?? defaultCreate;
  }

  private get bootstrap(): boolean {
    return !this.opts.image && !this.opts.snapshotId;
  }

  describe(run: ResolvedRun): string {
    return [
      "fresh Vercel Sandbox Firecracker microVM (own kernel, not persistent)",
      "network deny-all" + (this.bootstrap ? " (PyPI-only bootstrap closed and verified before inputs)" : ""),
      `unprivileged user ${RUN_USER} with env -i`,
      "inputs read-only",
      `${run.memoryMb} MiB address space`,
      `${vcpusFor(run.cpus)} vCPU`,
      `${run.limits.maxPids} processes`,
      `${run.timeoutMs} ms timeout`,
    ].join(", ");
  }

  async run(run: ResolvedRun): Promise<BackendRunResult> {
    const creds = await this.opts.credentials?.();
    const signal = run.signal;
    // A snapshot from scripts/vercel-snapshot.ts has the same layout as the bootstrap path.
    const python = this.opts.python ?? (this.bootstrap || this.opts.snapshotId ? BOOTSTRAP_PYTHON : "python3");
    const sbx = await this.create({
      ...(creds ?? {}),
      ...(this.opts.snapshotId
        ? { source: { type: "snapshot", snapshotId: this.opts.snapshotId } }
        : { image: this.opts.image ?? BOOTSTRAP_IMAGE }),
      resources: { vcpus: vcpusFor(run.cpus) },
      // Hard ceiling for the whole VM session: setup, the program, and collection.
      timeout: run.timeoutMs + (this.bootstrap ? BOOTSTRAP_BUDGET_MS : 0) + 60_000,
      networkPolicy: this.bootstrap ? { allow: BOOTSTRAP_HOSTS } : "deny-all",
      persistent: false,
      env: {},
      tags: { app: "qorax", role: "sandbox-run" },
      ...(this.opts.region ? { region: this.opts.region } : {}),
      signal,
    });

    try {
      const sh = async (script: string, o: { sudo?: boolean; timeoutMs?: number } = {}) => {
        const out = new CappedText(64 * 1024);
        const err = new CappedText(64 * 1024);
        const r = await sbx.runCommand({
          cmd: "/bin/sh",
          args: ["-c", script],
          sudo: o.sudo,
          stdout: sink(out),
          stderr: sink(err),
          timeoutMs: o.timeoutMs ?? 60_000,
          signal,
        });
        return { exitCode: r.exitCode, stdout: out.text(), stderr: err.text() };
      };
      const must = async (what: string, script: string, o?: { sudo?: boolean; timeoutMs?: number }) => {
        const r = await sh(script, o);
        if (r.exitCode !== 0) throw new SandboxBackendError(`${what} failed (exit ${r.exitCode}): ${r.stderr.trim().split("\n").slice(-1)[0] ?? ""}`);
        return r;
      };

      // 1. Bootstrap: install the hash-checked lock, then close the network.
      if (this.bootstrap) {
        await sbx.writeFiles([{ path: "/tmp/qorax-requirements.txt", content: REQUIREMENTS_LOCK }], { signal });
        await must(
          "installing the analysis libraries",
          `python3 -m venv /opt/qorax-py && /opt/qorax-py/bin/pip install -q --disable-pip-version-check --no-cache-dir --require-hashes --only-binary=:all: --no-deps -r /tmp/qorax-requirements.txt && chmod -R a+rX /opt/qorax-py`,
          { sudo: true, timeoutMs: BOOTSTRAP_BUDGET_MS },
        );
        await sbx.update({ networkPolicy: "deny-all" }, { signal });
      }

      // 2. Prove egress is closed before anything of the task enters the VM.
      const probe = await sh(`${sq(python)} -I -c ${sq(EGRESS_PROBE)}`, { timeoutMs: 30_000 });
      if (probe.stdout.trim() !== "closed") {
        throw new SandboxBackendError("refusing to run: the sandbox still has network access after deny-all");
      }

      // 3. Layout: root-owned read-only /in and /code, /out writable only by the run user.
      const who = (await must("reading the default user", "id -un")).stdout.trim();
      if (!/^[a-z_][a-z0-9_-]*$/.test(who)) throw new SandboxBackendError("unexpected default user name");
      await must(
        "preparing the run user and directories",
        [
          `id ${RUN_USER} >/dev/null 2>&1 || useradd --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin ${RUN_USER}`,
          "mkdir -p /in /code /out",
          `chown ${who} /in /code`,
          `chown ${RUN_USER} /out`,
          "chmod 0700 /out",
        ].join(" && "),
        { sudo: true },
      );
      const files = Object.entries(run.files).map(([name, content]) => ({ path: `/in/${name}`, content }));
      await sbx.writeFiles([...files, { path: "/code/main.py", content: run.code }], { signal });
      await must(
        "locking the inputs",
        "chown -R root:root /in /code && chmod 0555 /in /code && find /in /code -type f -exec chmod 0444 {} +",
        { sudo: true },
      );

      // 4. The program: limits first, then drop to the run user with an empty environment.
      const stdout = new CappedText(run.limits.maxLogBytes);
      const stderr = new CappedText(run.limits.maxLogBytes);
      const started = Date.now();
      let exitCode = 137;
      let failed = false;
      try {
        // A root shell runs the program, then (as soon as it exits) kills everything the run
        // user left behind, so no background process keeps writing to /out, and keeps the exit code.
        const program = programArgv(run, python).map(sq).join(" ");
        const r = await sbx.runCommand({
          cmd: "/bin/sh",
          args: ["-c", `${program}; rc=$?; runuser -u ${RUN_USER} -- /bin/sh -c 'kill -9 -1' 2>/dev/null; exit $rc`],
          cwd: "/tmp",
          sudo: true,
          stdout: sink(stdout),
          stderr: sink(stderr),
          timeoutMs: run.timeoutMs,
          signal,
        });
        exitCode = r.exitCode ?? 137;
      } catch (e) {
        if (signal?.aborted) throw new SandboxBackendError("run cancelled");
        failed = true;
        stderr.push(`\n[sandbox] command ended: ${(e as Error).message}`);
      }
      const durationMs = Date.now() - started;
      const timedOut = durationMs >= run.timeoutMs || (failed && durationMs >= run.timeoutMs - 250);

      // 5. Stop anything the program left running, then hand /out to the file API's user.
      const listing = await must(
        "collecting outputs",
        // kill -9 -1 as the run user ends every process it still has (pkill may not be installed).
        `runuser -u ${RUN_USER} -- /bin/sh -c 'kill -9 -1' 2>/dev/null; chown -R ${who} /out; find /out -mindepth 1 -maxdepth 5 -printf '%y %s %P\\n'`,
        { sudo: true },
      );
      // Every entry counts against the caps (throws SandboxOutputLimitError); only top-level files return.
      const tally = new OutputTally(run.limits);
      const names: string[] = [];
      for (const line of listing.stdout.split("\n").filter(Boolean)) {
        const [kind, size, ...rest] = line.split(" ");
        const name = rest.join(" ");
        tally.add(name, kind === "f" ? Number(size) : 0);
        if (kind === "f" && !name.includes("/") && FILE_NAME_RE.test(name)) names.push(name);
      }

      const outputs: Record<string, Uint8Array> = {};
      for (const name of names) {
        const buf = await sbx.readFileToBuffer({ path: `/out/${name}` }, { signal });
        if (buf) outputs[name] = new Uint8Array(buf);
      }
      return {
        stdout: stdout.text(),
        stderr: stderr.text(),
        exitCode: timedOut ? 137 : exitCode,
        outputs,
        durationMs,
        timedOut,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
      };
    } finally {
      await sbx.stop().catch(() => undefined);
      await sbx.delete?.().catch(() => undefined);
    }
  }
}

/** The program's command line: limits first, then the run user, then an empty environment. */
export function programArgv(run: Pick<ResolvedRun, "memoryMb" | "limits">, python: string): string[] {
  return [
    "prlimit",
    `--as=${run.memoryMb * 1024 * 1024}`,
    `--fsize=${run.limits.maxOutputFileBytes + 1}`,
    `--nproc=${run.limits.maxPids}`,
    "--nofile=256",
    "--core=0",
    "--",
    "runuser", "-u", RUN_USER, "--",
    "env", "-i",
    "PATH=/usr/local/bin:/usr/bin:/bin",
    "HOME=/tmp",
    "LANG=C.UTF-8",
    "MPLBACKEND=Agg",
    "MPLCONFIGDIR=/tmp/mpl",
    "OPENBLAS_NUM_THREADS=1",
    "PYTHONDONTWRITEBYTECODE=1",
    "QORAX_IN=/in",
    "QORAX_OUT=/out",
    python, "-I", "-B", "/code/main.py",
  ];
}

/** Vercel allows 1 or an even number of vCPUs; each brings 2 GiB of memory. */
export function vcpusFor(cpus: number): number {
  return cpus <= 1 ? 1 : 2;
}
