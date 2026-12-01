/**
 * Automated checks on a bundle before a human sees it (blueprint 12, step 5):
 *
 *   imports       dependency and import allowlist (standard-library modules only)
 *   static-scan   no exec/eval, subprocess, sockets, file escapes, environment access, introspection
 *   destinations  every network destination in the code is in the manifest (pure compute: none)
 *   permissions   the tool asks only for compute.pure
 *   secrets       no embedded keys, tokens or private keys
 *   schemas       input/output schemas are supported and bounded; test inputs match them
 *   sizes         code, tests and bundle within limits (the bundle fits on chain)
 *   tests         the generated tests pass in the quarantine sandbox (quarantine.ts)
 *
 * These are guardrails, not the security boundary: a scan can't prove arbitrary code safe.
 * The boundary is the sandbox (no network, no secrets, fresh environment, capped output),
 * which also re-checks the code with Python's own parser before running it.
 */
import { bundleBytes, MAX_BUNDLE_BYTES } from "./bundle.ts";
import { schemaProblems, validate, type JsonSchema } from "./schema.ts";
import { PURE_COMPUTE_PERMISSION, type Bundle, type CheckResult, type QuarantineReport, type ToolBundle, type WorkflowBundle } from "./types.ts";

/** Modules a generated tool may import: pure standard-library computation only. */
export const TOOL_ALLOWED_IMPORTS = [
  "math", "statistics", "decimal", "fractions", "collections", "itertools", "functools", "operator",
  "re", "json", "string", "datetime", "typing", "dataclasses", "bisect", "heapq", "textwrap", "calendar",
];

/** Builtins a generated tool may not call. The sandbox harness removes them as well. */
export const BLOCKED_CALLS = [
  "eval", "exec", "compile", "__import__", "open", "input", "globals", "locals", "vars",
  "getattr", "setattr", "delattr", "breakpoint", "memoryview", "help", "exit", "quit",
];

export const MAX_CODE_BYTES = 20 * 1024;
export const MAX_TESTS = 20;
const MIN_TESTS = 2;

interface Rule {
  category: string;
  re: RegExp;
  why: string;
}

