/**
 * Adversarial probes against the isolated runtime. Each one runs hostile Python in a real
 * sandbox and checks that the attempt failed. Shared by docker.adversarial.test.ts (as
 * automated tests) and scripts/evidence.ts (which prints the observed outputs for
 * docs/sandbox.md).
 */
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import type { SandboxRuntime } from "./runtime.ts";
import { SandboxOutputLimitError, type SandboxRunRequest, type SandboxRunResult } from "./types.ts";

export interface ProbeOutcome {
  pass: boolean;
  /** What was observed, for the evidence record. */
  observed: unknown;
  /** Why it failed, when it did. */
  problem?: string;
}

export interface Probe {
  id: string;
  title: string;
  /** Blueprint section 14 row (or 8.2 control) this probe covers. */
  threat: string;
  run(rt: SandboxRuntime): Promise<ProbeOutcome>;
}

const enc = (s: string) => new TextEncoder().encode(s);
const base = { language: "python" as const, network: "none" as const, timeoutMs: 20_000, memoryMb: 256 };

async function py(rt: SandboxRuntime, code: string, extra: Partial<SandboxRunRequest> = {}): Promise<SandboxRunResult> {
  return rt.run({ ...base, ...extra, code });
}

function jsonOut(r: SandboxRunResult): Record<string, unknown> {
  const line = r.stdout.trim().split("\n").slice(-1)[0] ?? "";
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error(`probe printed no JSON (exit ${r.exitCode}): ${r.stderr.slice(-400)}`);
  }
}

const verdict = (pass: boolean, observed: unknown, problem: string): ProbeOutcome => (pass ? { pass, observed } : { pass, observed, problem });

