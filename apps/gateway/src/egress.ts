/**
 * Egress and SSRF guard. Every outbound request the gateway makes on a capability's behalf
 * goes through guardedFetch(capability, url, init), which:
 *
 *  - allows https only, on the default port, with no credentials in the URL;
 *  - requires the host to be in the capability's allowedDestinations (exact match);
 *  - refuses IP-literal hosts;
 *  - resolves DNS itself and refuses private, loopback, link-local, CGNAT, cloud metadata
 *    (169.254.169.254, fd00:ec2::254), ULA, multicast and other special addresses, checking
 *    EVERY address in the answer, then connects to the address it checked (pinned), so a
 *    second DNS answer cannot redirect the connection (DNS rebinding);
 *  - follows redirects itself, at most a few, and never to another host or off https;
 *  - caps the response size (decoded bytes) and enforces an overall timeout.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/** What the guard needs to know about a capability (a subset of its manifest). */
export interface EgressCapability {
  id: string;
  /** Hostnames this capability may reach. */
  allowedDestinations: string[];
}

export type EgressDenyCode =
  | "bad-url"
  | "scheme"
  | "port"
  | "userinfo"
  | "host-not-allowed"
  | "ip-literal"
  | "dns"
  | "private-address"
  | "redirect-off-host"
  | "too-many-redirects"
  | "too-large"
  | "timeout";

export class EgressDeniedError extends Error {
  constructor(
    readonly code: EgressDenyCode,
    message: string,
  ) {
    super(`egress blocked: ${message}`);
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** DNS resolution: every address the name resolves to. */
export type LookupFn = (hostname: string) => Promise<ResolvedAddress[]>;

export interface TransportInit {
  method: string;
  headers: Headers;
  body?: Uint8Array;
  signal: AbortSignal;
}

/** One HTTP exchange with the connection pinned to `pin`. Redirects are NOT followed here. */
export type Transport = (url: URL, init: TransportInit, pin: ResolvedAddress) => Promise<Response>;

export interface EgressOptions {
  lookup?: LookupFn;
  transport?: Transport;
  /** Largest decoded response body, bytes. Default 5 MB. */
  maxBytes?: number;
  /** Whole exchange including redirects and the body, ms. Default 30 s. */
  timeoutMs?: number;
  /** Default 3. */
  maxRedirects?: number;
}

export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 30_000;

// ---------- address classification ----------

function parseIPv4(ip: string): number[] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const bytes = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return bytes.every((b) => b >= 0 && b <= 255) ? bytes : undefined;
}

/** 16 bytes of an IPv6 address (handles "::" and a trailing dotted quad). */
function parseIPv6(ip: string): number[] | undefined {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  let tail: number[] = [];
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) {
    const v4 = parseIPv4(dotted[2]!);
    if (!v4) return undefined;
    tail = v4;
    // "::ffff:" -> "::ffff", but "64:ff9b::" keeps its "::".
    s = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const toGroups = (h: string) => (h ? h.split(":") : []);
  const head = toGroups(halves[0]!);
  const back = halves.length === 2 ? toGroups(halves[1]!) : [];
  const groupsNeeded = 8 - tail.length / 2;
  const fill = halves.length === 2 ? groupsNeeded - head.length - back.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== groupsNeeded)) return undefined;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...back];
  if (groups.length !== groupsNeeded || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  const bytes: number[] = [];
  for (const g of groups) {
    const n = parseInt(g, 16);
    bytes.push(n >> 8, n & 0xff);
  }
  return [...bytes, ...tail];
}

const inV4 = (b: number[], base: [number, number, number, number], bits: number): boolean => {
  for (let i = 0; i < 4; i++) {
    const take = Math.max(0, Math.min(8, bits - i * 8));
    const mask = take === 0 ? 0 : (0xff << (8 - take)) & 0xff;
    if ((b[i]! & mask) !== (base[i]! & mask)) return false;
  }
  return true;
};

const V4_BLOCKED: Array<[[number, number, number, number], number, string]> = [
  [[169, 254, 169, 254], 32, "cloud metadata address"],
  [[0, 0, 0, 0], 8, "this-network address"],
  [[10, 0, 0, 0], 8, "private address"],
  [[100, 64, 0, 0], 10, "carrier-grade NAT address"],
  [[127, 0, 0, 0], 8, "loopback address"],
  [[169, 254, 0, 0], 16, "link-local address"],
  [[172, 16, 0, 0], 12, "private address"],
  [[192, 0, 0, 0], 24, "IETF protocol address"],
  [[192, 0, 2, 0], 24, "documentation address"],
  [[192, 88, 99, 0], 24, "6to4 relay address"],
  [[192, 168, 0, 0], 16, "private address"],
  [[198, 18, 0, 0], 15, "benchmarking address"],
  [[198, 51, 100, 0], 24, "documentation address"],
  [[203, 0, 113, 0], 24, "documentation address"],
  [[224, 0, 0, 0], 4, "multicast address"],
  [[240, 0, 0, 0], 4, "reserved address"],
];