/** What the scan looks for, by category. Matched on the code as written (comments included). */
const SCAN_RULES: Rule[] = [
  // A bare call: eval(...), open(...). Not a method such as re.compile(...).
  { category: "exec/eval", re: new RegExp(`(?<![.\\w])(${BLOCKED_CALLS.join("|")})\\s*\\(`), why: "dynamic code or builtin escape" },
  { category: "exec/eval", re: /__builtins__|__globals__|__subclasses__|__class__|__bases__|__mro__|__code__|__dict__|__getattribute__|__loader__|__spec__/, why: "introspection escape" },
  { category: "exec/eval", re: /\.\s*_[A-Za-z_]/, why: "access to a private or dunder attribute" },
  { category: "subprocess", re: /\b(subprocess|pty|multiprocessing|threading)\s*\.|\bPopen\s*\(|\bos\s*\.\s*(system|popen|exec\w*|spawn\w*|fork|kill)\b/, why: "starting processes" },
  { category: "sockets", re: /\b(socket|urllib|httplib|requests|httpx|aiohttp|ssl|ftplib|smtplib|telnetlib|asyncio|websockets?)\s*\.|\bhttp\s*\.\s*client\b/, why: "network access" },
  { category: "file escapes", re: /\b(pathlib|shutil|tempfile|glob|fileinput)\s*\.|\b(io\s*\.\s*open|os\s*\.\s*(path|listdir|remove|unlink|walk|scandir|chdir|mkdir|rename))\b/, why: "filesystem access" },
  { category: "file escapes", re: /\.\.\/|["'`]\/(etc|proc|dev|sys|in|out|tmp|root|home|var|usr|Users)\b/, why: "absolute or parent paths" },
  { category: "env access", re: /\b(environ|getenv|putenv|unsetenv)\b|\bsys\s*\.\s*(argv|modules|path|stdin)\b|\bos\s*\.\s*getcwd\b|\b(ctypes|importlib|pickle|marshal|inspect|gc|resource|builtins)\s*\./, why: "environment or interpreter internals" },
];

/** Hosts, URLs and IP addresses in code: each is a network destination the manifest must name. */
const DESTINATION_RES = [
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`)]+/gi, // any URL with a scheme
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/g, // IPv4
  /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|dev|cloud|internal)\b/gi, // hostnames
];

const SECRET_RES: [string, RegExp][] = [
  ["Anthropic key", /sk-ant-[A-Za-z0-9_-]{8,}/],
  ["API key prefix", /\b(sk|pk|rk|tvly)-[A-Za-z0-9_-]{16,}/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["32-byte hex secret", /\b(0x)?[0-9a-fA-F]{64}\b/],
  ["bearer token", /\bBearer\s+[A-Za-z0-9._-]{20,}/],
  ["long base64 blob", /[A-Za-z0-9+/]{48,}={0,2}/],
];

const check = (id: string, label: string, problems: string[], okDetail: string): CheckResult => ({
  id,
  label,
  ok: problems.length === 0,
  detail: problems.length ? problems.slice(0, 8).join("; ") + (problems.length > 8 ? ` (+${problems.length - 8} more)` : "") : okDetail,
});

/** Python modules a piece of code imports, by line. */
export function importsOf(code: string): { module: string; line: number }[] {
  const out: { module: string; line: number }[] = [];
  code.split("\n").forEach((text, i) => {
    const from = /^\s*from\s+([\w.]+)\s+import\b/.exec(text);
    const imp = /^\s*import\s+(.+)$/.exec(text);
    const mods = from ? [from[1]!] : imp ? imp[1]!.split(",").map((m) => m.trim().split(/\s+/)[0]!) : [];
    for (const m of mods) out.push({ module: m, line: i + 1 });
    if (/^\s*from\s+\./.test(text)) out.push({ module: text.trim(), line: i + 1 });
  });
  return out;
}

export function scanCode(code: string): { category: string; line: number; text: string; why: string }[] {
  const hits: { category: string; line: number; text: string; why: string }[] = [];
  code.split("\n").forEach((text, i) => {
    for (const r of SCAN_RULES) {
      const m = r.re.exec(text);
      if (m) hits.push({ category: r.category, line: i + 1, text: m[0].trim().slice(0, 40), why: r.why });
    }
  });
  return hits;
}

export function destinationsIn(text: string): string[] {
  const found = new Set<string>();
  for (const re of DESTINATION_RES) for (const m of text.matchAll(re)) found.add(m[0]);
  return [...found];
}

export function secretsIn(text: string): string[] {
  return SECRET_RES.filter(([, re]) => re.test(text)).map(([name]) => name);
}

function toolChecks(b: ToolBundle): CheckResult[] {
  const imports = importsOf(b.code);
  const badImports = imports.filter((i) => !TOOL_ALLOWED_IMPORTS.includes(i.module.split(".")[0]!));
  const scan = scanCode(b.code);
  const dests = destinationsIn(b.code);
  const extraPerms = b.permissions.requiredPermissions.filter((p) => p !== PURE_COMPUTE_PERMISSION);

  const schemaIssues = [...schemaProblems(b.inputSchema, "input"), ...schemaProblems(b.outputSchema, "output")];
  if (b.inputSchema.type !== "object") schemaIssues.push("input: the top-level type must be object");
  if (b.outputSchema.type !== "object") schemaIssues.push("output: the top-level type must be object");
  if (!schemaIssues.length) {
    for (const t of b.tests.filter((t) => !t.expectError)) {
      const v = validate(b.inputSchema, t.input);
      if (v.length) schemaIssues.push(`test "${t.name}" input does not match the input schema: ${v[0]}`);
    }
  }

  const size = bundleBytes(b).length;
  const sizeIssues: string[] = [];
  const codeBytes = Buffer.byteLength(b.code, "utf8");
  if (codeBytes > MAX_CODE_BYTES) sizeIssues.push(`code is ${codeBytes} bytes (limit ${MAX_CODE_BYTES})`);
  if (b.tests.length < MIN_TESTS || b.tests.length > MAX_TESTS) sizeIssues.push(`${b.tests.length} tests (need ${MIN_TESTS} to ${MAX_TESTS})`);
  if (!b.tests.some((t) => t.expectError)) sizeIssues.push("at least one test must check that bad input is refused");
  if (!b.tests.some((t) => !t.expectError && t.expect !== undefined)) sizeIssues.push("at least one test must check an expected output");
  if (size > MAX_BUNDLE_BYTES) sizeIssues.push(`bundle is ${size} bytes (limit ${MAX_BUNDLE_BYTES})`);
  if (!/^\s*def\s+run\s*\(/m.test(b.code)) sizeIssues.push("the code must define run(input)");

  return [
    check("imports", "Dependency and import allowlist", badImports.map((i) => `line ${i.line}: import ${i.module} is not allowed`), `${imports.length} import(s), all standard library: ${[...new Set(imports.map((i) => i.module))].join(", ") || "none"}`),
    check("static-scan", "Static scan (exec, eval, subprocess, sockets, file escapes, env access)", scan.map((h) => `line ${h.line}: ${h.category}: "${h.text}" (${h.why})`), "nothing found"),
    check(
      "destinations",
      "Network destinations vs manifest",
      [
        ...dests.map((d) => `the code names ${d}, which the manifest does not allow`),
        ...b.permissions.allowedDestinations.map((d) => `the manifest asks for ${d}; generated tools are pure compute for now and may name no destination`),
        ...(b.permissions.network !== "none" ? ["network must be none"] : []),
      ],
      "no destinations in the code; the manifest allows none (pure compute)",
    ),
    check("permissions", "Permissions", extraPerms.map((p) => `"${p}" is not available to generated tools (only ${PURE_COMPUTE_PERMISSION})`), `only ${PURE_COMPUTE_PERMISSION}`),
    check("secrets", "No embedded secrets", [...secretsIn(b.code), ...(b.permissions.secrets !== "none" ? ["secrets must be none"] : [])].map((s) => `looks like a ${s}`), "none found"),
    check("schemas", "Input and output schemas", schemaIssues, "supported, bounded, and every test input matches"),
    check("sizes", "Size limits", sizeIssues, `code ${codeBytes} B, ${b.tests.length} tests, bundle ${size} B (on-chain limit 96 KiB)`),
  ];
}

/** Values that must never reach a shared workflow: personal or account data. */
export const PRIVATE_PATTERNS: [string, RegExp][] = [
  ["email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ["URL", /\bhttps?:\/\/[^\s)"']+/gi],
  ["phone number", /\+?\d[\d ()-]{7,}\d/g],
  ["QoreChain address", /\bqor1[0-9a-z]{38,}\b/g],
  ["EVM address or hash", /\b0x[0-9a-fA-F]{40,64}\b/g],
  ["amount of money", /[$€£¥]\s?\d[\d,.]*|\b\d[\d,.]*\s?(QOR|USD|EUR|GBP|dollars?|euros?)\b/gi],
  ["file name", /\b[\w-]+\.(xlsx|xls|csv|pdf|docx|pptx|txt|json)\b/gi],
];

function workflowChecks(b: WorkflowBundle): CheckResult[] {
  const w = b.workflow;
  const text = JSON.stringify({ goal: w.goalTemplate, steps: w.steps, docs: b.docs, skill: b.skill, title: b.title, description: b.description });
  const leaks = PRIVATE_PATTERNS.flatMap(([name, re]) => ((text.match(re) ?? []).length ? [`contains a ${name}`] : []));
  const unionPerms = [...new Set(w.requiredPermissions)];
  const schemaIssues = [...schemaProblems(w.parameters, "parameters"), ...schemaProblems(w.outputs, "outputs")];
  const size = bundleBytes(b).length;
  const stepIssues: string[] = [];
  const ids = new Set<string>();
  for (const s of w.steps) {
    if (ids.has(s.id)) stepIssues.push(`duplicate step id ${s.id}`);
    ids.add(s.id);
    if (!/^\d+\.\d+\.\d+$/.test(s.version)) stepIssues.push(`step ${s.id} does not pin a version`);
  }
  for (const m of JSON.stringify(w.steps).matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) {
    const ref = m[1]!;
    if (ref.startsWith("steps.")) {
      if (!ids.has(ref.split(".")[1] ?? "")) stepIssues.push(`{{${ref}}} refers to an unknown step`);
    } else if (!(ref in (w.parameters.properties ?? {}))) stepIssues.push(`{{${ref}}} is not a parameter`);
  }
  return [
    check("privacy", "Private inputs stripped", leaks, `no personal data found; removed from the source task: ${Object.entries(w.provenance.stripped).map(([k, v]) => `${v} ${k}`).join(", ") || "nothing to remove"}`),
    check("steps", "Fixed steps pin capability versions", stepIssues, `${w.steps.length} step(s), each pinned: ${w.steps.map((s) => `${s.capability}@${s.version}`).join(" -> ")}`),
    check("permissions", "Permissions are the union of the steps'", unionPerms.length === w.requiredPermissions.length ? [] : ["duplicate permissions"], unionPerms.join(", ") || "none"),
    check("schemas", "Parameter and output schemas", schemaIssues, "supported and bounded"),
    check("secrets", "No embedded secrets", secretsIn(text).map((s) => `looks like a ${s}`), "none found"),
    check("sizes", "Size limits", size > MAX_BUNDLE_BYTES ? [`bundle is ${size} bytes (limit ${MAX_BUNDLE_BYTES})`] : [], `bundle ${size} B`),
  ];
}

/** Every check that needs no sandbox. */
export function staticChecks(b: Bundle): CheckResult[] {
  return b.kind === "tool" ? toolChecks(b) : workflowChecks(b);
}

/** The quarantine result as a check. */
export function testsCheck(q: QuarantineReport | undefined): CheckResult {
  if (!q || !q.ran) {
    return { id: "tests", label: "Tests in the quarantine sandbox", ok: false, detail: q?.error ?? "the tests have not run" };
  }
  if (q.rejected?.length) return { id: "tests", label: "Tests in the quarantine sandbox", ok: false, detail: `refused in the sandbox: ${q.rejected.join("; ")}` };
  const failed = q.results.filter((r) => !r.ok);
  return {
    id: "tests",
    label: "Tests in the quarantine sandbox",
    ok: failed.length === 0 && q.results.length > 0,
    detail: failed.length
      ? `${failed.length} of ${q.results.length} failed: ${failed.map((f) => `${f.name}: ${f.detail}`).join("; ").slice(0, 600)}`
      : `${q.passed}/${q.results.length} passed on ${q.backend} (${q.isolation ?? "isolated"}), ${q.durationMs} ms`,
  };
}

export const allPassed = (checks: CheckResult[]) => checks.length > 0 && checks.every((c) => c.ok);

/** Inputs a test or a call is refused on before any sandbox starts. */
export const inputProblems = (schema: JsonSchema, input: unknown) => validate(schema, input);
