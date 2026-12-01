/**
 * A small key-value and blob store for task state, with no database.
 *
 *   - FsStore: JSON and binary files under one directory (the local control API).
 *   - VercelBlobStore: Vercel Blob, used only when BLOB_READ_WRITE_TOKEN is set. Every value
 *     is encrypted with AES-256-GCM before upload, so the blob service only ever holds
 *     ciphertext; the key never leaves the function.
 *   - MemoryStore: tests.
 *
 * Keys are short paths such as "proposals/0xabc" (letters, digits, "/", "-", "_", ".").
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export interface Store {
  readonly kind: "fs" | "vercel-blob" | "memory";
  /** A JSON value, or undefined when the key does not exist. */
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  /** Write only if the key does not exist yet. False when it already did (a replay, a race). */
  putIfAbsent(key: string, value: unknown): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** Keys that start with `prefix`, sorted. */
  list(prefix: string): Promise<string[]>;
  getBlob(key: string): Promise<Uint8Array | undefined>;
  putBlob(key: string, bytes: Uint8Array): Promise<void>;
}

const KEY = /^[A-Za-z0-9_][A-Za-z0-9_.\-/]{0,199}$/;

/** Refuse keys that could escape the store or mean two things. */
export function checkKey(key: string): string {
  if (!KEY.test(key) || key.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`invalid store key "${key.slice(0, 60)}"`);
  }
  return key;
}

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const decode = <T>(bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as T;

/* --------------------------------- memory -------------------------------- */

export class MemoryStore implements Store {
  readonly kind = "memory" as const;
  private readonly data = new Map<string, Uint8Array>();
  async get<T>(key: string) {
    const v = this.data.get(`j:${checkKey(key)}`);
    return v ? decode<T>(v) : undefined;
  }
  async put(key: string, value: unknown) {
    this.data.set(`j:${checkKey(key)}`, encode(value));
  }
  async putIfAbsent(key: string, value: unknown) {
    if (this.data.has(`j:${checkKey(key)}`)) return false;
    await this.put(key, value);
    return true;
  }
  async delete(key: string) {
    this.data.delete(`j:${checkKey(key)}`);
    this.data.delete(`b:${key}`);
  }
  async list(prefix: string) {
    return [...this.data.keys()]
      .filter((k) => k.startsWith(`j:${prefix}`) || k.startsWith(`b:${prefix}`))
      .map((k) => k.slice(2))
      .sort();
  }
  async getBlob(key: string) {
    return this.data.get(`b:${checkKey(key)}`);
  }
  async putBlob(key: string, bytes: Uint8Array) {
    this.data.set(`b:${checkKey(key)}`, Uint8Array.from(bytes));
  }
}

/* ------------------------------- filesystem ------------------------------ */

/** Files under `dir`: "<key>.json" for values, "<key>.bin" for blobs. Writes are atomic. */
export class FsStore implements Store {
  readonly kind = "fs" as const;
  private readonly root: string;

  constructor(dir: string) {
    this.root = resolve(dir);
  }

  private path(key: string, ext: ".json" | ".bin"): string {
    const p = resolve(this.root, `${checkKey(key)}${ext}`);
    const rel = relative(this.root, p);
    if (rel.startsWith("..") || rel.startsWith(sep)) throw new Error("store key escapes the store");
    return p;
  }

  private write(path: string, bytes: Uint8Array, exclusive = false): boolean {
    mkdirSync(dirname(path), { recursive: true });
    if (exclusive) {
      try {
        writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw e;
      }
    }
    const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, bytes, { mode: 0o600 });
    renameSync(tmp, path);
    return true;
  }

  async get<T>(key: string) {
    const p = this.path(key, ".json");
    return existsSync(p) ? decode<T>(readFileSync(p)) : undefined;
  }
  async put(key: string, value: unknown) {
    this.write(this.path(key, ".json"), encode(value));
  }
  async putIfAbsent(key: string, value: unknown) {
    return this.write(this.path(key, ".json"), encode(value), true);
  }
  async delete(key: string) {
    rmSync(this.path(key, ".json"), { force: true });
    rmSync(this.path(key, ".bin"), { force: true });
  }
  async list(prefix: string) {
    const out: string[] = [];
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.(json|bin)$/.test(e.name)) out.push(relative(this.root, full).split(sep).join("/").replace(/\.(json|bin)$/, ""));
      }
    };
    walk(this.root);
    return [...new Set(out)].filter((k) => k.startsWith(prefix)).sort();
  }
  async getBlob(key: string) {
    const p = this.path(key, ".bin");
    return existsSync(p) ? new Uint8Array(readFileSync(p)) : undefined;
  }
  async putBlob(key: string, bytes: Uint8Array) {
    this.write(this.path(key, ".bin"), bytes);
  }
}

/* ------------------------------ encryption ------------------------------- */

const MAGIC = new TextEncoder().encode("QXS1");

/** AES-256-GCM: "QXS1" | 12-byte nonce | ciphertext | 16-byte tag. The key path is bound as AAD. */
export function seal(key: Uint8Array, path: string, plain: Uint8Array): Uint8Array {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(new TextEncoder().encode(path));
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, iv, body, c.getAuthTag()]);
}

export function open(key: Uint8Array, path: string, sealed: Uint8Array): Uint8Array {
  const b = Buffer.from(sealed);
  if (b.length < 4 + 12 + 16 || !b.subarray(0, 4).equals(Buffer.from(MAGIC))) throw new Error("not a sealed store value");
  const d = createDecipheriv("aes-256-gcm", key, b.subarray(4, 16));
  d.setAAD(new TextEncoder().encode(path));
  d.setAuthTag(b.subarray(b.length - 16));
  return new Uint8Array(Buffer.concat([d.update(b.subarray(16, b.length - 16)), d.final()]));
}

