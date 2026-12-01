import {
  SandboxInputError,
  SandboxOutputLimitError,
  type ResolvedRun,
  type SandboxLimits,
  type SandboxRunRequest,
} from "./types.ts";

/** Input and output file names: flat, no dot-files, no traversal. */
export const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const intIn = (v: number, lo: number, hi: number) => Number.isInteger(v) && v >= lo && v <= hi;

/** Checks a request against the limits and fills in the defaults. Throws SandboxInputError. */
export function resolveRun(req: SandboxRunRequest, limits: SandboxLimits): ResolvedRun {
  if (!req || typeof req !== "object") throw new SandboxInputError("run request must be an object");
  if (req.language !== "python") throw new SandboxInputError(`unsupported language "${String(req.language)}": only python`);
  if (req.network !== "none") {
    throw new SandboxInputError(`network "${String(req.network)}" refused: sandboxed runs get no network at all ("none")`);
  }
  if (typeof req.code !== "string" || req.code.length === 0) throw new SandboxInputError("code must be a non-empty string");
  if (Buffer.byteLength(req.code, "utf8") > limits.maxCodeBytes) {
    throw new SandboxInputError(`code is larger than ${limits.maxCodeBytes} bytes`);
  }

  const files: Record<string, Uint8Array> = {};
  const entries = Object.entries(req.files ?? {});
  if (entries.length > limits.maxInputFiles) throw new SandboxInputError(`more than ${limits.maxInputFiles} input files`);
  let total = 0;
  for (const [name, content] of entries) {
    if (!FILE_NAME_RE.test(name)) throw new SandboxInputError(`input file name "${name}" is not allowed (flat names only: letters, digits, . _ -)`);
    if (!(content instanceof Uint8Array)) throw new SandboxInputError(`input file "${name}" must be a Uint8Array`);
    if (content.byteLength > limits.maxInputFileBytes) throw new SandboxInputError(`input file "${name}" is larger than ${limits.maxInputFileBytes} bytes`);
    total += content.byteLength;
    files[name] = content;
  }
  if (total > limits.maxInputTotalBytes) throw new SandboxInputError(`input files total more than ${limits.maxInputTotalBytes} bytes`);

  const timeoutMs = req.timeoutMs ?? limits.defaultTimeoutMs;
  if (!intIn(timeoutMs, 100, limits.maxTimeoutMs)) throw new SandboxInputError(`timeoutMs must be an integer from 100 to ${limits.maxTimeoutMs}`);
  const memoryMb = req.memoryMb ?? limits.defaultMemoryMb;
  if (!intIn(memoryMb, limits.minMemoryMb, limits.maxMemoryMb)) {
    throw new SandboxInputError(`memoryMb must be an integer from ${limits.minMemoryMb} to ${limits.maxMemoryMb}`);
  }
  const cpus = req.cpus ?? limits.defaultCpus;
  if (!(typeof cpus === "number" && cpus > 0 && cpus <= limits.maxCpus)) throw new SandboxInputError(`cpus must be above 0 and at most ${limits.maxCpus}`);

  return { code: req.code, files, timeoutMs, memoryMb, cpus, limits, signal: req.signal };
}

/** Running tally of output files; throws as soon as a cap is passed. */
export class OutputTally {
  private count = 0;
  private total = 0;
  constructor(private readonly limits: SandboxLimits) {}

  add(name: string, size: number): void {
    this.count++;
    this.total += size;
    if (this.count > this.limits.maxOutputFiles) {
      throw new SandboxOutputLimitError(`output refused: more than ${this.limits.maxOutputFiles} files in /out`);
    }
    if (size > this.limits.maxOutputFileBytes) {
      throw new SandboxOutputLimitError(`output refused: /out/${name} is larger than ${this.limits.maxOutputFileBytes} bytes`);
    }
    if (this.total > this.limits.maxOutputTotalBytes) {
      throw new SandboxOutputLimitError(`output refused: /out holds more than ${this.limits.maxOutputTotalBytes} bytes`);
    }
  }
}

/** Re-checks a finished set of outputs (every backend's results pass through this). */
export function checkOutputs(outputs: Record<string, Uint8Array>, limits: SandboxLimits): void {
  const tally = new OutputTally(limits);
  for (const [name, content] of Object.entries(outputs)) {
    if (!FILE_NAME_RE.test(name)) throw new SandboxOutputLimitError(`output refused: file name "${name}" is not allowed`);
    tally.add(name, content.byteLength);
  }
}

/** Collects a stream into a string, keeping at most `max` bytes. */
export class CappedText {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;
  constructor(private readonly max: number) {}

  push(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    const room = this.max - this.size;
    if (room <= 0) {
      if (buf.length > 0) this.truncated = true;
      return;
    }
    const part = buf.length > room ? buf.subarray(0, room) : buf;
    if (part.length < buf.length) this.truncated = true;
    this.chunks.push(part);
    this.size += part.length;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}
