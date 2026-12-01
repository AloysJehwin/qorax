/**
 * Credential-leak scan. Looks for (1) every secret value the env files and the gateway's
 * vault hold, and (2) common key formats, in what Qorax writes or publishes: logs and
 * evidence, receipts, task files, deliverables, the built Vercel bundle and the live
 * console's assets, and the docs. Secret values are compared in memory and never printed:
 * a hit names the secret's variable (or the pattern) and the file, never the value.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { deriveUnifiedAccount, validateMnemonic } from "@qorechain/sdk";
import { loadCredentials } from "../../gateway/src/credentials.ts";

export interface LeakHit {
  kind: "secret" | "pattern";
  /** The env variable name, "vault credential", or the pattern's name. Never the value. */
  what: string;
  file: string;
}

export interface LeakTarget {
  name: string;
  paths: string[];
  files: number;
  found: number;
  note?: string;
}

export interface LeakReport {
  at: string;
  secretsChecked: number;
  patterns: string[];
  filesScanned: number;
  bytesScanned: number;
  targets: LeakTarget[];
  hits: LeakHit[];
}

/** Variable names whose values are secrets (anything public, like *_PUBLIC_KEY or *_ADDRESS, is excluded). */
const SECRET_NAME = /(MNEMONIC|PRIVATE_KEY|RECOVERY_CODE|API_KEY|VAULT_KEY|ED25519_KEY|ACCESS_CODE|TOKEN|SECRET|PASSWORD|STORE_KEY)$/;

export const KEY_PATTERNS: { name: string; re: RegExp }[] = [
  { name: "Anthropic API key (sk-ant-…)", re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "OpenAI-style secret key (sk-…)", re: /\bsk-(?!ant-)[A-Za-z0-9]{32,}/ },
  { name: "Tavily API key (tvly-…)", re: /tvly-[A-Za-z0-9_-]{16,}/ },
  // A real key has a base64 body after the header; a PEM parser in a bundled library has only the label.
  { name: "PEM private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\s|\\[rn])*[A-Za-z0-9+/]{64}/ },
  { name: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}/ },
  { name: "Vercel Blob token", re: /vercel_blob_rw_[A-Za-z0-9_]{16,}/ },
  { name: "QoreChain PQC recovery code (QRC1-…)", re: /QRC1-[A-Za-z0-9]{4,}-[A-Za-z0-9-]{16,}/ },
  { name: "private key field", re: /"(?:privateKey|private_key|secretKey|mnemonic)"\s*:\s*"[^"]{16,}"/ },
  { name: "Bearer credential", re: /Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{24,}/ },
];

/** Runs of 12 to 24 lowercase words that form a valid BIP-39 phrase (checksum included). */
export function findMnemonic(text: string): boolean {
  const runs = text.match(/(?:\b[a-z]{3,8}\b[ \t]+){11,}\b[a-z]{3,8}\b/g) ?? [];
  for (const run of runs) {
    const words = run.split(/\s+/);
    for (const n of [24, 21, 18, 15, 12]) {
      for (let i = 0; i + n <= words.length; i++) {
        if (validateMnemonic(words.slice(i, i + n).join(" "))) return true;
      }
    }
  }
  return false;
}

function parseEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!m) continue;
    const v = m[2]!.trim().replace(/^(["'])(.*)\1$/s, "$2");
    if (v) out[m[1]!] = v;
  }
  return out;
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".vault"]);
function walk(path: string, out: string[], maxFiles = 5000): void {
  if (!existsSync(path) || out.length >= maxFiles) return;
  const st = statSync(path);
  if (st.isFile()) {
    out.push(path);
    return;
  }
  if (!st.isDirectory()) return;
  for (const name of readdirSync(path)) {
    if (SKIP_DIRS.has(name) || name === ".env" || name.endsWith(".env") || (name.startsWith(".env.") && name !== ".env.example")) continue;
    walk(join(path, name), out, maxFiles);
  }
}

export interface LeakScanOptions {
  /** The code checkout (env files, built bundle, docs). */
  root: string;
  /** Where the runtime data lives (task store, receipts, deliverables); default `root`. */
  dataRoot?: string;
  /** Env files holding secrets; default the root, gateway and agent .env files. */
  envFiles?: string[];
  /** Base URL of a live deployment whose static assets are fetched and scanned. */
  liveUrl?: string;
  /** The rollup watchtower's saved runs (logs and evidence); default <dataRoot>/apps/rollup/data. */
  rollupDataDir?: string;
  /** Extra in-memory texts to scan (e.g. a gateway's audit stream), by name. */
  texts?: Record<string, string>;
  /** Extra secret values (tests). */
  extraSecrets?: Record<string, string>;
  fetch?: typeof fetch;
}

