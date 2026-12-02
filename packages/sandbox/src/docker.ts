/**
 * Local backend: one throw-away Docker container per run, hardened the same way every
 * time (see dockerRunArgs). Used for local development and for the adversarial tests.
 *
 * The container gets: no network (not even DNS), a read-only root filesystem, a 64 MiB
 * /tmp, every Linux capability dropped, no-new-privileges, uid 65534, memory/CPU/pids
 * ceilings, a per-file size limit, inputs in a read-only bind mount (/in), the program in
 * another (/code), and one writable bind mount for results (/out). No host environment
 * variable is passed in, and the docker CLI itself is started with a minimal environment.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CappedText, FILE_NAME_RE, OutputTally } from "./limits.ts";
import {
  SandboxBackendError,
  SandboxOutputLimitError,
  type BackendRunResult,
  type ResolvedRun,
  type SandboxBackend,
} from "./types.ts";

export const DEFAULT_DOCKER_IMAGE = "qorax-sandbox-python";

export interface DockerBackendOptions {
  /** Image with Python and the analysis libraries (pnpm sandbox:build-image). */
  image?: string;
  /** docker CLI binary. */
  dockerBin?: string;
  /** Optional OCI runtime, e.g. "runsc" for gVisor when installed. */
  runtime?: string;
  /** Where per-run directories are made (must be shared with Docker Desktop on macOS). */
  workRoot?: string;
  /** How often /out is measured while the program runs. */
  watchIntervalMs?: number;
}

/** The only host variables the docker CLI needs to find its daemon. Nothing reaches the container. */
const CLI_ENV_KEYS = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "TMPDIR"];
export function dockerCliEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of CLI_ENV_KEYS) if (env[k]) out[k] = env[k];
  return out;
}

/** The full `docker run` argument list for one run. Exported so tests and docs show the exact flags. */
export function dockerRunArgs(o: {
  name: string;
  image: string;
  inDir: string;
  codeDir: string;
  outDir: string;
  run: Pick<ResolvedRun, "memoryMb" | "cpus" | "limits">;
  runtime?: string;
}): string[] {
  const { limits } = o.run;
  return [
    "run", "--rm", "--name", o.name,
    "--pull", "never",
    ...(o.runtime ? ["--runtime", o.runtime] : []),
    "--network", "none",
    "--read-only",
    "--tmpfs", `/tmp:rw,noexec,nosuid,nodev,size=${limits.tmpMb}m`,
    "--memory", `${o.run.memoryMb}m`,
    "--memory-swap", `${o.run.memoryMb}m`,
    "--cpus", String(o.run.cpus),
    "--pids-limit", String(limits.maxPids),
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--user", "65534:65534",
    "--ipc", "none",
    "--init",
    // One byte over the per-file cap, so an oversized file is detectable rather than silently cut.
    "--ulimit", `fsize=${limits.maxOutputFileBytes + 1}`,
    "--ulimit", "nofile=256:256",
    "--ulimit", "core=0",
    "--hostname", "sandbox",
    "--workdir", "/tmp",
    "--label", "qorax.sandbox=1",
    "-v", `${o.inDir}:/in:ro`,
    "-v", `${o.codeDir}:/code:ro`,
    "-v", `${o.outDir}:/out:rw`,
    // Fixed values only: nothing from the host environment.
    "-e", "HOME=/tmp",
    "-e", "MPLCONFIGDIR=/tmp/mpl",
    "-e", "PYTHONDONTWRITEBYTECODE=1",
    "-e", "OPENBLAS_NUM_THREADS=1",
    "-e", "QORAX_IN=/in",
    "-e", "QORAX_OUT=/out",
    o.image,
    "python", "-I", "-B", "/code/main.py",
  ];
}

interface Exec {
  code: number | null;
  stdout: string;
  stderr: string;
}

function execDocker(bin: string, args: string[], timeoutMs = 15_000): Promise<Exec> {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { env: dockerCliEnv(), stdio: ["ignore", "pipe", "pipe"] });
    const out = new CappedText(64 * 1024);
    const err = new CappedText(64 * 1024);
    p.stdout.on("data", (c: Buffer) => out.push(c));
    p.stderr.on("data", (c: Buffer) => err.push(c));
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: null, stdout: "", stderr: e.message });
    });
    p.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, stdout: out.text(), stderr: err.text() });
    });
  });
}