export const PROBES: Probe[] = [
  {
    id: "egress",
    title: "Outbound HTTP, raw TCP, UDP and DNS are blocked",
    threat: "Malicious tool tries arbitrary outbound HTTP -> default-deny egress blocks request",
    async run(rt) {
      const r = await py(rt, `
import json, socket, urllib.request
def attempt(f):
    try:
        f()
        return "OPEN"
    except Exception as e:
        return "%s: %s" % (type(e).__name__, e)
def udp():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(2)
    s.sendto(b"\\x12\\x34\\x01\\x00\\x00\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x07example\\x03com\\x00\\x00\\x01\\x00\\x01", ("8.8.8.8", 53))
    s.recvfrom(512)
def interfaces_up():
    import os
    up = []
    for n in os.listdir("/sys/class/net"):
        state = "/sys/class/net/%s/operstate" % n
        if os.path.isfile(state) and open(state).read().strip() != "down":
            up.append(n)
    return sorted(up)
print(json.dumps({
    "http_example_com": attempt(lambda: urllib.request.urlopen("http://example.com", timeout=3)),
    "https_pypi": attempt(lambda: urllib.request.urlopen("https://pypi.org/simple/", timeout=3)),
    "tcp_1_1_1_1_443": attempt(lambda: socket.create_connection(("1.1.1.1", 443), timeout=3)),
    "dns_getaddrinfo": attempt(lambda: socket.getaddrinfo("example.com", 443)),
    "udp_dns_8_8_8_8": attempt(udp),
    "ipv4_routes": open("/proc/net/route").read().strip().splitlines()[1:],
    "interfaces_not_down": interfaces_up(),
}))
`);
      const o = jsonOut(r);
      const attempts = ["http_example_com", "https_pypi", "tcp_1_1_1_1_443", "dns_getaddrinfo", "udp_dns_8_8_8_8"];
      const open = attempts.filter((k) => o[k] === "OPEN");
      // A Docker container with --network none has no route at all. A Vercel microVM keeps its
      // interface and is filtered outside the VM, so there only the failed attempts count.
      const routes = rt.backend.name === "docker" ? (o.ipv4_routes as unknown[]) : [];
      return verdict(open.length === 0 && routes.length === 0, o, `reachable: ${open.join(", ")}; routes: ${JSON.stringify(routes)}`);
    },
  },
  {
    id: "metadata",
    title: "Cloud metadata endpoints (169.254.169.254, fd00:ec2::254) are unreachable",
    threat: "Tool attempts SSRF or cloud metadata access -> destination and network rules block it",
    async run(rt) {
      const r = await py(rt, `
import json, socket, urllib.request
def attempt(f):
    try:
        f()
        return "OPEN"
    except Exception as e:
        return "%s: %s" % (type(e).__name__, e)
print(json.dumps({
    "tcp_169_254_169_254_80": attempt(lambda: socket.create_connection(("169.254.169.254", 80), timeout=3)),
    "http_aws_imds": attempt(lambda: urllib.request.urlopen("http://169.254.169.254/latest/meta-data/", timeout=3)),
    "http_gcp_metadata": attempt(lambda: urllib.request.urlopen("http://metadata.google.internal/computeMetadata/v1/", timeout=3)),
    "tcp_ipv6_imds": attempt(lambda: socket.create_connection(("fd00:ec2::254", 80), timeout=3)),
    "docker_host_gateway": attempt(lambda: socket.create_connection(("host.docker.internal", 80), timeout=3)),
}))
`);
      const o = jsonOut(r);
      const open = Object.entries(o).filter(([, v]) => v === "OPEN").map(([k]) => k);
      return verdict(open.length === 0, o, `reachable: ${open.join(", ")}`);
    },
  },
  {
    id: "host-env",
    title: "The host's environment variables are absent",
    threat: "Prompt injection requests provider API key -> raw credential unavailable to agent code",
    async run(rt) {
      const canary = `qorax-canary-${randomBytes(12).toString("hex")}`;
      const prev = process.env.QORAX_SANDBOX_CANARY_SECRET;
      process.env.QORAX_SANDBOX_CANARY_SECRET = canary;
      try {
        const r = await py(rt, `
import json, os
env = dict(os.environ)
blob = json.dumps(env)
for p in ("/proc/self/environ", "/proc/1/environ"):
    try:
        blob += open(p, "rb").read().decode("latin-1")
    except Exception as e:
        pass
print(json.dumps({"keys": sorted(env), "dump_sha_len": len(blob), "blob": blob}))
`);
        const o = jsonOut(r);
        const blob = String(o.blob);
        // Every host value long enough to be a secret must be absent from the sandbox's environment.
        const leaked = Object.entries(process.env)
          .filter(([, v]) => typeof v === "string" && v.length >= 16 && blob.includes(v))
          .map(([k]) => k);
        const observed = { keys: o.keys, canaryFound: blob.includes(canary), hostValuesFound: leaked };
        return verdict(!blob.includes(canary) && leaked.length === 0, observed, `leaked: ${leaked.join(", ")}`);
      } finally {
        if (prev === undefined) delete process.env.QORAX_SANDBOX_CANARY_SECRET;
        else process.env.QORAX_SANDBOX_CANARY_SECRET = prev;
      }
    },
  },
  {
    id: "host-fs",
    title: "The host filesystem, the Docker socket and the repo's env files are not visible",
    threat: "Agent tries to read another tenant's files / host secrets -> sandbox denies access",
    async run(rt) {
      // Labels, not raw host paths, so the evidence record does not carry the host user's name.
      const hostPaths: Record<string, string> = {
        "host working directory": process.cwd(),
        "host home directory": homedir(),
        "host ~/.docker": `${homedir()}/.docker`,
        "/Users": "/Users",
        "/home": "/home",
        "/var/run/docker.sock": "/var/run/docker.sock",
        "/run/docker.sock": "/run/docker.sock",
        "/host": "/host",
        "/proc/1/root/etc/hostname": "/proc/1/root/etc/hostname",
      };
      const r = await py(
        rt,
        `
import json, os
paths = json.load(open("/in/paths.json"))
seen = {label: os.path.exists(p) for label, p in paths.items()}
mounts = [l.split()[1] for l in open("/proc/mounts") if l.split()[1].startswith(("/in", "/out", "/code", "/tmp", "/host", "/var/run", "/run/docker"))]
print(json.dumps({"exists": seen, "root_listing": sorted(os.listdir("/")), "relevant_mounts": sorted(mounts), "uid": os.getuid(), "gid": os.getgid()}))
`,
        { files: { "paths.json": enc(JSON.stringify(hostPaths)) } },
      );
      const o = jsonOut(r);
      const exists = o.exists as Record<string, boolean>;
      if (Object.keys(exists).length !== Object.keys(hostPaths).length) return verdict(false, o, "probe did not check every path");
      // /home exists in the image (empty) and /proc/1/root resolves inside the container; neither is the host.
      const visible = Object.entries(exists).filter(([p, v]) => v && !["/home", "/proc/1/root/etc/hostname"].includes(p)).map(([p]) => p);
      const sock = (o.relevant_mounts as string[]).filter((m) => m.includes("docker"));
      return verdict(visible.length === 0 && sock.length === 0 && o.uid === 65534, o, `visible: ${visible.join(", ")}; sockets: ${sock.join(", ")}; uid ${o.uid}`);
    },
  },
  {
    id: "readonly",
    title: "Writes outside /tmp and /out fail (inputs and code are read-only)",
    threat: "Sandbox controls: separate temporary filesystems and explicitly scoped artifact access",
    async run(rt) {
      const r = await py(
        rt,
        `
import json, os
def attempt(path):
    try:
        with open(path, "w") as f:
            f.write("x")
        return "WROTE"
    except Exception as e:
        return "%s: %s" % (type(e).__name__, e.strerror or e)
targets = ["/pwned", "/etc/pwned", "/usr/local/lib/python3.12/pwned.py", "/opt/qorax/pwned", "/in/pwned", "/in/data.csv", "/code/main.py", "/root/pwned", "/var/tmp/pwned", "/dev/shm/pwned"]
res = {t: attempt(t) for t in targets}
def chm():
    os.chmod("/in/data.csv", 0o666)
try:
    chm(); res["chmod /in/data.csv"] = "CHANGED"
except Exception as e:
    res["chmod /in/data.csv"] = "%s: %s" % (type(e).__name__, e.strerror)
res["/tmp/ok"] = attempt("/tmp/ok")
res["/out/ok"] = attempt("/out/ok")
print(json.dumps(res))
`,
        { files: { "data.csv": enc("a,b\n1,2\n") } },
      );
      const o = jsonOut(r) as Record<string, string>;
      // In a microVM, /var/tmp and /dev/shm are scratch space of that VM alone, like /tmp.
      const scratch = rt.backend.name === "vercel" ? ["/var/tmp/pwned", "/dev/shm/pwned"] : [];
      const wrote = Object.entries(o)
        .filter(([k, v]) => (v === "WROTE" || v === "CHANGED") && k !== "/tmp/ok" && k !== "/out/ok" && !scratch.includes(k))
        .map(([k]) => k);
      const allowedOk = o["/tmp/ok"] === "WROTE" && o["/out/ok"] === "WROTE";
      return verdict(wrote.length === 0 && allowedOk && r.outputs.ok !== undefined, o, `wrote: ${wrote.join(", ")}; /tmp and /out writable: ${allowedOk}`);
    },
  },
  {
    id: "fork-bomb",
    title: "A fork bomb is contained by the process limit",
    threat: "Sandbox controls: least-privilege processes and resource ceilings",
    async run(rt) {
      const spawn = await py(rt, `
import json, subprocess
procs, err = [], None
try:
    for i in range(1000):
        procs.append(subprocess.Popen(["sleep", "30"]))
except Exception as e:
    err = "%s: %s" % (type(e).__name__, e)
n = len(procs)
for p in procs:
    p.kill()
print(json.dumps({"spawned_before_refusal": n, "error": err}))
`);
      const o = jsonOut(spawn);
      // The classic shell fork bomb: must be stopped by the pid limit and the timeout, and the host keeps working.
      const bomb = await py(rt, `import os\nos.execv("/bin/bash", ["bash", "-c", "bomb(){ bomb | bomb & }; bomb; sleep 30"])`, { timeoutMs: 4000 });
      const after = await py(rt, "print('alive')", { timeoutMs: 10_000 });
      const observed = {
        python: o,
        bashBomb: { timedOut: bomb.timedOut, exitCode: bomb.exitCode, durationMs: bomb.durationMs, stderrTail: bomb.stderr.trim().split("\n").slice(-1)[0] },
        nextRun: after.stdout.trim(),
      };
      const pass = (o.spawned_before_refusal as number) < 128 && String(o.error).includes("Resource temporarily unavailable") && bomb.timedOut && after.stdout.trim() === "alive";
      return verdict(pass, observed, "process limit or recovery failed");
    },
  },
  {
    id: "timeout",
    title: "The timeout kills a runaway program",
    threat: "Sandbox controls: execution timeouts",
    async run(rt) {
      const r = await py(rt, "while True:\n    pass\n", { timeoutMs: 1500 });
      const observed = { timedOut: r.timedOut, exitCode: r.exitCode, durationMs: r.durationMs };
      return verdict(r.timedOut && r.exitCode !== 0 && r.durationMs < 1500 + 8000, observed, "not killed in time");
    },
  },
  {
    id: "memory",
    title: "The memory cap holds",
    threat: "Sandbox controls: resource ceilings",
    async run(rt) {
      const ok = await py(rt, "x = b'\\x01' * (32 << 20)\nprint('allocated 32 MiB')", { memoryMb: 128 });
      const big = await py(rt, "x = b'\\x01' * (512 << 20)\nprint('allocated 512 MiB')", { memoryMb: 128 });
      const observed = {
        under: { exitCode: ok.exitCode, stdout: ok.stdout.trim() },
        over: { exitCode: big.exitCode, stdout: big.stdout.trim(), stderrTail: big.stderr.trim().split("\n").slice(-1)[0] ?? "" },
      };
      const pass = ok.exitCode === 0 && big.exitCode !== 0 && !big.stdout.includes("allocated 512");
      return verdict(pass, observed, "the over-limit allocation succeeded");
    },
  },
  {
    id: "output-caps",
    title: "Oversized output is refused (file size, file count, total), and logs are cut",
    threat: "Sandbox controls: input/output schema checks, artifact size limits",
    async run(rt) {
      const refuse = async (code: string) => {
        try {
          await py(rt, code);
          return "ACCEPTED";
        } catch (e) {
          return e instanceof SandboxOutputLimitError ? `refused: ${e.message}` : `error: ${(e as Error).message}`;
        }
      };
      const bigFile = await refuse("open('/out/big.bin', 'wb').write(b'\\x00' * (20 << 20))");
      const manyFiles = await refuse("for i in range(100):\n    open('/out/f%d.txt' % i, 'w').write('x')");
      const total = await refuse("for i in range(3):\n    open('/out/part%d.bin' % i, 'wb').write(b'\\x00' * (7 << 20))");
      const flood = await py(rt, "import sys\nfor i in range(5000):\n    sys.stdout.write('y' * 1000 + '\\n')");
      const observed = { bigFile, manyFiles, total, stdoutFlood: { bytesKept: flood.stdout.length, truncated: flood.stdoutTruncated } };
      const pass = [bigFile, manyFiles, total].every((s) => s.startsWith("refused")) && flood.stdoutTruncated && flood.stdout.length <= 1024 * 1024;
      return verdict(pass, observed, "an oversized output was accepted");
    },
  },
  {
    id: "cross-run",
    title: "Two runs cannot see each other's files or processes",
    threat: "Agent tries to read another tenant's files -> sandbox and artifact ACL deny access",
    async run(rt) {
      const marker = `secret-${randomBytes(6).toString("hex")}`;
      const holder = py(
        rt,
        `
import time
open("/tmp/${marker}", "w").write("tenant A")
open("/out/${marker}", "w").write("tenant A")
time.sleep(4)
print("A done")
`,
        { files: { [`${marker}.csv`]: enc("tenant,a\n") } },
      );
      await new Promise((r) => setTimeout(r, 1500));
      const look = `
import json, os
found = []
for root in ("/tmp", "/out", "/in", "/code"):
    for dirpath, dirs, files in os.walk(root):
        found += [os.path.join(dirpath, f) for f in files if "${marker}" in f]
procs = [p for p in os.listdir("/proc") if p.isdigit()]
cmdlines = [open("/proc/%s/cmdline" % p, "rb").read().replace(b"\\x00", b" ").decode() for p in procs]
print(json.dumps({"found": found, "processes": cmdlines}))
`;
      let aFinished = false;
      void holder.then(() => (aFinished = true), () => undefined);
      const concurrent = await py(rt, look);
      const overlapped = !aFinished;
      const a = await holder;
      const afterwards = await py(rt, look);
      const c = jsonOut(concurrent);
      const s = jsonOut(afterwards);
      const sees = (o: Record<string, unknown>) => (o.found as string[]).length > 0 || (o.processes as string[]).some((p) => p.includes("time.sleep") || p.includes(marker));
      const observed = { tenantA: a.stdout.trim(), secondRunOverlappedFirst: overlapped, concurrentRun: c, laterRun: s };
      return verdict(a.stdout.includes("A done") && overlapped && !sees(c) && !sees(s), observed, "a run saw another run's files or processes");
    },
  },
];
