/**
 * Strip credentials from anything the gateway returns to an agent: the configured
 * secrets wherever they appear, credential-named fields, and common key formats.
 */
const SECRET_FIELD = /^(authorization|proxy-authorization|api[-_]?key|x-api-key|cookie|set-cookie|password|secret|token)$/i;
const KEY_PATTERNS = [/sk-[A-Za-z0-9_-]{16,}/g, /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g];

export interface SanitizeResult<T> {
  value: T;
  redactions: number;
}

/** Removes secrets it holds itself (the vault's scrub): the redactor never sees their values. */
export type Scrubber = (text: string) => { text: string; count: number };

export function sanitize<T>(value: T, secrets: string[], scrubber?: Scrubber): SanitizeResult<T> {
  let redactions = 0;
  const live = secrets.filter((s) => s.length >= 8);

  const scrub = (s: string): string => {
    let out = s;
    if (scrubber) {
      const r = scrubber(out);
      redactions += r.count;
      out = r.text;
    }
    for (const secret of live) {
      if (out.includes(secret)) {
        redactions += out.split(secret).length - 1;
        out = out.split(secret).join("[REDACTED]");
      }
    }
    for (const re of KEY_PATTERNS) {
      out = out.replace(re, () => {
        redactions++;
        return "[REDACTED]";
      });
    }
    return out;
  };

  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return scrub(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, inner] of Object.entries(v)) {
        if (SECRET_FIELD.test(k)) {
          redactions++;
          continue;
        }
        out[k] = walk(inner);
      }
      return out;
    }
    return v;
  };

  return { value: walk(value) as T, redactions };
}

/**
 * Sanitize a model message for the agent, leaving thinking blocks byte-for-byte intact:
 * the API requires them passed back unchanged, and they never carry provider credentials.
 */
export function sanitizeModelMessage<T extends { content?: unknown }>(message: T, secrets: string[], scrubber?: Scrubber): SanitizeResult<T> {
  if (!Array.isArray(message.content)) return sanitize(message, secrets, scrubber);
  let redactions = 0;
  const content = message.content.map((block: { type?: string }) => {
    if (block?.type === "thinking" || block?.type === "redacted_thinking") return block;
    const r = sanitize(block, secrets, scrubber);
    redactions += r.redactions;
    return r.value;
  });
  const { content: _drop, ...rest } = message;
  const head = sanitize(rest, secrets, scrubber);
  return { value: { ...(head.value as object), content } as unknown as T, redactions: redactions + head.redactions };
}
