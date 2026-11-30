import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";

/** Load a .env file into process.env if it exists. Variables already set win. */
export function loadEnv(path: string): boolean {
  if (!existsSync(path)) return false;
  process.loadEnvFile(path);
  return true;
}

function unquote(v: string): string {
  const t = v.trim();
  return /^(["']).*\1$/s.test(t) ? t.slice(1, -1) : t;
}

/** Read one KEY=value from a .env file without touching process.env. */
export function readEnvValue(path: string, key: string): string | undefined {
  if (!existsSync(path)) return undefined;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.startsWith(`${key}=`)) return unquote(line.slice(key.length + 1));
  }
  return undefined;
}

/**
 * Set KEY=value in a .env file, keeping every other line and comment as it is.
 * The file is (re)written with owner-only permissions (0600).
 */
export function setEnvValue(path: string, key: string, value: string): void {
  if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`invalid env key "${key}"`);
  if (/[\r\n]/.test(value)) throw new Error(`the value for ${key} must be a single line`);
  const rendered = /[\s#"']/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  const i = lines.findIndex((l) => l.startsWith(`${key}=`));
  if (i >= 0) {
    lines[i] = `${key}=${rendered}`;
  } else {
    const end = lines.length > 0 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
    lines.splice(end, 0, `${key}=${rendered}`);
  }
  writeFileSync(path, lines.join("\n").replace(/\n?$/, "\n"), { mode: 0o600 });
  chmodSync(path, 0o600);
}
