/**
 * The gateway's credential vault. Secrets are read from stdin (or straight from the env
 * file with --from-env), never from the command line, and are never printed.
 *
 *   pnpm vault init                       create VAULT_KEY in apps/gateway/.env and an empty vault
 *   pnpm vault seal <name> --capabilities a,b --destinations host1,host2 [--expires 90d]
 *                                         seal the secret piped on stdin (or typed, hidden);
 *                                         an existing name is rotated to the next version
 *        ... --from-env TAVILY_API_KEY    take the value from apps/gateway/.env instead
 *   pnpm vault migrate                    seal every raw provider key found in apps/gateway/.env
 *   pnpm vault list                       names, versions, scopes and expiry: never values
 *   pnpm vault verify                     open every entry with VAULT_KEY: ok or failed, never values
 *   pnpm vault remove <name>              delete a credential and retire its version
 *
 * Options: --env <path> (default apps/gateway/.env), --file <path> (default VAULT_SEALED
 * from that env file, else apps/gateway/.vault/sealed.json).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { readEnvValue, setEnvValue } from "@qorax/core";
import {
  Vault,
  emptyVaultFile,
  keyIdOf,
  newVaultKey,
  parseVaultFile,
  removeEntry,
  sealEntry,
  vaultKeys,
  type VaultFile,
} from "@qorax/vault";
import { KNOWN_CREDENTIALS } from "./credentials.ts";

const appDir = resolve(import.meta.dirname, "..");
const userPath = (p: string) => resolve(process.env.INIT_CWD ?? process.cwd(), p);

interface Parsed {
  positional: string[];
  flags: Record<string, string>;
}

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split("=", 2) as [string, string | undefined];
      const next = argv[i + 1];
      flags[k] = inline ?? (next && !next.startsWith("--") ? (i++, next) : "true");
    } else positional.push(a);
  }
  return { positional, flags };
}

const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** "90d", "12h", an ISO date or unix seconds -> unix seconds. */
function parseExpiry(v: string, now = Math.floor(Date.now() / 1000)): number {
  const rel = /^(\d+)\s*([dh])$/i.exec(v.trim());
  if (rel) return now + Number(rel[1]) * (rel[2]!.toLowerCase() === "d" ? 86400 : 3600);
  if (/^\d{9,}$/.test(v.trim())) return Number(v.trim());
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`--expires "${v}": use 90d, 12h, an ISO date or unix seconds`);
  return Math.floor(t / 1000);
}

const day = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 10);

