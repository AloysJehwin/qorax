/**
 * The credential vault. Provider secrets are stored sealed with QoreSeal (ML-KEM-1024 +
 * X25519 hybrid, AES-256-GCM), each with a scope: which capabilities may use it, which
 * hosts it may be sent to, and until when. The only way to use a secret is
 * `withCredential(capabilityId, destinationUrl, fn)`: the scope and expiry are checked,
 * an audit event is recorded (never the value), and the secret is passed to that one
 * broker call.
 *
 * What it protects: secrets at rest (the sealed file, a hosting provider's env store,
 * backups and logs only ever see ciphertext), and misuse inside the gateway (a key can
 * reach only its own hosts, for its own capabilities, before it expires). What it does
 * not: anyone holding VAULT_KEY and the sealed file can open every entry, and the
 * plaintexts live in the gateway process's memory while it runs.
 */
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import {
  envelopeFromText,
  envelopeToText,
  fromBase64Url,
  open,
  recipientOf,
  seal,
  sealKeysFromSeed,
  toBase64Url,
  type SealKeyPair,
} from "@qorechain/qoreseal";

export const VAULT_FORMAT = "qorax-vault/v1";
/** QoreSeal binds every key-encryption key to a (chainId, purpose) pair; the vault uses its own domain. */
export const SEAL_DOMAIN = "qorax-vault";
export const SEAL_PURPOSE = "provider-credential";
const AAD_PREFIX = `${VAULT_FORMAT}\n`;

/** Who may use a credential, where, and until when. Never contains the value. */
export interface CredentialScope {
  name: string;
  /** Starts at 1; a rotation seals version + 1 and retires the old one. */
  version: number;
  capabilityIds: string[];
  /** Hostnames the secret may be sent to (exact match, https only). */
  destinations: string[];
  /** Unix seconds. */
  expiresAt: number;
  /** Unix seconds. */
  createdAt: number;
}

export interface SealedEntry extends CredentialScope {
  /** `qoreseal:` text envelope; its AAD is the scope above, so editing the scope breaks it. */
  sealed: string;
}

/** The sealed file (VAULT_SEALED): public metadata plus one QoreSeal envelope per secret. */
export interface VaultFile {
  format: typeof VAULT_FORMAT;
  /** First 16 bytes of SHA-256 over the public keys: tells a wrong VAULT_KEY from a tampered entry. */
  keyId: string;
  /** Public keys, so `seal` can add entries without VAULT_KEY. Optional when only opening. */
  recipient?: { mlkem: string; x25519: string };
  /** Highest retired version per name: those versions and older are refused. */
  retired: Record<string, number>;
  entries: SealedEntry[];
}

export interface VaultAuditEvent {
  at: string;
  outcome: "released" | "denied";
  capabilityId: string;
  /** The destination host (no path or query). */
  destination: string;
  name?: string;
  version?: number;
  reason?: string;
}

/** A credential was refused: out of scope, expired, retired, unknown or ambiguous. */
export class VaultDeniedError extends Error {
  constructor(readonly reason: string) {
    super(`credential refused: ${reason}`);
  }
}

/** What the gateway needs from a vault. Kept narrow so a broker never sees the store. */
export interface CredentialBroker {
  withCredential<T>(capabilityId: string, destinationUrl: string | URL, fn: (secret: string) => Promise<T> | T): Promise<T>;
  /** True when an unexpired credential covers this capability and destination. Releases nothing. */
  covers(capabilityId: string, destinationUrl: string | URL): boolean;
  /** Replace every held secret in `text` with [REDACTED]. Feeds the gateway's redactor. */
  scrub(text: string): { text: string; count: number };
  list(): CredentialScope[];
  subscribe(fn: (e: VaultAuditEvent) => void): () => void;
}

// ---------- keys ----------

/** VAULT_KEY: the 32-byte QoreSeal seed, as 64 hex characters. */
export function newVaultKey(): string {
  return randomBytes(32).toString("hex");
}

export function vaultKeys(vaultKey: string): SealKeyPair {
  const k = vaultKey.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(k)) throw new Error("VAULT_KEY must be 64 hex characters (a 32-byte seed): create one with pnpm vault init");
  return sealKeysFromSeed(Uint8Array.from(Buffer.from(k, "hex")));
}

export function keyIdOf(keys: Pick<SealKeyPair, "mlkemPublicKey" | "x25519PublicKey">): string {
  return createHash("sha256").update(keys.mlkemPublicKey).update(keys.x25519PublicKey).digest("hex").slice(0, 32);
}

// ---------- scope helpers ----------

