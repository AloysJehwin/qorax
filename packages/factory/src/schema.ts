/**
 * A small JSON Schema subset, enough to type a generated tool's input and output and to
 * check both at the gateway: type, properties, required, additionalProperties (boolean),
 * items, enum, minimum, maximum, minLength, maxLength, minItems, maxItems. Anything else
 * in a schema is refused, so a schema can't claim a check that isn't enforced.
 */

export type JsonType = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";

export interface JsonSchema {
  type?: JsonType | JsonType[];
  title?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  default?: unknown;
}

const KEYWORDS = new Set([
  "type", "title", "description", "properties", "required", "additionalProperties", "items", "enum",
  "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "default",
]);
const TYPES = new Set<JsonType>(["object", "array", "string", "number", "integer", "boolean", "null"]);
export const MAX_SCHEMA_BYTES = 8 * 1024;
const MAX_DEPTH = 8;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Problems with a schema itself (empty when it is a supported, bounded schema). */
export function schemaProblems(schema: unknown, path = "$", depth = 0): string[] {
  if (!isObj(schema)) return [`${path}: a schema must be an object`];
  if (depth > MAX_DEPTH) return [`${path}: nested deeper than ${MAX_DEPTH}`];
  const p: string[] = [];
  if (depth === 0 && JSON.stringify(schema).length > MAX_SCHEMA_BYTES) p.push(`${path}: larger than ${MAX_SCHEMA_BYTES} bytes`);
  for (const k of Object.keys(schema)) if (!KEYWORDS.has(k)) p.push(`${path}: unsupported keyword "${k}"`);
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  for (const t of types) if (!TYPES.has(t as JsonType)) p.push(`${path}: unknown type "${String(t)}"`);
  if (schema.properties !== undefined) {
    if (!isObj(schema.properties)) p.push(`${path}.properties must be an object`);
    else for (const [k, v] of Object.entries(schema.properties)) p.push(...schemaProblems(v, `${path}.${k}`, depth + 1));
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((r) => typeof r !== "string"))) {
    p.push(`${path}.required must be a list of names`);
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") p.push(`${path}.additionalProperties must be true or false`);
  if (schema.items !== undefined) p.push(...schemaProblems(schema.items, `${path}[]`, depth + 1));
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) p.push(`${path}.enum must be a non-empty list`);
  for (const k of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"] as const) {
    if (schema[k] !== undefined && (typeof schema[k] !== "number" || !Number.isFinite(schema[k]))) p.push(`${path}.${k} must be a number`);
  }
  return p;
}

const typeOf = (v: unknown): JsonType =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : (typeof v as JsonType);

const deepEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Where `value` breaks `schema` (empty when it conforms). At most 20 problems. */
export function validate(schema: JsonSchema, value: unknown, path = "$", out: string[] = []): string[] {
  if (out.length >= 20) return out;
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = typeOf(value);
    const ok = allowed.includes(actual) || (actual === "integer" && allowed.includes("number"));
    if (!ok) {
      out.push(`${path}: expected ${allowed.join(" or ")}, got ${actual}`);
      return out;
    }
  }
  if (typeof value === "number" && !Number.isFinite(value)) out.push(`${path}: not a finite number`);
  if (schema.enum && !schema.enum.some((e) => deepEqual(e, value))) out.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) out.push(`${path}: below the minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) out.push(`${path}: above the maximum ${schema.maximum}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) out.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push(`${path}: longer than ${schema.maxLength}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) out.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) out.push(`${path}: more than ${schema.maxItems} items`);
    if (schema.items) value.forEach((v, i) => validate(schema.items!, v, `${path}[${i}]`, out));
  }
  if (isObj(value)) {
    for (const r of schema.required ?? []) if (!(r in value)) out.push(`${path}.${r}: required`);
    for (const [k, v] of Object.entries(value)) {
      const sub = schema.properties?.[k];
      if (sub) validate(sub, v, `${path}.${k}`, out);
      else if (schema.additionalProperties === false) out.push(`${path}.${k}: not allowed`);
    }
  }
  return out;
}

/** Deep "contains": every key in `expected` is in `actual` with an equal value (numbers within 1e-6). */
export function containsExpected(actual: unknown, expected: unknown, path = "$"): string | undefined {
  if (typeof expected === "number" && typeof actual === "number") {
    return Math.abs(actual - expected) <= 1e-6 * Math.max(1, Math.abs(expected)) ? undefined : `${path}: expected ${expected}, got ${actual}`;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${path}: expected a list`;
    if (actual.length !== expected.length) return `${path}: expected ${expected.length} items, got ${actual.length}`;
    for (let i = 0; i < expected.length; i++) {
      const p = containsExpected(actual[i], expected[i], `${path}[${i}]`);
      if (p) return p;
    }
    return undefined;
  }
  if (isObj(expected)) {
    if (!isObj(actual)) return `${path}: expected an object`;
    for (const [k, v] of Object.entries(expected)) {
      if (!(k in actual)) return `${path}.${k}: missing`;
      const p = containsExpected(actual[k], v, `${path}.${k}`);
      if (p) return p;
    }
    return undefined;
  }
  return deepEqual(actual, expected) ? undefined : `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}
