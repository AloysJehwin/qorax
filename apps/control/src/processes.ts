import { spawn } from "node:child_process";

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a TypeScript entry point of another app in its own process. The environment is
 * rebuilt from scratch: this API has the owner's phrase loaded, and none of it may reach
 * the agent or the gateway. Each child loads only its own .env file.
 */
export function runApp(cwd: string, args: string[], env: Record<string, string> = {}, onLine?: (line: string) => void): Promise<ProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let pending = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) onLine?.(line);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (pending.trim()) onLine?.(pending);
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
  });
}

/** The last JSON object a process printed, if any. */
export function lastJson<T>(stdout: string): T | undefined {
  for (const line of stdout.trim().split("\n").reverse()) {
    if (line.startsWith("{")) {
      try {
        return JSON.parse(line) as T;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

export const tail = (s: string, n = 400) => (s.length > n ? `...${s.slice(-n)}` : s).trim();
