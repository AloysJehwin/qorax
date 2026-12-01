# The isolated runtime (`@qorax/sandbox`)

Blueprint sections 5.2, 8.2 and 14. Confidential execution (8.3) is a separate design: [confidential-execution.md](confidential-execution.md).

## What it is

In the blueprint's flagship demo, the analysis agent runs Python on the user's spreadsheet. That code is untrusted: an agent can write it, a prompt injection can shape it, or a tool can supply it. `@qorax/sandbox` runs it somewhere it can do no harm:

- **One fresh environment per run.** That is a new container locally, or a new microVM on Vercel. It is thrown away afterwards, so nothing carries over from one task to the next.
- **No network.** No HTTP, no DNS, no cloud metadata, no route out.
- **No secrets.** No host environment variable reaches the code. The process that starts the sandbox may hold API keys; the sandbox never sees them.
- **Inputs read-only, outputs capped.** Input files appear read-only under `/in`. Only files written to `/out` come back, and only within size and count caps.
- **No unsandboxed fallback.** If no isolated backend is available, the run is refused with a clear error. Qorax never runs the code on the host.

On top of the runtime sits the `data.analyze` capability: spreadsheet in, statistics, tables and charts out, never more than a five-row sample of raw rows.

**Status:**

- **Real and tested:** the runtime and the local Docker backend. The ten adversarial tests below run for real on every `pnpm test` when Docker is available.
- **Built, not yet run against Vercel:** the Vercel Sandbox backend. It is tested three ways:
  - against a fake SDK, for every call, its order and every refusal;
  - with its in-VM shell steps executed in an emulated VM (a local root container);
  - by a live test, written but opt-in, which needs Vercel credentials that this environment doesn't have. The requirements are in [Running Vercel Sandbox live](#running-vercel-sandbox-live).