function blockedV4(b: number[]): string | undefined {
  return V4_BLOCKED.find(([base, bits]) => inV4(b, base, bits))?.[2];
}

const prefix = (b: number[], bytes: number[], bits: number): boolean => {
  for (let i = 0; i * 8 < bits; i++) {
    const take = Math.min(8, bits - i * 8);
    const mask = (0xff << (8 - take)) & 0xff;
    if ((b[i]! & mask) !== ((bytes[i] ?? 0) & mask)) return false;
  }
  return true;
};

/**
 * Why an address must not be reached, or undefined when it is a public unicast address.
 * IPv6 forms that embed an IPv4 address (mapped, NAT64, 6to4) are judged by that address.
 */
export function blockedAddressReason(ip: string): string | undefined {
  const v4 = parseIPv4(ip);
  if (v4) return blockedV4(v4);
  const b = parseIPv6(ip);
  if (!b) return "unparsable address";
  if (b.every((x) => x === 0)) return "unspecified address";
  if (b.slice(0, 15).every((x) => x === 0) && b[15] === 1) return "loopback address";
  // fd00:ec2::254, the EC2 instance metadata service over IPv6.
  if (prefix(b, [0xfd, 0x00, 0x0e, 0xc2], 32) && b.slice(4, 14).every((x) => x === 0) && b[14] === 0x02 && b[15] === 0x54) return "cloud metadata address";
  if (prefix(b, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96)) return blockedV4(b.slice(12)); // ::ffff:a.b.c.d
  if (prefix(b, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 96)) return "IPv4-compatible address"; // ::a.b.c.d (deprecated)
  if (prefix(b, [0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], 96)) return blockedV4(b.slice(12)); // NAT64 well-known prefix
  if (prefix(b, [0, 0x64, 0xff, 0x9b, 0, 1], 48)) return "local NAT64 address";
  if (prefix(b, [0x01, 0x00, 0, 0, 0, 0, 0, 0], 64)) return "discard address";
  if (prefix(b, [0x20, 0x01, 0x0d, 0xb8], 32)) return "documentation address";
  if (prefix(b, [0x20, 0x01, 0, 0], 32)) return "Teredo address";
  if (prefix(b, [0x20, 0x02], 16)) return blockedV4(b.slice(2, 6)); // 6to4 embeds an IPv4 address
  if (prefix(b, [0xfc], 7)) return "unique local address";
  if (prefix(b, [0xfe, 0x80], 10)) return "link-local address";
  if (prefix(b, [0xfe, 0xc0], 10)) return "site-local address";
  if (prefix(b, [0xff], 8)) return "multicast address";
  return undefined;
}

// ---------- destination checks ----------

const hostOf = (u: URL) => u.hostname.toLowerCase().replace(/\.$/, "");

/** The checks that need no network: scheme, port, credentials, allowlist, IP literal. */
export function checkDestination(capability: EgressCapability, url: string | URL): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new EgressDeniedError("bad-url", "not a valid URL");
  }
  if (u.protocol !== "https:") throw new EgressDeniedError("scheme", `${u.protocol.replace(":", "")} is not allowed, only https`);
  if (u.username || u.password) throw new EgressDeniedError("userinfo", "credentials in the URL are not allowed");
  if (u.port && u.port !== "443") throw new EgressDeniedError("port", `port ${u.port} is not allowed`);
  const host = hostOf(u);
  if (isIP(host.replace(/^\[|\]$/g, ""))) throw new EgressDeniedError("ip-literal", `${host} is an IP address; capabilities reach named hosts only`);
  const allowed = capability.allowedDestinations.map((d) => d.toLowerCase().replace(/\.$/, ""));
  if (!allowed.includes(host)) throw new EgressDeniedError("host-not-allowed", `${host} is not an allowed destination of ${capability.id}`);
  return u;
}

const systemLookup: LookupFn = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));

/** Resolve and vet every address; returns the one to connect to. */
async function resolveSafe(host: string, lookup: LookupFn): Promise<ResolvedAddress> {
  let answers: ResolvedAddress[];
  try {
    answers = await lookup(host);
  } catch (e) {
    throw new EgressDeniedError("dns", `${host} does not resolve (${(e as Error).message})`);
  }
  if (!answers.length) throw new EgressDeniedError("dns", `${host} does not resolve`);
  for (const a of answers) {
    const why = blockedAddressReason(a.address);
    if (why) throw new EgressDeniedError("private-address", `${host} resolves to ${a.address}, a ${why}`);
  }
  return answers[0]!;
}