/** Lowercase hostnames only: no scheme, path, port or IP literal. */
export function normalizeDestination(d: string): string {
  const h = d.trim().toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(h)) {
    throw new Error(`destination "${d}" must be a hostname such as api.example.com (no scheme, path or port)`);
  }
  if (isIP(h)) throw new Error(`destination "${d}" is an IP address: use a hostname`);
  return h;
}

function normalizeScope(s: CredentialScope): CredentialScope {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(s.name)) throw new Error(`credential name "${s.name}" must be letters, digits, ".", "_" or "-"`);
  if (!Number.isSafeInteger(s.version) || s.version < 1) throw new Error("version must be a positive integer");
  if (!s.capabilityIds.length) throw new Error(`credential "${s.name}" needs at least one capability`);
  if (!s.destinations.length) throw new Error(`credential "${s.name}" needs at least one destination`);
  if (!Number.isSafeInteger(s.expiresAt) || !Number.isSafeInteger(s.createdAt)) throw new Error("expiresAt and createdAt are unix seconds");
  return {
    name: s.name,
    version: s.version,
    capabilityIds: [...new Set(s.capabilityIds.map((c) => c.trim()).filter(Boolean))].sort(),
    destinations: [...new Set(s.destinations.map(normalizeDestination))].sort(),
    expiresAt: s.expiresAt,
    createdAt: s.createdAt,
  };
}

/** The bytes the sealed secret is authenticated with: the whole scope, in a fixed order. */
function scopeAad(s: CredentialScope): Uint8Array {
  const n = normalizeScope(s);
  const canonical = JSON.stringify({
    capabilityIds: n.capabilityIds,
    createdAt: n.createdAt,
    destinations: n.destinations,
    expiresAt: n.expiresAt,
    name: n.name,
    version: n.version,
  });
  return new TextEncoder().encode(AAD_PREFIX + canonical);
}

const scopeOf = (e: CredentialScope): CredentialScope => ({
  name: e.name,
  version: e.version,
  capabilityIds: [...e.capabilityIds],
  destinations: [...e.destinations],
  expiresAt: e.expiresAt,
  createdAt: e.createdAt,
});

function destinationHost(url: string | URL): { host: string; https: boolean } {
  const u = new URL(url);
  return { host: u.hostname.toLowerCase().replace(/\.$/, ""), https: u.protocol === "https:" };
}

// ---------- the sealed file ----------

export function emptyVaultFile(vaultKey: string): VaultFile {
  const keys = vaultKeys(vaultKey);
  return {
    format: VAULT_FORMAT,
    keyId: keyIdOf(keys),
    recipient: { mlkem: toBase64Url(keys.mlkemPublicKey), x25519: toBase64Url(keys.x25519PublicKey) },
    retired: {},
    entries: [],
  };
}

export function parseVaultFile(text: string): VaultFile {
  let f: VaultFile;
  try {
    f = JSON.parse(text) as VaultFile;
  } catch {
    throw new Error("the vault is not valid JSON");
  }
  if (f?.format !== VAULT_FORMAT || typeof f.keyId !== "string" || !Array.isArray(f.entries)) throw new Error(`not a ${VAULT_FORMAT} file`);
  f.retired ??= {};
  return f;
}

/**
 * Seal a secret into the file. A name already present is ROTATED: the new secret gets the
 * next version, the old entry is deleted from the file and its version retired, so it is
 * refused even if an old copy of the entry is put back. Needs only the public keys.
 */
export function sealEntry(
  file: VaultFile,
  secret: string,
  scope: { name: string; capabilityIds: string[]; destinations: string[]; expiresAt: number },
  now = Math.floor(Date.now() / 1000),
): { file: VaultFile; entry: CredentialScope; rotatedFrom?: number } {
  if (!file.recipient) throw new Error("this vault copy has no public keys; seal into the original file");
  if (!secret) throw new Error("empty secret");
  if (scope.expiresAt <= now) throw new Error("expiry must be in the future");
  const recipient = recipientOf({ mlkemPublicKey: fromBase64Url(file.recipient.mlkem), x25519PublicKey: fromBase64Url(file.recipient.x25519) });
  if (keyIdOf(recipient as SealKeyPair) !== file.keyId) throw new Error("the vault's public keys do not match its keyId");

  const previous = file.entries.filter((e) => e.name === scope.name);
  const highest = Math.max(0, file.retired[scope.name] ?? 0, ...previous.map((e) => e.version));
  const s = normalizeScope({ ...scope, version: highest + 1, createdAt: now });
  const sealed = envelopeToText(
    seal({ chainId: SEAL_DOMAIN, purpose: SEAL_PURPOSE, recipients: [recipient], plaintext: new TextEncoder().encode(secret), aad: scopeAad(s) }),
  );
  const retired = { ...file.retired };
  if (previous.length) retired[scope.name] = highest;
  return {
    file: { ...file, retired, entries: [...file.entries.filter((e) => e.name !== scope.name), { ...s, sealed }] },
    entry: s,
    ...(previous.length ? { rotatedFrom: highest } : {}),
  };
}