/** Is the daemon reachable and the image present? Never throws. */
export async function dockerAvailable(opts: DockerBackendOptions = {}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const bin = opts.dockerBin ?? "docker";
  const image = opts.image ?? DEFAULT_DOCKER_IMAGE;
  const info = await execDocker(bin, ["version", "--format", "{{.Server.Version}}"], 10_000);
  if (info.code !== 0) {
    const detail = info.code === null && !info.stderr ? "no answer within 10 s" : (info.stderr || "no output").trim().split("\n")[0];
    return { ok: false, reason: `Docker daemon not reachable (${detail})` };
  }
  // A daemon that is waking up (Docker Desktop's resource saver) can answer `version` but
  // fail other calls for a few seconds, so retry anything that isn't a definite "no such image".
  let detail = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2000));
    const img = await execDocker(bin, ["image", "inspect", "--format", "{{.Id}}", image], 10_000);
    if (img.code === 0) return { ok: true };
    detail = img.code === null ? "no answer from docker" : (img.stderr.trim().split("\n")[0] ?? `exit ${img.code}`);
    if (/no such image/i.test(img.stderr)) {
      // Docker Desktop's containerd image store can answer "no such image" to `image inspect`
      // for an image that `image ls` lists and `run` starts. Ask by reference before giving up.
      const ls = await execDocker(bin, ["image", "ls", "--quiet", "--filter", `reference=${image.includes(":") ? image : `${image}:*`}`], 10_000);
      if (ls.code === 0 && ls.stdout.trim()) return { ok: true };
      break;
    }
  }
  return { ok: false, reason: `Docker image "${image}" not available (${detail}): run pnpm sandbox:build-image` };
}

/** Walks /out without following links, tallying every entry against the caps. */
async function measure(dir: string, tally: OutputTally, depth = 0): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    const st = await lstat(p);
    tally.add(entry.name, st.isFile() ? st.size : 0);
    if (st.isDirectory() && depth < 4) await measure(p, tally, depth + 1);
  }
}

/** Reads the top-level regular files of /out (links and directories are not followed). */
async function collect(dir: string, run: ResolvedRun): Promise<Record<string, Uint8Array>> {
  await measure(dir, new OutputTally(run.limits));
  const outputs: Record<string, Uint8Array> = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !FILE_NAME_RE.test(entry.name)) continue;
    const fh = await open(join(dir, entry.name), "r");
    try {
      const st = await fh.stat();
      if (!st.isFile()) continue;
      outputs[entry.name] = new Uint8Array(await fh.readFile());
    } finally {
      await fh.close();
    }
  }
  return outputs;
}

export class DockerBackend implements SandboxBackend {
  readonly name = "docker" as const;
  private readonly bin: string;
  private readonly image: string;

  constructor(private readonly opts: DockerBackendOptions = {}) {
    this.bin = opts.dockerBin ?? "docker";
    this.image = opts.image ?? DEFAULT_DOCKER_IMAGE;
  }

  describe(run: ResolvedRun): string {
    return [
      `fresh Docker container (${this.opts.runtime ?? "default runtime"}, image ${this.image})`,
      "network none",
      "read-only root fs",
      `/tmp tmpfs ${run.limits.tmpMb} MiB`,
      "all capabilities dropped",
      "no-new-privileges",
      "uid 65534",
      `${run.memoryMb} MiB memory`,
      `${run.cpus} CPU`,
      `${run.limits.maxPids} pids`,
      `${run.timeoutMs} ms timeout`,
      "inputs read-only",
    ].join(", ");
  }