// ---------- the real transport: node:https pinned to the vetted address ----------

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/** HTTPS to `url`, but the TCP connection goes to `pin.address`; TLS still verifies `url`'s hostname. */
export const httpsTransport: Transport = (url, init, pin) =>
  new Promise<Response>((resolveResponse, reject) => {
    const headers: Record<string, string> = {};
    init.headers.forEach((v, k) => (headers[k] = v));
    headers["accept-encoding"] = "gzip, deflate, br";
    if (init.body) headers["content-length"] = String(init.body.byteLength);
    const req = httpsRequest(
      {
        protocol: "https:",
        hostname: url.hostname,
        servername: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: init.method,
        headers,
        agent: false,
        signal: init.signal,
        lookup: ((_h: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) =>
          opts?.all ? cb(null, [{ address: pin.address, family: pin.family }]) : cb(null, pin.address, pin.family)) as never,
      },
      (res) => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          for (const one of Array.isArray(v) ? v : [v]) h.append(k, one);
        }
        const encoding = (res.headers["content-encoding"] ?? "").toLowerCase();
        let stream: NodeJS.ReadableStream = res;
        if (encoding === "gzip" || encoding === "x-gzip") stream = res.pipe(createGunzip());
        else if (encoding === "deflate") stream = res.pipe(createInflate());
        else if (encoding === "br") stream = res.pipe(createBrotliDecompress());
        if (stream !== res) {
          h.delete("content-encoding");
          h.delete("content-length");
        }
        const status = res.statusCode ?? 502;
        const body = NULL_BODY.has(status) ? null : (Readable.toWeb(stream as Readable) as ReadableStream<Uint8Array>);
        if (body === null) res.resume();
        resolveResponse(new Response(body, { status, statusText: res.statusMessage ?? "", headers: h }));
      },
    );
    req.on("error", reject);
    if (init.body) req.write(init.body);
    req.end();
  });

// ---------- guardedFetch ----------

async function bodyBytes(body: RequestInit["body"]): Promise<Uint8Array | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  return new Uint8Array(await new Response(body as BodyInit).arrayBuffer());
}

async function readCapped(res: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new EgressDeniedError("too-large", `response of ${declared} bytes is over the ${maxBytes}-byte cap`);
  }
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const aborted = new Promise<never>((_, reject) => {
    const fail = () => reject(new EgressDeniedError("timeout", "the response took too long"));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
  aborted.catch(() => {});
  for (;;) {
    const { done, value } = await Promise.race([reader.read(), aborted]);
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new EgressDeniedError("too-large", `response is over the ${maxBytes}-byte cap`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** fetch, restricted to what `capability` may reach. Resolves to a fully buffered Response. */
export async function guardedFetch(
  capability: EgressCapability,
  url: string | URL,
  init: RequestInit = {},
  opts: EgressOptions = {},
): Promise<Response> {
  const lookup = opts.lookup ?? systemLookup;
  const transport = opts.transport ?? httpsTransport;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = opts.maxRedirects ?? 3;
  const deadline = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;

  let current = checkDestination(capability, url);
  const originHost = hostOf(current);
  let method = (init.method ?? "GET").toUpperCase();
  let body = await bodyBytes(init.body);
  const headers = new Headers(init.headers);

  try {
    for (let hop = 0; ; hop++) {
      const pin = await resolveSafe(hostOf(current), lookup);
      if (signal.aborted) throw new EgressDeniedError("timeout", "the request took too long");
      const res = await transport(current, { method, headers, body, signal }, pin);
      const location = res.headers.get("location");
      if (REDIRECTS.has(res.status) && location) {
        await res.body?.cancel().catch(() => {});
        if (hop >= maxRedirects) throw new EgressDeniedError("too-many-redirects", `more than ${maxRedirects} redirects`);
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new EgressDeniedError("bad-url", "redirect to an invalid URL");
        }
        if (hostOf(next) !== originHost) throw new EgressDeniedError("redirect-off-host", `redirect from ${originHost} to ${hostOf(next)} refused`);
        current = checkDestination(capability, next);
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
          headers.delete("content-type");
        }
        continue;
      }
      const bytes = await readCapped(res, maxBytes, signal);
      return new Response(NULL_BODY.has(res.status) ? null : bytes, { status: res.status, statusText: res.statusText, headers: res.headers });
    }
  } catch (e) {
    if (e instanceof EgressDeniedError) throw e;
    if (deadline.aborted) throw new EgressDeniedError("timeout", "the request took too long");
    throw e;
  }
}

/** A fetch-shaped function bound to one capability, for code and SDKs that take a `fetch`. */
export function guardedFetcher(capability: EgressCapability, opts: EgressOptions = {}): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    if (input instanceof Request) {
      return guardedFetch(capability, input.url, { method: input.method, headers: input.headers, body: input.body, signal: input.signal, ...init }, opts);
    }
    return guardedFetch(capability, input, init, opts);
  }) as typeof fetch;
}