export function removeEntry(file: VaultFile, name: string): VaultFile {
  const gone = file.entries.filter((e) => e.name === name);
  if (!gone.length) throw new Error(`no credential named "${name}"`);
  const highest = Math.max(file.retired[name] ?? 0, ...gone.map((e) => e.version));
  return { ...file, retired: { ...file.retired, [name]: highest }, entries: file.entries.filter((e) => e.name !== name) };
}

// ---------- the runtime vault ----------

interface Held {
  scope: CredentialScope;
  secret: string;
  source: "sealed" | "env";
}

export interface VaultOptions {
  now?: () => number;
}

export class Vault implements CredentialBroker {
  readonly #held = new Map<string, Held>();
  /** name -> highest version that may never be used again. */
  readonly #retired = new Map<string, number>();
  /** Secrets replaced in this process: still scrubbed from responses, never released. */
  readonly #scrubOnly: string[] = [];
  readonly #listeners = new Set<(e: VaultAuditEvent) => void>();
  readonly #audit: VaultAuditEvent[] = [];
  readonly #now: () => number;

  constructor(opts: VaultOptions = {}) {
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * Open every entry of a sealed file with VAULT_KEY. A wrong key, or an entry whose scope
   * was edited, fails loudly; entries of retired versions are refused and reported.
   */
  static unlock(file: VaultFile, vaultKey: string, opts: VaultOptions = {}): { vault: Vault; refused: string[] } {
    const keys = vaultKeys(vaultKey);
    if (keyIdOf(keys) !== file.keyId) throw new Error("VAULT_KEY does not match this vault (different keyId)");
    const vault = new Vault(opts);
    for (const [name, v] of Object.entries(file.retired ?? {})) vault.#retire(name, v);
    const refused: string[] = [];
    // Highest version first, so an older duplicate is refused as superseded.
    for (const e of [...file.entries].sort((a, b) => b.version - a.version)) {
      let plaintext: Uint8Array;
      try {
        plaintext = open({ chainId: SEAL_DOMAIN, purpose: SEAL_PURPOSE, envelope: envelopeFromText(e.sealed), keys, aad: scopeAad(e) });
      } catch {
        throw new Error(`vault entry "${e.name}" v${e.version} does not open: its scope or ciphertext was altered`);
      }
      try {
        vault.add(scopeOf(e), new TextDecoder().decode(plaintext), "sealed");
      } catch (err) {
        refused.push(err instanceof VaultDeniedError ? err.reason : (err as Error).message);
      }
    }
    return { vault, refused };
  }

  /** A vault built from plain values (the raw env fallback, tests). */
  static fromPlain(entries: Array<Omit<CredentialScope, "createdAt" | "version"> & { secret: string; version?: number }>, opts: VaultOptions = {}): Vault {
    const vault = new Vault(opts);
    for (const e of entries) vault.add({ ...e, version: e.version ?? 1, createdAt: vault.#now() }, e.secret, "env");
    return vault;
  }

  /** Hold a credential. Refuses a version that is retired or not newer than the one held. */
  add(scope: CredentialScope, secret: string, source: Held["source"] = "sealed"): void {
    const s = normalizeScope(scope);
    const retired = this.#retired.get(s.name) ?? 0;
    if (s.version <= retired) throw new VaultDeniedError(`"${s.name}" v${s.version} was replaced (v${retired} and older are retired)`);
    const current = this.#held.get(s.name);
    if (current && s.version <= current.scope.version) {
      throw new VaultDeniedError(`"${s.name}" v${s.version} is superseded by v${current.scope.version}`);
    }
    if (current) {
      this.#retire(s.name, current.scope.version);
      this.#scrubOnly.push(current.secret);
    }
    this.#held.set(s.name, { scope: s, secret, source });
  }

  /** Rotate in place: the next version replaces the current one, which is refused from now on. */
  rotate(name: string, secret: string, changes: Partial<Pick<CredentialScope, "capabilityIds" | "destinations" | "expiresAt">> = {}): CredentialScope {
    const current = this.#held.get(name);
    if (!current) throw new VaultDeniedError(`no credential named "${name}"`);
    const next = { ...current.scope, ...changes, version: current.scope.version + 1, createdAt: this.#now() };
    this.add(next, secret, current.source);
    return scopeOf(next);
  }

  #retire(name: string, version: number): void {
    this.#retired.set(name, Math.max(version, this.#retired.get(name) ?? 0));
  }

  #matches(capabilityId: string, host: string): Held[] {
    return [...this.#held.values()].filter((h) => h.scope.capabilityIds.includes(capabilityId) && h.scope.destinations.includes(host));
  }

  covers(capabilityId: string, destinationUrl: string | URL): boolean {
    const { host, https } = destinationHost(destinationUrl);
    return https && this.#matches(capabilityId, host).some((h) => h.scope.expiresAt > this.#now());
  }

  /** True when some unexpired credential is scoped to this capability (any destination). */
  coversCapability(capabilityId: string): boolean {
    return [...this.#held.values()].some((h) => h.scope.capabilityIds.includes(capabilityId) && h.scope.expiresAt > this.#now());
  }

  /** Where each credential came from: "sealed" (the vault file) or "env" (raw fallback). */
  sources(): Record<string, Held["source"]> {
    return Object.fromEntries([...this.#held.entries()].map(([k, h]) => [k, h.source]));
  }

  async withCredential<T>(capabilityId: string, destinationUrl: string | URL, fn: (secret: string) => Promise<T> | T): Promise<T> {
    let dest: { host: string; https: boolean };
    try {
      dest = destinationHost(destinationUrl);
    } catch {
      throw this.#denied(capabilityId, "", "invalid destination URL");
    }
    const { host, https } = dest;
    if (!https) throw this.#denied(capabilityId, host, "destination is not https");
    const found = this.#matches(capabilityId, host);
    if (found.length === 0) throw this.#denied(capabilityId, host, `no credential is scoped to ${capabilityId} at ${host}`);
    if (found.length > 1) throw this.#denied(capabilityId, host, `${found.length} credentials match ${capabilityId} at ${host}; scopes must not overlap`);
    const h = found[0]!;
    if (h.scope.expiresAt <= this.#now()) throw this.#denied(capabilityId, host, `"${h.scope.name}" v${h.scope.version} expired`, h.scope);
    if (h.scope.version <= (this.#retired.get(h.scope.name) ?? 0)) throw this.#denied(capabilityId, host, `"${h.scope.name}" v${h.scope.version} is retired`, h.scope);
    this.#emit({ outcome: "released", capabilityId, destination: host, name: h.scope.name, version: h.scope.version });
    return fn(h.secret);
  }

  scrub(text: string): { text: string; count: number } {
    let out = text;
    let count = 0;
    for (const secret of [...[...this.#held.values()].map((h) => h.secret), ...this.#scrubOnly]) {
      if (secret.length < 8 || !out.includes(secret)) continue;
      const parts = out.split(secret);
      count += parts.length - 1;
      out = parts.join("[REDACTED]");
    }
    return { text: out, count };
  }

  list(): CredentialScope[] {
    return [...this.#held.values()].map((h) => scopeOf(h.scope)).sort((a, b) => a.name.localeCompare(b.name));
  }

  subscribe(fn: (e: VaultAuditEvent) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /** The vault's own audit trail (newest last). Values never appear in it. */
  auditTrail(): VaultAuditEvent[] {
    return [...this.#audit];
  }

  #denied(capabilityId: string, host: string, reason: string, scope?: CredentialScope): VaultDeniedError {
    this.#emit({ outcome: "denied", capabilityId, destination: host, reason, ...(scope ? { name: scope.name, version: scope.version } : {}) });
    return new VaultDeniedError(reason);
  }

  #emit(e: Omit<VaultAuditEvent, "at">): void {
    const event: VaultAuditEvent = { at: new Date().toISOString(), ...e };
    this.#audit.push(event);
    if (this.#audit.length > 500) this.#audit.shift();
    for (const fn of this.#listeners) fn(event);
  }
}

// ---------- loading VAULT_SEALED ----------

/**
 * VAULT_SEALED is a file path (relative to `baseDir`), the file's JSON, or base64 of it.
 * `readFile` is injected so the library needs no filesystem access of its own.
 */
export function readVaultSealed(value: string, readFile: (path: string) => string | undefined): VaultFile {
  const v = value.trim();
  const fromFile = readFile(v);
  if (fromFile !== undefined) return parseVaultFile(fromFile);
  if (v.startsWith("{")) return parseVaultFile(v);
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) {
    const text = Buffer.from(v, "base64").toString("utf8");
    if (text.trimStart().startsWith("{")) return parseVaultFile(text);
  }
  throw new Error("VAULT_SEALED is neither a readable file nor a base64 vault");
}
