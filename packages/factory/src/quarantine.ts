/**
 * Running a generated tool, always inside @qorax/sandbox: a fresh container or microVM per
 * run, no network, no host environment, inputs read-only, outputs capped. There is no
 * fallback: without an isolated backend nothing runs.
 *
 * One fixed harness (trusted, written here) loads the tool's code from /in/tool.py, checks
 * it with Python's own parser (imports against the allowlist, no blocked builtins, no
 * private or dunder attributes), executes it with a reduced set of builtins and a guarded
 * __import__, then calls run(input) for each case and writes /out/result.json.
 */
import type { SandboxRunResult } from "@qorax/sandbox";
import { BLOCKED_CALLS, TOOL_ALLOWED_IMPORTS } from "./checks.ts";
import { containsExpected, validate } from "./schema.ts";
import type { QuarantineReport, TestOutcome, ToolBundle } from "./types.ts";

/** What the factory needs from a sandbox runtime (SandboxRuntime satisfies it). */
export interface SandboxLike {
  run(req: {
    language: "python";
    code: string;
    files?: Record<string, Uint8Array>;
    timeoutMs?: number;
    memoryMb?: number;
    network: "none";
  }): Promise<Pick<SandboxRunResult, "stdout" | "stderr" | "exitCode" | "outputs" | "durationMs" | "backend" | "isolation" | "timedOut">>;
}

/** Largest JSON a tool may return for one call. */
export const MAX_OUTPUT_BYTES = 64 * 1024;

const SAFE_BUILTINS = [
  "abs", "all", "any", "ascii", "bin", "bool", "callable", "chr", "dict", "divmod", "enumerate", "filter", "float",
  "format", "frozenset", "hash", "hex", "int", "isinstance", "issubclass", "iter", "len", "list", "map", "max", "min",
  "next", "oct", "ord", "pow", "print", "range", "repr", "reversed", "round", "set", "slice", "sorted", "str", "sum",
  "tuple", "zip", "__build_class__", "object", "staticmethod", "classmethod", "property", "super",
  "Exception", "ValueError", "TypeError", "KeyError", "IndexError", "ZeroDivisionError", "ArithmeticError",
  "OverflowError", "RuntimeError", "NotImplementedError", "StopIteration", "AssertionError", "LookupError",
  "True", "False", "None",
];

export const HARNESS_PY = `import ast, builtins, json

ALLOWED_IMPORTS = set(${JSON.stringify(TOOL_ALLOWED_IMPORTS)})
BLOCKED_NAMES = set(${JSON.stringify(BLOCKED_CALLS.filter((n) => n !== "input"))} + ["__builtins__", "__loader__", "__spec__"])
SAFE_BUILTINS = ${JSON.stringify(SAFE_BUILTINS)}
MAX_OUTPUT = ${MAX_OUTPUT_BYTES}


class Rejected(Exception):
    pass


def scan(tree):
    problems = []
    for node in ast.walk(tree):
        line = getattr(node, "lineno", 0)
        if isinstance(node, ast.Import):
            for a in node.names:
                if a.name.split(".")[0] not in ALLOWED_IMPORTS:
                    problems.append("line %d: import %s is not allowed" % (line, a.name))
        elif isinstance(node, ast.ImportFrom):
            if node.level or (node.module or "").split(".")[0] not in ALLOWED_IMPORTS:
                problems.append("line %d: from %s import is not allowed" % (line, node.module))
        elif isinstance(node, ast.Name) and node.id in BLOCKED_NAMES:
            problems.append("line %d: %s is blocked" % (line, node.id))
        elif isinstance(node, ast.Attribute) and node.attr.startswith("_"):
            problems.append("line %d: attribute %s is blocked" % (line, node.attr))
    return problems


def guarded_import(name, globals=None, locals=None, fromlist=(), level=0):
    if level != 0 or name.split(".")[0] not in ALLOWED_IMPORTS:
        raise ImportError("import of %s is not allowed" % name)
    return builtins.__import__(name, globals, locals, fromlist, level)


def load(source):
    tree = ast.parse(source, filename="tool.py")
    problems = scan(tree)
    if problems:
        raise Rejected(problems)
    env = {n: getattr(builtins, n) for n in SAFE_BUILTINS if hasattr(builtins, n)}
    env["__import__"] = guarded_import
    ns = {"__builtins__": env, "__name__": "qorax_tool"}
    exec(compile(tree, "tool.py", "exec"), ns)
    fn = ns.get("run")
    if not callable(fn):
        raise Rejected(["tool.py must define run(input)"])
    return fn


with open("/in/job.json") as f:
    job = json.load(f)
with open("/in/tool.py") as f:
    source = f.read()

out = {"ok": True, "results": []}
try:
    run = load(source)
except Rejected as e:
    out = {"ok": False, "rejected": e.args[0]}
except Exception as e:
    out = {"ok": False, "loadError": ("%s: %s" % (type(e).__name__, e))[:500]}
else:
    for case in job["cases"]:
        try:
            value = run(json.loads(json.dumps(case)))
            text = json.dumps(value, allow_nan=False)
            if len(text) > MAX_OUTPUT:
                raise ValueError("output is larger than %d bytes" % MAX_OUTPUT)
            if not isinstance(value, dict):
                raise TypeError("run() must return a dict")
            out["results"].append({"ok": True, "output": json.loads(text)})
        except Exception as e:
            out["results"].append({"ok": False, "error": ("%s: %s" % (type(e).__name__, e))[:300]})

with open("/out/result.json", "w") as f:
    json.dump(out, f)
`;

