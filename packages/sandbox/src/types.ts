/**
 * The isolated runtime's contract. One call to `run` gets one fresh environment (a new
 * container or a new microVM) that is thrown away afterwards. No host environment
 * variables, secrets or host files go in; inputs land read-only under /in; only files the
 * code writes to /out come back, within the caps below.
 */

export type SandboxLanguage = "python";

export interface SandboxRunRequest {
  language: SandboxLanguage;
  /** The program. Runs as /code/main.py with `python -I -B`. */
  code: string;
  /** Input files by flat name (no directories). They appear read-only at /in/<name>. */
  files?: Record<string, Uint8Array>;
  /** Wall-clock limit for the program, ms. The run is killed when it passes. */
  timeoutMs?: number;
  /** Memory ceiling for the program, MiB. */
  memoryMb?: number;
  /** CPU allowance. */
  cpus?: number;
  /** The only supported value: no network at all. Anything else is refused. */
  network: "none";
  signal?: AbortSignal;
}

export type SandboxBackendName = "docker" | "vercel";

export interface SandboxRunResult {
  stdout: string;
  stderr: string;
  /** The program's exit code; 137 when it was killed (timeout or memory limit). */
  exitCode: number;
  /** Regular files the program left at the top level of /out. */
  outputs: Record<string, Uint8Array>;
  durationMs: number;
  backend: SandboxBackendName;
  /** Short description of what isolated this run. */
  isolation: string;
  timedOut: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

/** Limits applied to every run. Requests may ask for less, never more. */
export interface SandboxLimits {
  maxCodeBytes: number;
  maxInputFiles: number;
  maxInputFileBytes: number;
  maxInputTotalBytes: number;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  defaultMemoryMb: number;
  minMemoryMb: number;
  maxMemoryMb: number;
  defaultCpus: number;
  maxCpus: number;
  maxPids: number;
  /** Size of the writable /tmp. */
  tmpMb: number;
  maxOutputFiles: number;
  maxOutputFileBytes: number;
  maxOutputTotalBytes: number;
  /** stdout and stderr are cut (not refused) beyond this. */
  maxLogBytes: number;
}

export const DEFAULT_LIMITS: SandboxLimits = {
  maxCodeBytes: 100_000,
  maxInputFiles: 16,
  maxInputFileBytes: 10 * 1024 * 1024,
  maxInputTotalBytes: 20 * 1024 * 1024,
  defaultTimeoutMs: 30_000,
  maxTimeoutMs: 120_000,
  defaultMemoryMb: 512,
  minMemoryMb: 64,
  maxMemoryMb: 2048,
  defaultCpus: 1,
  maxCpus: 2,
  maxPids: 128,
  tmpMb: 64,
  maxOutputFiles: 16,
  maxOutputFileBytes: 8 * 1024 * 1024,
  maxOutputTotalBytes: 16 * 1024 * 1024,
  maxLogBytes: 1024 * 1024,
};

/** A request with every optional field resolved and checked against the limits. */
export interface ResolvedRun {
  code: string;
  files: Record<string, Uint8Array>;
  timeoutMs: number;
  memoryMb: number;
  cpus: number;
  limits: SandboxLimits;
  signal?: AbortSignal;
}

/** What a backend returns before the runtime's own checks. */
export type BackendRunResult = Omit<SandboxRunResult, "backend" | "isolation"> & { isolation?: string };

export interface SandboxBackend {
  readonly name: SandboxBackendName;
  /** Static description of the isolation this backend applies. */
  describe(run: ResolvedRun): string;
  run(run: ResolvedRun): Promise<BackendRunResult>;
}

/** No isolated backend is available. Qorax never falls back to running code unsandboxed. */
export class SandboxUnavailableError extends Error {
  override name = "SandboxUnavailableError";
}

/** The request was refused before anything ran. */
export class SandboxInputError extends Error {
  override name = "SandboxInputError";
}

/** The program produced more output than the caps allow; nothing is returned. */
export class SandboxOutputLimitError extends Error {
  override name = "SandboxOutputLimitError";
}

/** The backend failed to set up or tear down the environment. */
export class SandboxBackendError extends Error {
  override name = "SandboxBackendError";
}