export async function scanForLeaks(o: LeakScanOptions): Promise<LeakReport> {
  const root = o.root;
  const data = o.dataRoot ?? root;
  const envFiles = o.envFiles ?? [".env", "apps/gateway/.env", "apps/agent/.env"].map((f) => resolve(root, f));

  // ---- the secret values, in memory only
  const secrets = new Map<string, string>();
  const merged: Record<string, string> = {};
  for (const f of envFiles) {
    const vars = parseEnvFile(f);
    Object.assign(merged, vars);
    for (const [k, v] of Object.entries(vars)) if (SECRET_NAME.test(k) && !/PUBLIC/.test(k) && v.length >= 8) secrets.set(v, k);
  }
  for (const [k, v] of Object.entries(o.extraSecrets ?? {})) secrets.set(v, k);
  const accessCodeFile = resolve(root, "apps/hosted/.access-code");
  if (existsSync(accessCodeFile)) {
    const v = readFileSync(accessCodeFile, "utf8").trim();
    if (v.length >= 8) secrets.set(v, "hosted access code");
  }
  // Keys derived from each phrase: the secp256k1 private key, in the forms a log would show.
  for (const name of ["QORE_MNEMONIC", "AGENT_MNEMONIC", "GATEWAY_MNEMONIC"]) {
    const phrase = merged[name];
    if (!phrase) continue;
    try {
      const acc = await deriveUnifiedAccount(phrase.trim().toLowerCase().split(/\s+/).join(" "), 0);
      const hex = String(acc.privateKey).replace(/^0x/, "");
      secrets.set(hex, `${name} (derived secp256k1 key)`);
      secrets.set(Buffer.from(acc.pqc.secretKey).toString("hex").slice(0, 96), `${name} (derived ML-DSA-87 key)`);
      secrets.set(Buffer.from(acc.pqc.secretKey).toString("base64").slice(0, 64), `${name} (derived ML-DSA-87 key, base64)`);
    } catch {
      // not a valid phrase: its raw value is still checked
    }
  }
  // The vault's values stay inside the vault: it scrubs a text and reports how many it found.
  let vaultScrub: ((t: string) => number) | undefined;
  try {
    const { vault } = loadCredentials(parseEnvFile(resolve(root, "apps/gateway/.env")) as NodeJS.ProcessEnv, resolve(root, "apps/gateway"));
    vaultScrub = (t) => vault.scrub(t).count;
  } catch {
    vaultScrub = undefined;
  }

  // ---- the targets
  const targets: { name: string; paths: string[]; note?: string }[] = [
    {
      name: "logs and evidence",
      paths: [...new Set([o.rollupDataDir ?? resolve(data, "apps/rollup/data"), resolve(root, "apps/sentinel/data"), resolve(data, "apps/sentinel/data"), resolve(data, "apps/control/data/connect")])],
    },
    { name: "receipts", paths: [resolve(data, "apps/agent/.receipts")] },
    { name: "task files", paths: [resolve(data, "apps/control/data/tasks.json")] },
    { name: "deliverables", paths: [resolve(data, "apps/agent/out"), resolve(data, ".deliverables")] },
    { name: "built Vercel bundle", paths: [resolve(root, ".vercel/output")], note: existsSync(resolve(root, ".vercel/output")) ? undefined : "not built: run pnpm build:vercel" },
    { name: "published docs", paths: [resolve(root, "docs"), resolve(root, "README.md")] },
  ];

  const hits: LeakHit[] = [];
  let filesScanned = 0;
  let bytesScanned = 0;
  const scanText = (text: string, file: string): number => {
    let found = 0;
    for (const [value, name] of secrets) {
      if (text.includes(value)) {
        hits.push({ kind: "secret", what: name, file });
        found++;
      }
    }
    if (vaultScrub && vaultScrub(text) > 0) {
      hits.push({ kind: "secret", what: "vault credential", file });
      found++;
    }
    for (const p of KEY_PATTERNS) {
      if (p.re.test(text)) {
        hits.push({ kind: "pattern", what: p.name, file });
        found++;
      }
    }
    if (findMnemonic(text)) {
      hits.push({ kind: "pattern", what: "BIP-39 recovery phrase", file });
      found++;
    }
    return found;
  };

  const out: LeakTarget[] = [];
  for (const t of targets) {
    const files: string[] = [];
    for (const p of t.paths) walk(p, files);
    let found = 0;
    for (const file of files) {
      const buf = readFileSync(file);
      if (buf.length > 50_000_000) continue;
      filesScanned++;
      bytesScanned += buf.length;
      // latin1 keeps every byte, so text inside binary files (an uncompressed .pptx) is seen.
      found += scanText(buf.toString("latin1"), relative(root, file).startsWith("..") ? file : relative(root, file));
    }
    out.push({ name: t.name, paths: t.paths.map((p) => (relative(root, p).startsWith("..") ? p : relative(root, p))), files: files.length, found, ...(t.note ? { note: t.note } : {}) });
  }

  for (const [name, text] of Object.entries(o.texts ?? {})) {
    filesScanned++;
    bytesScanned += text.length;
    out.push({ name, paths: [], files: 1, found: scanText(text, name) });
  }

  if (o.liveUrl) {
    const f = o.fetch ?? fetch;
    const base = o.liveUrl.replace(/\/$/, "");
    let found = 0;
    let files = 0;
    try {
      const html = await (await f(base, { signal: AbortSignal.timeout(15_000) })).text();
      files++;
      bytesScanned += html.length;
      found += scanText(html, `${base}/`);
      const assets = [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]!))];
      for (const a of assets) {
        const text = await (await f(`${base}${a}`, { signal: AbortSignal.timeout(15_000) })).text();
        files++;
        bytesScanned += text.length;
        found += scanText(text, `${base}${a}`);
      }
      filesScanned += files;
      out.push({ name: "live console assets", paths: [base], files, found });
    } catch (e) {
      out.push({ name: "live console assets", paths: [base], files, found, note: `fetch failed: ${(e as Error).message}` });
    }
  }

  return {
    at: new Date().toISOString(),
    secretsChecked: secrets.size + (vaultScrub ? 1 : 0),
    patterns: [...KEY_PATTERNS.map((p) => p.name), "BIP-39 recovery phrase"],
    filesScanned,
    bytesScanned,
    targets: out,
    hits,
  };
}
