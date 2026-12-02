/**
 * A small JSON client for the owner's backend (the local control API or the hosted function).
 * Pure: no `window`, no React, so the fetchers and mappers run under `node --test` with fixtures.
 *
 * An endpoint that answers 404, or a backend that does not answer at all, throws
 * `BackendMissing`. The screens show that as "backend not reachable" (useLoadable maps it to
 * an awaiting state with this message), never as invented data.
 */

export class BackendMissing extends Error {
  constructor(
    readonly path: string,
    readonly status: number | "unreachable",
    message?: string,
  ) {
    super(
      message ??
        (status === "unreachable"
          ? `Backend not reachable: ${path} did not answer.`
          : `Backend not reachable: ${path} answered ${status} (not deployed on this backend yet).`),
    );
  }
}

export class BackendError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface BackendOptions {
  /** Origin of the control API, e.g. "http://127.0.0.1:8788" or "" for same-origin. */
  base: string;
  fetch?: typeof fetch;
  /** The hosted console's access code, sent on writes. */
  accessCode?: () => string;
}

export interface Backend {
  base: string;
  get<T>(path: string, signal?: AbortSignal): Promise<T>;
  post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T>;
  /** POST and read the answer as newline-delimited JSON, one call per object. */
  stream(path: string, body: unknown, onObject: (o: unknown) => void, signal?: AbortSignal): Promise<void>;
}

const reasonOf = (body: unknown, status: number): string => {
  const b = body as { reason?: unknown; error?: unknown; message?: unknown } | null;
  const r = b?.reason ?? b?.error ?? b?.message;
  return typeof r === "string" && r ? r : `HTTP ${status}`;
};

export function backend(o: BackendOptions): Backend {
  const f = o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const base = o.base.replace(/\/+$/, "");
  const headers = (write: boolean): Record<string, string> => {
    const code = write ? (o.accessCode?.() ?? "") : "";
    return write ? { "content-type": "application/json", ...(code ? { "x-qorax-access": code } : {}) } : {};
  };

  async function send(path: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await f(`${base}${path}`, init);
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      throw new BackendMissing(path, "unreachable");
    }
    if (res.status === 404) {
      const body = (await res.json().catch(() => null)) as unknown;
      // A 404 that names an unknown record (an exit not batched yet) is not a missing endpoint.
      const reason = reasonOf(body, 404);
      if (/^unknown /i.test(reason)) throw new BackendError(path, 404, reason);
      throw new BackendMissing(path, 404);
    }
    return res;
  }

  async function json<T>(path: string, res: Response): Promise<T> {
    const body = (await res.json().catch(() => ({}))) as T & { ok?: boolean };
    if (!res.ok || (body as { ok?: boolean }).ok === false) throw new BackendError(path, res.status, reasonOf(body, res.status));
    return body;
  }

  return {
    base,
    async get<T>(path: string, signal?: AbortSignal) {
      return json<T>(path, await send(path, { signal: signal ?? null }));
    },
    async post<T>(path: string, body: unknown, signal?: AbortSignal) {
      return json<T>(path, await send(path, { method: "POST", headers: headers(true), body: JSON.stringify(body), signal: signal ?? null }));
    },
    async stream(path, body, onObject, signal) {
      const res = await send(path, { method: "POST", headers: headers(true), body: JSON.stringify(body), signal: signal ?? null });
      if (!res.ok || !res.body) {
        // A refusal (bad input, wrong access code) is plain JSON.
        const b = (await res.json().catch(() => ({}))) as unknown;
        throw new BackendError(path, res.status, reasonOf(b, res.status));
      }
      // NDJSON (application/x-ndjson); a one-line JSON answer parses the same way.
      const split = ndjsonSplitter();
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const obj of split.push(value)) onObject(obj);
      }
      for (const obj of split.flush()) onObject(obj);
    },
  };
}

/** Splits a text stream into JSON objects, one per line; a line cut across chunks waits for its end. */
export function ndjsonSplitter() {
  let pending = "";
  const parse = (lines: string[]) => {
    const out: unknown[] = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        out.push(JSON.parse(t));
      } catch {
        out.push({ type: "error", at: Date.now(), error: `unreadable line from the backend: ${t.slice(0, 120)}` });
      }
    }
    return out;
  };
  return {
    push(chunk: string): unknown[] {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      return parse(lines);
    },
    flush(): unknown[] {
      const rest = pending;
      pending = "";
      return parse([rest]);
    },
  };
}
