import { DockerBackend, dockerAvailable, DEFAULT_DOCKER_IMAGE } from "./docker.ts";
import { checkOutputs, resolveRun } from "./limits.ts";
import {
  DEFAULT_LIMITS,
  SandboxUnavailableError,
  type SandboxBackend,
  type SandboxLimits,
  type SandboxRunRequest,
  type SandboxRunResult,
} from "./types.ts";
import { credentialsFromOidcToken, vercelCredentialsFromEnv, VercelSandboxBackend, type CreateVercelSandbox } from "./vercel.ts";

export interface SandboxRuntimeOptions {
  limits?: Partial<SandboxLimits>;
  /** Runs allowed at the same time; the rest wait their turn. */
  maxConcurrentRuns?: number;
}

/**
 * Runs code in a fresh isolated environment, one per call. The backend does the
 * isolation; the runtime checks requests before and outputs after, whatever the backend.
 */
export class SandboxRuntime {
  readonly limits: SandboxLimits;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly maxConcurrent: number;

  constructor(
    readonly backend: SandboxBackend,
    opts: SandboxRuntimeOptions = {},
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
    this.maxConcurrent = Math.max(1, opts.maxConcurrentRuns ?? 2);
  }

  async run(req: SandboxRunRequest): Promise<SandboxRunResult> {
    const run = resolveRun(req, this.limits);
    await this.acquire();
    try {
      const isolation = this.backend.describe(run);
      const r = await this.backend.run(run);
      checkOutputs(r.outputs, this.limits);
      return { ...r, backend: this.backend.name, isolation: r.isolation ?? isolation };
    } finally {
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}

export type BackendChoice = "auto" | "vercel" | "docker";

export interface CreateSandboxRuntimeOptions extends SandboxRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * The Vercel OIDC token of the current request (a Vercel Function's x-vercel-oidc-token
   * header), or a function returning it per run.
   */
  vercelOidcToken?: string | (() => string | undefined);
  /** Injected in tests. */
  vercelCreate?: CreateVercelSandbox;
  dockerCheck?: typeof dockerAvailable;
}

const NO_BACKEND = [
  "No isolated sandbox is available, so the code was not run (Qorax never runs it unsandboxed).",
  "Either start Docker and build the image (pnpm sandbox:build-image),",
  "or give Vercel Sandbox credentials: run inside a Vercel Function (OIDC),",
  "or set VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID.",
].join(" ");

/**
 * Picks the backend from the environment:
 *   QORAX_SANDBOX_BACKEND = auto (default) | vercel | docker
 * auto prefers Vercel Sandbox when its auth is present, then local Docker, and otherwise
 * refuses with SandboxUnavailableError. There is no unsandboxed fallback.
 */
export async function createSandboxRuntime(opts: CreateSandboxRuntimeOptions = {}): Promise<SandboxRuntime> {
  const env = opts.env ?? process.env;
  const choice = (env.QORAX_SANDBOX_BACKEND?.trim() || "auto") as BackendChoice;
  if (!["auto", "vercel", "docker"].includes(choice)) {
    throw new SandboxUnavailableError(`QORAX_SANDBOX_BACKEND must be auto, vercel or docker (got "${choice}")`);
  }

  if (choice !== "docker") {
    const vercel = vercelBackendFromEnv(env, opts);
    if (vercel) return new SandboxRuntime(vercel, opts);
    if (choice === "vercel") {
      throw new SandboxUnavailableError(
        "QORAX_SANDBOX_BACKEND=vercel but no Vercel Sandbox auth: run in a Vercel Function, pass the request's OIDC token, or set VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID",
      );
    }
  }

  const dockerOpts = {
    image: env.QORAX_SANDBOX_IMAGE?.trim() || DEFAULT_DOCKER_IMAGE,
    runtime: env.QORAX_SANDBOX_DOCKER_RUNTIME?.trim() || undefined,
  };
  const check = await (opts.dockerCheck ?? dockerAvailable)(dockerOpts);
  if (check.ok) return new SandboxRuntime(new DockerBackend(dockerOpts), opts);
  if (choice === "docker") throw new SandboxUnavailableError(`QORAX_SANDBOX_BACKEND=docker but ${check.reason}`);
  throw new SandboxUnavailableError(`${NO_BACKEND} (Docker: ${check.reason})`);
}

function vercelBackendFromEnv(env: NodeJS.ProcessEnv, opts: CreateSandboxRuntimeOptions): VercelSandboxBackend | undefined {
  const accessToken = vercelCredentialsFromEnv(env);
  const oidc = opts.vercelOidcToken;
  const onVercel = env.VERCEL === "1";
  const envOidc = env.VERCEL_OIDC_TOKEN?.trim();
  if (!accessToken && !oidc && !onVercel && !envOidc) return undefined;

  const credentials = () => {
    if (accessToken) return accessToken;
    const t = typeof oidc === "function" ? oidc() : oidc;
    if (t) return credentialsFromOidcToken(t);
    // Inside a Vercel Function the SDK reads the request's token itself.
    return undefined;
  };
  return new VercelSandboxBackend({
    credentials,
    image: env.QORAX_VERCEL_SANDBOX_IMAGE?.trim() || undefined,
    snapshotId: env.QORAX_VERCEL_SANDBOX_SNAPSHOT?.trim() || undefined,
    python: env.QORAX_VERCEL_SANDBOX_PYTHON?.trim() || undefined,
    region: env.QORAX_VERCEL_SANDBOX_REGION?.trim() || undefined,
    create: opts.vercelCreate,
  });
}