interface HarnessOutput {
  ok: boolean;
  results?: ({ ok: true; output: unknown } | { ok: false; error: string })[];
  rejected?: string[];
  loadError?: string;
}

export class ToolRunError extends Error {
  override name = "ToolRunError";
}

const enc = (s: string) => new TextEncoder().encode(s);

/** Run the tool once per input in one sandbox. Throws ToolRunError if the harness itself fails. */
export async function runInSandbox(
  sandbox: SandboxLike,
  code: string,
  inputs: unknown[],
  o: { timeoutMs?: number } = {},
): Promise<{ out: HarnessOutput; run: Awaited<ReturnType<SandboxLike["run"]>> }> {
  const run = await sandbox.run({
    language: "python",
    code: HARNESS_PY,
    files: { "tool.py": enc(code), "job.json": enc(JSON.stringify({ cases: inputs })) },
    timeoutMs: o.timeoutMs ?? 20_000,
    memoryMb: 256,
    network: "none",
  });
  const raw = run.outputs["result.json"];
  if (!raw) {
    const why = run.timedOut ? "timed out" : `exited ${run.exitCode} without a result`;
    throw new ToolRunError(`the tool ${why}${run.stderr ? `: ${run.stderr.trim().split("\n").slice(-3).join(" | ").slice(0, 400)}` : ""}`);
  }
  try {
    return { out: JSON.parse(new TextDecoder().decode(raw)) as HarnessOutput, run };
  } catch {
    throw new ToolRunError("the harness wrote an unreadable result");
  }
}

const tail = (s: string) => s.trim().split("\n").slice(-6).join("\n").slice(0, 800);

/** Run a bundle's generated tests in quarantine and judge them (schemas included). */
export async function quarantineTests(sandbox: SandboxLike | undefined, b: ToolBundle, unavailable?: string): Promise<QuarantineReport> {
  if (!sandbox) return { ran: false, passed: 0, failed: 0, results: [], error: unavailable ?? "no isolated sandbox is available, so the tests were not run (never unsandboxed)" };
  // Inputs that fail the schema never reach the tool: the gateway refuses them the same way.
  const judged: (TestOutcome | undefined)[] = b.tests.map((t) => {
    const p = validate(b.inputSchema, t.input);
    if (!p.length) return undefined;
    return t.expectError
      ? { name: t.name, ok: true, detail: `refused by the input schema: ${p[0]}` }
      : { name: t.name, ok: false, detail: `the test input does not match the input schema: ${p[0]}` };
  });
  const toRun = b.tests.filter((_, i) => !judged[i]);
  let harness: Awaited<ReturnType<typeof runInSandbox>> | undefined;
  try {
    harness = toRun.length ? await runInSandbox(sandbox, b.code, toRun.map((t) => t.input)) : undefined;
  } catch (e) {
    return { ran: false, passed: 0, failed: b.tests.length, results: [], error: `quarantine run failed: ${(e as Error).message}` };
  }
  const meta = harness ? { backend: harness.run.backend, isolation: harness.run.isolation, durationMs: harness.run.durationMs, stderrTail: tail(harness.run.stderr) || undefined } : {};
  if (harness && !harness.out.ok) {
    return {
      ran: true,
      passed: 0,
      failed: b.tests.length,
      results: [],
      ...(harness.out.rejected ? { rejected: harness.out.rejected } : {}),
      ...(harness.out.loadError ? { error: `the tool failed to load: ${harness.out.loadError}` } : {}),
      ...meta,
    };
  }
  let k = 0;
  const results: TestOutcome[] = b.tests.map((t, i) => {
    const pre = judged[i];
    if (pre) return pre;
    const r = harness!.out.results?.[k++];
    if (!r) return { name: t.name, ok: false, detail: "no result" };
    if (!r.ok) return t.expectError ? { name: t.name, ok: true, detail: `refused as expected: ${r.error}` } : { name: t.name, ok: false, detail: r.error };
    if (t.expectError) return { name: t.name, ok: false, detail: "expected a refusal, but the tool returned a result", output: r.output };
    const schema = validate(b.outputSchema, r.output);
    if (schema.length) return { name: t.name, ok: false, detail: `output does not match the output schema: ${schema[0]}`, output: r.output };
    const diff = t.expect === undefined ? undefined : containsExpected(r.output, t.expect);
    return diff ? { name: t.name, ok: false, detail: diff, output: r.output } : { name: t.name, ok: true, detail: "output matches", output: r.output };
  });
  const passed = results.filter((r) => r.ok).length;
  return { ran: true, passed, failed: results.length - passed, results, ...meta };
}