async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }
  // Typed by hand: read with echo off.
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolveSecret) => {
    let value = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          return resolveSecret(value);
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stderr.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

class Ctx {
  readonly envPath: string;
  readonly filePath: string;
  constructor(flags: Record<string, string>) {
    this.envPath = flags.env ? userPath(flags.env) : resolve(appDir, ".env");
    const fromEnv = readEnvValue(this.envPath, "VAULT_SEALED");
    if (flags.file) this.filePath = userPath(flags.file);
    else if (fromEnv && !fromEnv.trimStart().startsWith("{") && fromEnv.length < 1024) {
      this.filePath = isAbsolute(fromEnv) ? fromEnv : resolve(dirname(this.envPath), fromEnv);
    } else this.filePath = resolve(appDir, ".vault", "sealed.json");
  }
  shown(p: string) {
    const r = relative(process.env.INIT_CWD ?? process.cwd(), p);
    return r.startsWith("..") ? p : r;
  }
  read(): VaultFile {
    if (!existsSync(this.filePath)) throw new Error(`no vault at ${this.shown(this.filePath)}: run pnpm vault init`);
    return parseVaultFile(readFileSync(this.filePath, "utf8"));
  }
  write(file: VaultFile) {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }
  key(): string {
    const k = readEnvValue(this.envPath, "VAULT_KEY");
    if (!k) throw new Error(`VAULT_KEY is not set in ${this.shown(this.envPath)}: run pnpm vault init`);
    return k;
  }
}

function printScope(e: { name: string; version: number; capabilityIds: string[]; destinations: string[]; expiresAt: number }) {
  console.log(`  ${e.name.padEnd(12)} v${String(e.version).padEnd(3)} ${e.capabilityIds.join(",").padEnd(36)} ${e.destinations.join(",").padEnd(22)} until ${day(e.expiresAt)}`);
}

function sealOne(ctx: Ctx, secret: string, name: string, capabilityIds: string[], destinations: string[], expiresAt: number) {
  const r = sealEntry(ctx.read(), secret, { name, capabilityIds, destinations, expiresAt });
  ctx.write(r.file);
  const rotated = r.rotatedFrom ? `, replacing v${r.rotatedFrom} (now refused)` : "";
  console.log(`sealed "${name}" v${r.entry.version}${rotated}: ${r.entry.capabilityIds.join(",")} -> ${r.entry.destinations.join(",")} until ${day(r.entry.expiresAt)}`);
}

const commands: Record<string, (p: Parsed) => Promise<void>> = {
  async init({ flags }) {
    const ctx = new Ctx(flags);
    let key = readEnvValue(ctx.envPath, "VAULT_KEY");
    if (!key) {
      key = newVaultKey();
      setEnvValue(ctx.envPath, "VAULT_KEY", key);
      console.log(`VAULT_KEY created in ${ctx.shown(ctx.envPath)} (permissions 600; never shown)`);
    } else console.log(`VAULT_KEY kept (${ctx.shown(ctx.envPath)})`);
    vaultKeys(key);
    if (existsSync(ctx.filePath)) {
      const f = ctx.read();
      if (f.keyId !== keyIdOf(vaultKeys(key))) throw new Error(`${ctx.shown(ctx.filePath)} was sealed for another VAULT_KEY`);
      console.log(`vault kept: ${ctx.shown(ctx.filePath)} (${f.entries.length} credentials)`);
    } else {
      ctx.write(emptyVaultFile(key));
      console.log(`vault created: ${ctx.shown(ctx.filePath)} (ML-KEM-1024 + X25519, QoreSeal)`);
    }
    if (!readEnvValue(ctx.envPath, "VAULT_SEALED")) {
      const rel = relative(dirname(ctx.envPath), ctx.filePath);
      setEnvValue(ctx.envPath, "VAULT_SEALED", rel.startsWith("..") ? ctx.filePath : rel);
      console.log(`VAULT_SEALED set in ${ctx.shown(ctx.envPath)}`);
    }
    console.log("\nNext: pnpm vault migrate   (or pnpm vault seal <name> --capabilities ... --destinations ...)");
  },

  async seal({ positional, flags }) {
    const [name, ...extra] = positional;
    if (!name) throw new Error("Use: pnpm vault seal <name> --capabilities a,b --destinations host1,host2 [--expires 90d] [--from-env VAR]");
    if (extra.length) throw new Error("the secret is read from stdin (or --from-env), never from the command line");
    const capabilityIds = list(flags.capabilities);
    const destinations = list(flags.destinations);
    if (!capabilityIds.length || !destinations.length) throw new Error("--capabilities and --destinations are required");
    const ctx = new Ctx(flags);
    let secret: string;
    if (flags["from-env"]) {
      secret = readEnvValue(ctx.envPath, flags["from-env"]) ?? "";
      if (!secret) throw new Error(`${flags["from-env"]} is not set in ${ctx.shown(ctx.envPath)}`);
    } else secret = await readSecret(`Secret for "${name}" (input hidden, Enter to finish): `);
    if (!secret.trim()) throw new Error("empty secret");
    sealOne(ctx, secret, name, capabilityIds, destinations, parseExpiry(flags.expires ?? "90d"));
  },

  async migrate({ flags }) {
    const ctx = new Ctx(flags);
    const expiresAt = parseExpiry(flags.expires ?? "90d");
    let sealed = 0;
    const file = ctx.read();
    for (const k of KNOWN_CREDENTIALS) {
      const value = readEnvValue(ctx.envPath, k.env);
      if (!value) continue;
      if (file.entries.some((e) => e.name === k.name)) {
        console.log(`  ${k.env.padEnd(18)} skipped: "${k.name}" is already sealed (seal it again to rotate)`);
        continue;
      }
      sealOne(ctx, value, k.name, k.capabilityIds, k.destinations, expiresAt);
      sealed++;
    }
    if (!sealed) console.log("nothing to migrate");
    console.log(
      `\nCheck with pnpm vault verify, then delete the raw lines (${KNOWN_CREDENTIALS.map((k) => k.env).join(", ")}) from ${ctx.shown(ctx.envPath)}.` +
        "\nThe gateway uses the vault first and warns while raw keys are still set.",
    );
  },

  async list({ flags }) {
    const ctx = new Ctx(flags);
    const f = ctx.read();
    console.log(`vault ${ctx.shown(ctx.filePath)}  key id ${f.keyId.slice(0, 12)}  (ML-KEM-1024 + X25519)`);
    if (!f.entries.length) console.log("  (empty)");
    for (const e of [...f.entries].sort((a, b) => a.name.localeCompare(b.name))) printScope(e);
    const retired = Object.entries(f.retired);
    if (retired.length) console.log(`retired: ${retired.map(([n, v]) => `${n} v${v} and older`).join(", ")}`);
  },

  async verify({ flags }) {
    const ctx = new Ctx(flags);
    const { vault, refused } = Vault.unlock(ctx.read(), ctx.key());
    const now = Math.floor(Date.now() / 1000);
    for (const s of vault.list()) console.log(`  ${s.name.padEnd(12)} v${s.version}  ${s.expiresAt > now ? "opens" : "EXPIRED"}`);
    for (const r of refused) console.log(`  refused: ${r}`);
    console.log(`${vault.list().length} credential(s) open with VAULT_KEY`);
  },

  async remove({ positional, flags }) {
    const [name] = positional;
    if (!name) throw new Error("Use: pnpm vault remove <name>");
    const ctx = new Ctx(flags);
    ctx.write(removeEntry(ctx.read(), name));
    console.log(`removed "${name}"; its versions are retired`);
  },
};

const [cmd = "list", ...rest] = process.argv.slice(2);
const command = commands[cmd];
if (!command) {
  console.error("Use: pnpm vault init | seal <name> --capabilities a,b --destinations h1,h2 [--expires 90d] [--from-env VAR] | migrate | list | verify | remove <name>");
  process.exit(1);
}
command(parseArgs(rest)).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