/** A 32-byte store key from any secret (hex, base64 or text), domain-separated. */
export function deriveStoreKey(secret: string | Uint8Array): Uint8Array {
  const ikm = typeof secret === "string" ? createHash("sha256").update(secret).digest() : secret;
  return new Uint8Array(hkdfSync("sha256", ikm, new Uint8Array(0), "qorax:store:v1", 32));
}

/* ------------------------------ vercel blob ------------------------------ */

/** The four Vercel Blob calls the store needs; tests pass a fake. */
export interface BlobApi {
  put(pathname: string, body: Uint8Array, opts: { overwrite: boolean }): Promise<void>;
  /** Bytes, or undefined when absent. */
  get(pathname: string): Promise<Uint8Array | undefined>;
  list(prefix: string): Promise<string[]>;
  del(pathname: string): Promise<void>;
}

/** Thrown by BlobApi.put when overwrite is false and the blob exists. */
export class BlobExistsError extends Error {}

/** The real Vercel Blob API, through the official SDK, loaded only when a token is configured. */
export function vercelBlobApi(token: string): BlobApi {
  const sdk = import("@vercel/blob");
  return {
    async put(pathname, body, { overwrite }) {
      const { put, BlobError } = await sdk;
      try {
        await put(pathname, Buffer.from(body), {
          access: "private",
          token,
          addRandomSuffix: false,
          allowOverwrite: overwrite,
          contentType: "application/octet-stream",
        });
      } catch (e) {
        if (!overwrite && e instanceof BlobError && /exist/i.test(e.message)) throw new BlobExistsError(pathname);
        throw e;
      }
    },
    async get(pathname) {
      const { get, BlobNotFoundError } = await sdk;
      try {
        const r = await get(pathname, { access: "private", token, useCache: false });
        if (!r || r.statusCode !== 200) return undefined;
        return new Uint8Array(await new Response(r.stream).arrayBuffer());
      } catch (e) {
        if (e instanceof BlobNotFoundError) return undefined;
        throw e;
      }
    },
    async list(prefix) {
      const { list } = await sdk;
      const out: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await list({ prefix, cursor, token, limit: 1000 });
        out.push(...page.blobs.map((b) => b.pathname));
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return out;
    },
    async del(pathname) {
      const { del } = await sdk;
      await del(pathname, { token });
    },
  };
}

/**
 * Vercel Blob with client-side encryption. Pathnames are "qorax/<key>.json|.bin"; values
 * are sealed with AES-256-GCM (key path as associated data) before they leave the process.
 */
export class VercelBlobStore implements Store {
  readonly kind = "vercel-blob" as const;
  constructor(
    private readonly api: BlobApi,
    private readonly key: Uint8Array,
  ) {
    if (key.length !== 32) throw new Error("the blob store needs a 32-byte encryption key");
  }

  private p(key: string, ext: ".json" | ".bin") {
    return `qorax/${checkKey(key)}${ext}`;
  }

  async get<T>(key: string) {
    const path = this.p(key, ".json");
    const raw = await this.api.get(path);
    return raw ? decode<T>(open(this.key, path, raw)) : undefined;
  }
  async put(key: string, value: unknown) {
    const path = this.p(key, ".json");
    await this.api.put(path, seal(this.key, path, encode(value)), { overwrite: true });
  }
  async putIfAbsent(key: string, value: unknown) {
    const path = this.p(key, ".json");
    try {
      await this.api.put(path, seal(this.key, path, encode(value)), { overwrite: false });
      return true;
    } catch (e) {
      if (e instanceof BlobExistsError) return false;
      throw e;
    }
  }
  async delete(key: string) {
    await this.api.del(this.p(key, ".json"));
    await this.api.del(this.p(key, ".bin"));
  }
  async list(prefix: string) {
    const names = await this.api.list(`qorax/${prefix}`);
    return [...new Set(names.map((n) => n.replace(/^qorax\//, "").replace(/\.(json|bin)$/, "")))].sort();
  }
  async getBlob(key: string) {
    const path = this.p(key, ".bin");
    const raw = await this.api.get(path);
    return raw ? open(this.key, path, raw) : undefined;
  }
  async putBlob(key: string, bytes: Uint8Array) {
    const path = this.p(key, ".bin");
    await this.api.put(path, seal(this.key, path, bytes), { overwrite: true });
  }
}

/* --------------------------------- choice -------------------------------- */

export interface StoreOptions {
  /** Directory for the filesystem store; omit where the filesystem is not durable (Vercel). */
  fsDir?: string;
  /**
   * Secret the blob encryption key is derived from when QORAX_STORE_KEY is not set
   * (the hosted backend passes one derived from its owner key).
   */
  secret?: string | Uint8Array;
  /** Tests inject a fake Blob API. */
  blobApi?: (token: string) => BlobApi;
}

/**
 * Vercel Blob when BLOB_READ_WRITE_TOKEN is set (encrypted), else the filesystem when a
 * directory is given, else none: callers fall back to the chain as the source of truth.
 */
export function storeFromEnv(env: NodeJS.ProcessEnv, o: StoreOptions = {}): Store | undefined {
  const token = env.BLOB_READ_WRITE_TOKEN?.trim();
  if (token) {
    const secret = env.QORAX_STORE_KEY?.trim() || o.secret;
    if (!secret) throw new Error("BLOB_READ_WRITE_TOKEN is set but there is no encryption key: set QORAX_STORE_KEY");
    return new VercelBlobStore((o.blobApi ?? vercelBlobApi)(token), deriveStoreKey(secret));
  }
  return o.fsDir ? new FsStore(o.fsDir) : undefined;
}