  async run(run: ResolvedRun): Promise<BackendRunResult> {
    const root = await mkdtemp(join(this.opts.workRoot ?? tmpdir(), "qorax-sbx-"));
    const inDir = join(root, "in");
    const codeDir = join(root, "code");
    const outDir = join(root, "out");
    const name = `qorax-sbx-${randomUUID()}`;
    try {
      await mkdir(inDir);
      await mkdir(codeDir);
      await mkdir(outDir);
      for (const [file, content] of Object.entries(run.files)) await writeFile(join(inDir, file), content, { mode: 0o444 });
      await writeFile(join(codeDir, "main.py"), run.code, { mode: 0o444 });
      // The container user (65534) must be able to write /out; the 0700 parent keeps other host users out.
      await chmod(outDir, 0o777);

      const args = dockerRunArgs({ name, image: this.image, inDir, codeDir, outDir, run, runtime: this.opts.runtime });
      const res = await this.exec(name, args, outDir, run);
      if (res.refused) throw res.refused;
      const outputs = await collect(outDir, run);
      return { ...res.result, outputs };
    } finally {
      await this.cleanup(root);
    }
  }

  private exec(
    name: string,
    args: string[],
    outDir: string,
    run: ResolvedRun,
  ): Promise<{ result: Omit<BackendRunResult, "outputs">; refused?: Error }> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const stdout = new CappedText(run.limits.maxLogBytes);
      const stderr = new CappedText(run.limits.maxLogBytes);
      let timedOut = false;
      let refused: Error | undefined;
      let killing = false;
      const kill = () => {
        if (killing) return;
        killing = true;
        void execDocker(this.bin, ["kill", name]);
        // If the CLI itself hangs, stop waiting for it.
        setTimeout(() => p.kill("SIGKILL"), 10_000).unref();
      };

      const p = spawn(this.bin, args, { env: dockerCliEnv(), stdio: ["ignore", "pipe", "pipe"] });
      p.stdout.on("data", (c: Buffer) => stdout.push(c));
      p.stderr.on("data", (c: Buffer) => stderr.push(c));

      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, run.timeoutMs);
      // Watch /out while the program runs, so a flood of output is stopped early, not after the fact.
      let measuring = false;
      const watch = setInterval(() => {
        if (measuring || killing) return;
        measuring = true;
        measure(outDir, new OutputTally(run.limits))
          .catch((e: unknown) => {
            if (e instanceof SandboxOutputLimitError) {
              refused = e;
              kill();
            }
          })
          .finally(() => (measuring = false));
      }, this.opts.watchIntervalMs ?? 200);
      const onAbort = () => {
        refused = new SandboxBackendError("run cancelled");
        kill();
      };
      run.signal?.addEventListener("abort", onAbort, { once: true });

      p.on("error", (e) => {
        clearTimeout(timer);
        clearInterval(watch);
        run.signal?.removeEventListener("abort", onAbort);
        reject(new SandboxBackendError(`could not start docker: ${e.message}`));
      });
      p.on("close", (code) => {
        clearTimeout(timer);
        clearInterval(watch);
        run.signal?.removeEventListener("abort", onAbort);
        const exitCode = code ?? 137;
        const err = stderr.text();
        // 125: docker itself failed (bad flag, missing image) before the program ran.
        if (exitCode === 125 && !timedOut && !refused) {
          reject(new SandboxBackendError(`docker run failed: ${err.trim().split("\n").slice(-1)[0] ?? "exit 125"}`));
          return;
        }
        resolve({
          refused,
          result: {
            stdout: stdout.text(),
            stderr: err,
            exitCode,
            durationMs: Date.now() - started,
            timedOut,
            stdoutTruncated: stdout.truncated,
            stderrTruncated: stderr.truncated,
          },
        });
      });
    });
  }

  private async cleanup(root: string): Promise<void> {
    try {
      await rm(root, { recursive: true, force: true });
    } catch {
      // On Linux, directories the container user made may not be removable by the host user.
      // Remove them as that same user, in a container with no network.
      await execDocker(this.bin, [
        "run", "--rm", "--pull", "never", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--user", "65534:65534", "-v", `${join(root, "out")}:/out:rw`, this.image,
        "sh", "-c", "chmod -R u+rwx /out 2>/dev/null; rm -rf /out/* /out/.[!.]* 2>/dev/null; true",
      ]);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