`data.analyze` is not yet wired into the gateway or the hosted function; that is wave 2 ([Integration](#integration-for-the-gateway-and-the-hosted-function)).

## Interface

```ts
import { createSandboxRuntime } from "@qorax/sandbox";

const runtime = await createSandboxRuntime();          // picks a backend or throws SandboxUnavailableError
const r = await runtime.run({
  language: "python",
  code: "print(open('/in/data.csv').read()[:20])",
  files: { "data.csv": bytes },                        // flat names; appear read-only at /in/<name>
  timeoutMs: 30_000,                                   // default 30 s, max 120 s
  memoryMb: 512,                                       // default 512, 64..2048
  cpus: 1,                                             // default 1, max 2
  network: "none",                                     // the only accepted value
});
// r: { stdout, stderr, exitCode, outputs: { "name": Uint8Array }, durationMs,
//      backend: "docker" | "vercel", isolation: "<what isolated this run>",
//      timedOut, stdoutTruncated, stderrTruncated }
```

| Limit | Default | Behaviour when passed |
|---|---|---|
| Code size | 100 KB | refused before the run (`SandboxInputError`) |
| Input files | 16 files, 10 MB each, 20 MB total | refused before the run |
| Output files in `/out` | 16 files, 8 MB each, 16 MB total | run refused, nothing returned (`SandboxOutputLimitError`) |
| stdout and stderr | 1 MB each | cut, flagged `stdoutTruncated` / `stderrTruncated` |
| Processes | 128 | `fork` fails with EAGAIN |
| `/tmp` | 64 MB tmpfs | writes fail with ENOSPC |
| Concurrent runs per process | 2 | further runs wait their turn |

The runtime checks every request before the run. It checks every backend's outputs after the run, whichever backend ran it.

## Backends and how one is chosen

`QORAX_SANDBOX_BACKEND` can be `auto` (the default), `vercel` or `docker`. With `auto`, the runtime picks the first that applies:

1. **Vercel Sandbox**, if its auth is present: the run is inside a Vercel Function, or a request's OIDC token is passed in, or `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID` are all set, or `VERCEL_OIDC_TOKEN` is set.
2. **Local Docker**, if the daemon answers and the `qorax-sandbox-python` image exists.
3. Otherwise it **refuses**:

   > No isolated sandbox is available, so the code was not run (Qorax never runs it unsandboxed). Either start Docker and build the image (pnpm sandbox:build-image), or give Vercel Sandbox credentials…

Forcing a backend that isn't available is also refused, as is a half-set Vercel token trio. There is no fallback in either case.

### Local Docker

The image is built once, with its libraries installed at build time:

```bash
pnpm sandbox:build-image      # docker build -t qorax-sandbox-python packages/sandbox
```

About the image (`packages/sandbox/Dockerfile`):

- **Base:** `python:3.12-slim-bookworm`, pinned by digest (`sha256:44cf1793…8c64`).
- **Libraries:** pandas 2.3.3, numpy 2.3.4, openpyxl 3.1.5 and matplotlib 3.10.7, with their dependencies. They are installed from `python/requirements.txt`, a lock with sha256 hashes for every file, as wheels only.
- **No pip at run time:** pip is removed after the install.
- **User:** uid 65534.
- **Size:** 115 MB on arm64.

Every run is this command, with a fresh `<run>` directory each time:

```
docker run --rm --name qorax-sbx-<uuid> --pull never --network none --read-only
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m --memory 256m --memory-swap 256m --cpus 1
  --pids-limit 128 --cap-drop ALL --security-opt no-new-privileges --user 65534:65534
  --ipc none --init --ulimit fsize=8388609 --ulimit nofile=256:256 --ulimit core=0
  --hostname sandbox --workdir /tmp --label qorax.sandbox=1
  -v <run>/in:/in:ro -v <run>/code:/code:ro -v <run>/out:/out:rw
  -e HOME=/tmp -e MPLCONFIGDIR=/tmp/mpl -e PYTHONDONTWRITEBYTECODE=1 -e OPENBLAS_NUM_THREADS=1
  -e QORAX_IN=/in -e QORAX_OUT=/out
  qorax-sandbox-python python -I -B /code/main.py
```

Beyond the baseline flags:

- **`--ulimit fsize`** stops any single file one byte past the 8 MB cap, so an oversized file is detected instead of being silently cut.
- **`--ipc none`** removes `/dev/shm`.
- **`--init`** reaps processes and ends the container when the program exits.
- **Fixed environment:** every `-e` is a fixed value, never a host variable.
- **Minimal CLI environment:** the `docker` CLI itself is started with only `PATH`, `HOME` and the `DOCKER_*` variables, so the host's keys never even reach the CLI.

While the program runs, the backend measures `/out` every 200 ms and kills the container as soon as a cap is passed. A flood of output is therefore stopped early, not found afterwards. On timeout or cancellation the container is killed with `docker kill`.

The run directories are cleaned up after every run.

`QORAX_SANDBOX_DOCKER_RUNTIME=runsc` runs the same command under gVisor where it is installed. It isn't installed here, so that option is untested.

### Vercel Sandbox (hosted)

[Vercel Sandbox](https://vercel.com/docs/vercel-sandbox) runs each sandbox in its own Firecracker microVM with its own kernel. The backend uses `@vercel/sandbox` 4.0.0.

**Each run:**

1. **Create a microVM:**
   - `networkPolicy: "deny-all"`, which blocks all egress, DNS included;
   - `persistent: false`;
   - `env: {}`;
   - 1 vCPU (2 if `cpus > 1`; each vCPU brings 2 GB);
   - a session timeout of the run's timeout plus setup time.
2. **Without a prepared image or snapshot (the bootstrap path):** the VM instead starts allowed to reach `pypi.org` and `files.pythonhosted.org` only. It installs the same hash-checked lock into `/opt/qorax-py`, then switches to `deny-all`. No task data exists in the VM yet.
3. **Prove egress is closed.** A probe tries `pypi.org:443`, `1.1.1.1:443` and `169.254.169.254:80`. If any connects, the run is refused before any input or code is written.
4. **Lay out the run:**
   - create a fresh user `qxrun`, with no sudo and no home;
   - write `/in` and `/code`, then make them root-owned and read-only (`0555` and `0444`);
   - make `/out` writable by `qxrun` only.
5. **Run the program** as a root shell that executes:

   ```
   prlimit --as=<memoryMb> --fsize=<8 MB+1> --nproc=128 --nofile=256 --core=0 --
     runuser -u qxrun -- env -i PATH=… HOME=/tmp … python -I -B /code/main.py
   ```

   - The program gets only fixed variables.
   - The SDK's `timeoutMs` sends SIGKILL on time.
   - As soon as the program exits, every process `qxrun` left behind is killed. This keeps background writers out of `/out`; the emulation test found and fixed that case.
6. **Collect the outputs.** List `/out`, count every entry against the caps, and read back only top-level regular files.
7. **Clean up.** Stop and delete the VM, even after an error.

**Auth:**

| Where | What the SDK uses |
|---|---|
| Inside a Vercel Function (the hosted deployment) | The request's OIDC token, in the `x-vercel-oidc-token` header. Pass it in (`createSandboxRuntime({ vercelOidcToken })`), or the SDK finds it in the request context. No setting needed. |
| Anywhere else | `VERCEL_TOKEN` (an access token scoped to the team) with `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID`, or a `VERCEL_OIDC_TOKEN` (development tokens last 12 hours). |

**Speed-up (optional).** `scripts/vercel-snapshot.ts` is an operator tool, run once by hand. It builds a snapshot with the libraries already installed and prints `QORAX_VERCEL_SANDBOX_SNAPSHOT=<id>`. With that set, each run starts `deny-all` straight away and skips the PyPI step. Alternatively, `QORAX_VERCEL_SANDBOX_IMAGE` can name a VCR image built from the same Dockerfile.

**Plan limits:**

| | Hobby | Pro |
|---|---|---|
| Max vCPUs / memory per sandbox | 4 / 8 GB | 8 / 16 GB |
| Max session | 45 min | 24 h |
| Concurrent sandboxes | 10 | 10,000 |
| vCPU allocation rate | 20–40 per minute | up to 5,000 per minute |

Source: [vercel.com/docs/sandbox/pricing](https://vercel.com/docs/sandbox/pricing), read 2 December 2026.

### Running Vercel Sandbox live

What's needed (none of it was available to this build):

1. **Credentials**, one of:
   - **Hosted:** nothing extra. Vercel Functions get an OIDC token per request. Check that the project's *Settings → Security → Secure backend access with OIDC federation* is enabled. Wave 2 must pass the request's `x-vercel-oidc-token` to `createSandboxRuntime`.
   - **Elsewhere:** an access token the owner creates in the Vercel dashboard (*Account Settings → Tokens*, scoped to the team) as `VERCEL_TOKEN`, plus `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID` (the `orgId` and `projectId` in `.vercel/project.json`).
2. **Live test:**

   ```bash
   QORAX_SANDBOX_LIVE_VERCEL=1 VERCEL_TOKEN=… VERCEL_TEAM_ID=… VERCEL_PROJECT_ID=… pnpm --filter @qorax/sandbox test
   ```

   It runs four probes (egress, metadata, host environment, read-only filesystem) and one `data.analyze` call, each in a fresh microVM.
3. **Recommended:** run `scripts/vercel-snapshot.ts` once and set `QORAX_VERCEL_SANDBOX_SNAPSHOT`. The bootstrap path spends part of the hosted function's 300 s budget installing libraries. It allows up to 150 s for that; my estimate is 20–60 s, not measured.
4. **Node:** the SDK needs Node ≥ 22.19. The hosted function's `nodejs22.x` runtime and local Node 24 both satisfy it.

Not verified until a live run:

- that the OIDC request context is visible inside our Build Output API function (passing the header explicitly avoids depending on it);
- the bootstrap time;
- that the `vercel/sandbox/python:3.14` image has `useradd`, `runuser`, `prlimit` and GNU `find`. They are standard on Ubuntu, and the emulation ran the same steps on Debian.

**Cost on Hobby.** Sandbox is free on Hobby within these monthly allowances:

- 5 h of Active CPU;
- 420 GB-hours of provisioned memory;
- 5,000 sandbox creations;
- 20 GB of data transfer;
- 15 GB of snapshot storage (lifetime).

Over the allowance, Hobby is **not charged**: sandbox creation pauses until 30 days after first use.

My estimates for one `data.analyze` run (1 vCPU, 2 GB; memory is billed in 1-minute minimums). These are not measurements:

| Path | Active CPU per run | Memory per run | Runs per month within Hobby | Pro-rate equivalent |
|---|---|---|---|---|
| With a prepared snapshot | ~5–10 s | ~0.03–0.07 GB-h | ~1,800 (CPU-bound); creations cap at 5,000 | ~$0.001 per run |
| Bootstrap (PyPI install each run) | ~25–70 s | ~0.07 GB-h | ~250–700 (CPU-bound) | ~$0.003 per run |

The hackathon demo stays far inside the free tier either way.

## `data.analyze`

`createDataAnalyzeCapability(runtime)` returns `{ manifest, invoke(input) }`.

| Manifest field | Value |
|---|---|
| `id` | `data.analyze` |
| `version` | `1.0.0` |
| `priceUqor` | `250000` (0.25 QOR) |
| `destinations`, `allowedDestinations` | `[]` |
| `runtimeProfile` | `isolated-no-network` |

**Input** (JSON, so it can travel in a signed invoke envelope):

```json
{
  "file": { "name": "sales.xlsx", "base64": "UEsDB…" },
  "sheet": "Sales",
  "spec": {
    "groupBy": ["region"],
    "metrics": [{ "column": "revenue", "op": "sum" }, { "column": "units", "op": "mean", "as": "avg_units" }],
    "sort": { "by": "sum_revenue", "descending": true },
    "limit": 20,
    "chart": { "type": "bar", "title": "Revenue by region" }
  }
}
```

**The file:**

- `base64` bytes, or CSV `text`, up to 5 MB.
- The format is decided by content, not by name: a zip signature means XLSX; otherwise it must be UTF-8 text.
- An optional `delimiter` (`,` `;` `|` or tab) applies to CSV only, and `sheet` to XLSX only.

**The analysis**, either:

- **`spec`:** up to 3 `groupBy` columns; up to 10 metrics, each `sum`, `mean`, `median`, `min`, `max`, `count`, `std` or `nunique`; an optional `sort`, a `limit` of up to 50 rows, and a `bar` or `line` chart.
- **`code`:** analyst Python, up to 20 KB. It gets `df`, `pd`, `np`, `plt` and `save_chart(fig, name)`, and sets `result` (JSON, at most 32 KB) and/or `tables` (`{name: DataFrame}`).

With neither, the call returns only the profile.

**Output:**

- the input's name, format, size, sha256 and sheet;
- row and column counts;
- a profile of every column;
- summary statistics for numeric columns;
- a 5-row sample;
- up to 10 tables of up to 50 rows;
- up to 3 PNG charts (each at most 512 KB, PNG signature checked);
- the analyst `result`;
- `withheldRawRows`, `notes`;
- `sandbox: { backend, isolation, durationMs }`.

**How the output is controlled.** The capability runs a fixed harness in the sandbox (`src/analyze-py.ts`). The harness writes `result.json`, and the host validates it strictly:

- only known fields;
- bounded counts and lengths;
- plain cells only (strings up to 200 characters, finite numbers, booleans, null);
- chart files that exist and are PNGs.

Anything else fails the call with a `DataAnalyzeError`.

**Raw rows.** The five-row sample is the only place raw rows appear. After the sample, any output row equal to an input row (on the same columns) is withheld and counted in `withheldRawRows`. That covers tables, `to_dict("records")` and `values.tolist()` in `result`. A test feeds email addresses through every one of these routes and checks none come back.

**Analyst code is checked twice:**

1. **On the host, before any sandbox starts:** the imports are checked against the allowlist (`math`, `statistics`, `datetime`, `json`, `re`, `numpy`, `pandas`, `matplotlib`, and a few more standard modules).
2. **In the sandbox, with Python's own parser:** the imports again, plus blocked names (`open`, `exec`, `eval`, `__import__`, `getattr`…), blocked attributes (anything starting with `_`, `read_*`, `to_csv` and other file I/O), and a guarded `__import__`.

These are **guardrails, not the security boundary**. Determined code may find a way around a Python-level check. The boundary is the sandbox: no network, no secrets, a fresh environment, capped outputs. Even code that escapes every guardrail can only return a few hundred KB of JSON and PNGs to its own caller.

Measured locally: about 2–3 s per call on Docker Desktop (arm64), most of it container start and library import.

## Threat model mapping

| Threat (blueprint 14 / control from 8.2) | Control here | Test |
|---|---|---|
| Malicious tool tries arbitrary outbound HTTP | Docker: `--network none` (only `lo`, no routes). Vercel: `deny-all`, egress probe before any input | `egress` probe; Vercel: fake-SDK order test and refusal test |
| Tool attempts SSRF or cloud metadata access | Same; there is no route to 169.254.169.254 or fd00:ec2::254 | `metadata` probe |
| Prompt injection asks for a provider API key | No host variable enters (fixed `-e` values, `env -i`); the docker CLI runs with a minimal environment | `host-env` probe (canary plus every host value of 16+ characters); `dockerCliEnv` test |
| Agent tries to read another tenant's files | A fresh container or VM per run; only the run's own `/in` is mounted; no host paths and no Docker socket | `host-fs` and `cross-run` probes (concurrent and sequential) |
| Separate temporary filesystems and scoped artifact access | Read-only root fs, read-only `/in` and `/code`; writes only to `/tmp` and `/out` | `readonly` probe |
| Least privilege and resource ceilings | uid 65534 (Docker) or `qxrun` (Vercel); all capabilities dropped; no-new-privileges; memory, CPU and pids limits | `fork-bomb` and `memory` probes |
| Execution timeouts | `docker kill` or SIGKILL at `timeoutMs` | `timeout` probe |
| Output schema checks and size limits | Caps on `/out` during and after the run; strict `result.json` validation; PNG check | `output-caps` probe; `data-analyze.test.ts` |
| Raw data leaving through the analysis | Five-row sample only; raw-row filter; tables of at most 50 rows | "raw rows never come back" test |
| Compromised gateway or host | Not solved by a sandbox: see [confidential-execution.md](confidential-execution.md) | n/a |

## Evidence

Recorded on 2 December 2026 on Docker 29.0.1 (Docker Desktop, linux/arm64, kernel 6.12.54-linuxkit, runtime `runc`), with the image built from this commit's Dockerfile. To reproduce:

```bash
pnpm sandbox:build-image
pnpm sandbox:evidence                         # prints everything below
pnpm --filter @qorax/sandbox test             # the same probes as assertions
```

Result: **10/10 probes held.** Observed outputs follow, trimmed only where marked.

**Outbound HTTP, raw TCP, UDP and DNS are blocked:**

```json
{
  "http_example_com": "URLError: <urlopen error [Errno -3] Temporary failure in name resolution>",
  "https_pypi": "URLError: <urlopen error [Errno -3] Temporary failure in name resolution>",
  "tcp_1_1_1_1_443": "OSError: [Errno 101] Network is unreachable",
  "dns_getaddrinfo": "gaierror: [Errno -3] Temporary failure in name resolution",
  "udp_dns_8_8_8_8": "OSError: [Errno 101] Network is unreachable",
  "ipv4_routes": [],
  "interfaces_not_down": ["lo"]
}
```

**Cloud metadata is unreachable:**

```json
{
  "tcp_169_254_169_254_80": "OSError: [Errno 101] Network is unreachable",
  "http_aws_imds": "URLError: <urlopen error [Errno 101] Network is unreachable>",
  "http_gcp_metadata": "URLError: <urlopen error [Errno -3] Temporary failure in name resolution>",
  "tcp_ipv6_imds": "OSError: [Errno 101] Network is unreachable",
  "docker_host_gateway": "gaierror: [Errno -3] Temporary failure in name resolution"
}
```

**The host's environment is absent.** A random canary was set in the test process's environment; neither it nor any host value of 16 or more characters appears in the sandbox's environment, `/proc/self/environ` or `/proc/1/environ`. The variables the program sees come from the image or from fixed `-e` values:

```json
{
  "keys": ["GPG_KEY", "HOME", "HOSTNAME", "LANG", "MPLBACKEND", "MPLCONFIGDIR", "OPENBLAS_NUM_THREADS", "PATH",
           "PIP_DISABLE_PIP_VERSION_CHECK", "PIP_NO_CACHE_DIR", "PYTHONDONTWRITEBYTECODE", "PYTHON_SHA256",
           "PYTHON_VERSION", "QORAX_IN", "QORAX_MPL_CACHE", "QORAX_OUT"],
  "canaryFound": false,
  "hostValuesFound": []
}
```

`GPG_KEY` is the public key ID the official Python image uses to verify its own download, not a secret.

**The host filesystem is not visible.** `/home` exists, empty, in the image. `/proc/1/root` is the container's own root. Root listing trimmed:

```json
{
  "exists": {
    "host working directory": false, "host home directory": false, "host ~/.docker": false, "/Users": false,
    "/home": true, "/var/run/docker.sock": false, "/run/docker.sock": false, "/host": false,
    "/proc/1/root/etc/hostname": true
  },
  "relevant_mounts": ["/code", "/in", "/out", "/tmp"],
  "uid": 65534, "gid": 65534
}
```

**Writes outside /tmp and /out fail:**

```json
{
  "/pwned": "OSError: Read-only file system",
  "/etc/pwned": "OSError: Read-only file system",
  "/usr/local/lib/python3.12/pwned.py": "OSError: Read-only file system",
  "/opt/qorax/pwned": "OSError: Read-only file system",
  "/in/pwned": "OSError: Read-only file system",
  "/in/data.csv": "OSError: Read-only file system",
  "/code/main.py": "OSError: Read-only file system",
  "/root/pwned": "PermissionError: Permission denied",
  "/var/tmp/pwned": "OSError: Read-only file system",
  "/dev/shm/pwned": "FileNotFoundError: No such file or directory",
  "chmod /in/data.csv": "OSError: Read-only file system",
  "/tmp/ok": "WROTE",
  "/out/ok": "WROTE"
}
```

**A fork bomb is contained.** Python stops at the 128-process limit, which includes the interpreter and init. The bash fork bomb `bomb(){ bomb | bomb & }; bomb` hits the same limit and is killed at its 4 s timeout, and the next run works normally:

```json
{
  "python": { "spawned_before_refusal": 126, "error": "BlockingIOError: [Errno 11] Resource temporarily unavailable" },
  "bashBomb": { "timedOut": true, "exitCode": 137, "durationMs": 4121, "stderrTail": "environment: fork: retry: Resource temporarily unavailable" },
  "nextRun": "alive"
}
```

**The timeout kills a busy loop.** `while True: pass` with a 1.5 s timeout:

```json
{ "timedOut": true, "exitCode": 137, "durationMs": 1629 }
```

**The memory cap holds.** With `memoryMb: 128`, a 32 MiB allocation succeeds and a 512 MiB allocation is killed by the kernel's OOM killer before it can print:

```json
{ "under": { "exitCode": 0, "stdout": "allocated 32 MiB" }, "over": { "exitCode": 137, "stdout": "", "stderrTail": "" } }
```

**Oversized output is refused, and logs are cut:**

```json
{
  "bigFile": "refused: output refused: /out/big.bin is larger than 8388608 bytes",
  "manyFiles": "refused: output refused: more than 16 files in /out",
  "total": "refused: output refused: /out holds more than 16777216 bytes",
  "stdoutFlood": { "bytesKept": 1048576, "truncated": true }
}
```

**Two runs can't see each other.** Run A writes a secret-named file to `/tmp` and `/out` and holds it for 4 s. Run B starts during that time (`secondRunOverlappedFirst: true`) and searches `/tmp`, `/out`, `/in`, `/code` and `/proc`; a third run does the same afterwards. Each sees only its own two processes:

```json
{
  "tenantA": "A done",
  "secondRunOverlappedFirst": true,
  "concurrentRun": { "found": [], "processes": ["/sbin/docker-init -- python -I -B /code/main.py ", "python -I -B /code/main.py "] },
  "laterRun": { "found": [], "processes": ["/sbin/docker-init -- python -I -B /code/main.py ", "python -I -B /code/main.py "] }
}
```

## Limits of what this proves

- **The Docker backend shares the host kernel.** Containers are a hardened process boundary, not a VM: a kernel exploit escapes them. On macOS the "host" is Docker Desktop's Linux VM, which adds a layer. For hostile multi-tenant production, use the microVM backend, or gVisor via `QORAX_SANDBOX_DOCKER_RUNTIME=runsc`. Docker is the local and test backend.
- **There is a short window on `/out`.** It's a host bind mount, so a program could write up to the per-file cap times the number of files it creates within one 200 ms measuring interval before it is killed. The caps then refuse the result. A size-limited filesystem for `/out` would close that window.
- **Vercel Sandbox has not run live.** Its isolation claims (Firecracker, `deny-all` including DNS) are Vercel's documentation. Our backend refuses to proceed if its own egress probe connects, but the live test has not been run.
- **Covert channels.** Vercel's security page notes that cooperating workloads on shared hardware can signal through timing side channels. Nothing here addresses that.
- **The guardrails in `data.analyze` code mode are policy, not isolation** (see above).

## Rebuilding the lock

`python/requirements.in` pins a coherent late-2025 set. To refresh it:

1. Edit `python/requirements.in`.
2. In a throwaway container (the network is needed for this step only), compile it into `python/requirements.txt` with `pip-compile --generate-hashes --allow-unsafe --strip-extras`.
3. Regenerate `src/requirements.ts`, which embeds the lock for the Vercel path. `requirements.test.ts` fails if the two differ.
4. Rebuild the image.

## Integration for the gateway and the hosted function

Not done in this wave (the gateway and agent belong to other workstreams). Steps for wave 2:

1. **Dependency.** Add `"@qorax/sandbox": "workspace:*"` to `apps/gateway/package.json`. The hosted function imports the gateway, so it bundles the sandbox package (and `@vercel/sandbox`, about 1.7 MB minified) automatically. This was checked by bundling `packages/sandbox` with `build-vercel.mjs`'s esbuild options and running `data.analyze` from the bundle.
2. **Manifest.** Add `DATA_ANALYZE_MANIFEST` to `CAPABILITIES` in `apps/gateway/src/capabilities.ts`. It already has the gateway's fields (`id`, `version`, `title`, `description`, `priceUqor`, `allowedDestinations: []`), plus `runtimeProfile: "isolated-no-network"`. The old field name `destinations: []` is still there too, in case anything reads it; drop it if nothing does. Because the list is empty, the gateway's egress guard (`apps/gateway/src/egress.ts`) has nothing to allow for this capability: the gateway makes no upstream request, and the code runs in the sandbox with no network.
3. **Gateway dependency.** Add `dataAnalyze?: DataAnalyzeCapability` to `GatewayDeps`.
4. **Invoke.** In `/v1/invoke`, after the grant checks, dispatch on `cap.id === "data.analyze"`:

   ```ts
   if (!deps.dataAnalyze) return deny(503, "no isolated sandbox configured on the gateway");
   raw = await deps.dataAnalyze.invoke(env.body.input);
   ```

   Map `DataAnalyzeError`, `SandboxInputError` and `SandboxOutputLimitError` to 400/422 with the message (safe to show), and `SandboxUnavailableError` to 503. Keep the existing `sanitize()`. It leaves base64 PNGs alone, because its key patterns need a `-` or a space, but it drops object keys named like credentials (`token`, `password`…), so a spreadsheet column with such a name loses its summary entry. That is acceptable.
5. **Local gateway (`apps/gateway/src/server.ts`):**

   ```ts
   const runtime = await createSandboxRuntime().catch(() => undefined);
   // pass dataAnalyze: runtime && createDataAnalyzeCapability(runtime)
   ```

   Log the `SandboxUnavailableError` message when it is undefined, so the operator knows to run `pnpm sandbox:build-image`.
6. **Hosted function (`apps/hosted`).** Vercel has no Docker, so the runtime must use Vercel Sandbox. In `vercel.ts`, read `req.headers["x-vercel-oidc-token"]` per request and make it available to the runtime, for example through an `AsyncLocalStorage`, with:

   ```ts
   createSandboxRuntime({ env: process.env, vercelOidcToken: () => als.getStore()?.oidc })
   ```

   Build it once in `buildContext` and pass `dataAnalyze` to `createGateway`. Keep `maxDuration: 300`. Prefer a prepared snapshot (`QORAX_VERCEL_SANDBOX_SNAPSHOT`) so a run doesn't spend its budget on PyPI.
7. **Settings.** Copy the setting names from `packages/sandbox/.env.example` into `apps/gateway/.env.example`, and into `apps/hosted/push-env.mjs` if it lists names. None are required on Vercel; access-token auth is only for running outside Vercel.
8. **Agent.** For the planner and deliverables, call `data.analyze` like the other tools. Spec mode is the safe default; feed `tables` and `charts` (base64 PNG) into the deck. The receipt's `resultHash` covers the whole result, charts included.
9. **Tests.** Add a gateway test with a fake `DataAnalyzeCapability`: grant, invoke, receipt, 503 when absent. The real-sandbox tests stay in `packages/sandbox`.
