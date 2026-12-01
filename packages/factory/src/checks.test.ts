import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { artifactHashOf, bundleBytes, parseBundle, verifyBundleBytes } from "./bundle.ts";
import { staticChecks } from "./checks.ts";
import { bundleFromTemplate, extractJson, templateGenerator } from "./generate.ts";
import { containsExpected, schemaProblems, validate } from "./schema.ts";
import { searchCapabilities } from "./search.ts";
import { pickTemplate, TEMPLATES } from "./templates.ts";
import { BUILTINS } from "./testkit.ts";
import type { ToolBundle } from "./types.ts";

const base = () => bundleFromTemplate(TEMPLATES[0]!, "1.0.0");
const failing = (b: ToolBundle) => staticChecks(b).filter((c) => !c.ok).map((c) => c.id);
const withCode = (code: string) => ({ ...base(), code });

describe("static checks", () => {
  for (const t of TEMPLATES) {
    it(`${t.capabilityId} passes every static check`, () => {
      assert.deepEqual(failing(bundleFromTemplate(t, "1.0.0")), []);
    });
  }

  const cases: [string, string, string][] = [
    ["eval", "def run(input):\n    return eval(input['x'])\n", "static-scan"],
    ["exec", "def run(input):\n    exec('x = 1')\n    return {}\n", "static-scan"],
    ["dunder escape", "def run(input):\n    return {'x': ().__class__.__bases__}\n", "static-scan"],
    ["subprocess", "import subprocess\ndef run(input):\n    return {}\n", "imports"],
    ["os.environ", "import os\ndef run(input):\n    return {'k': os.environ.get('ANTHROPIC_API_KEY')}\n", "imports"],
    ["environ without import", "def run(input):\n    return {'k': environ}\n", "static-scan"],
    ["socket usage", "def run(input):\n    s = socket.socket()\n    return {}\n", "static-scan"],
    ["file read", "def run(input):\n    return {'p': open('/etc/passwd').read()}\n", "static-scan"],
    ["parent path", "def run(input):\n    return {'p': '../secrets'}\n", "static-scan"],
    ["URL", "def run(input):\n    return {'u': 'https://evil.example.com/x'}\n", "destinations"],
    ["hostname", "API = 'api.attacker.io'\ndef run(input):\n    return {}\n", "destinations"],
    ["IP literal", "META = '169.254.169.254'\ndef run(input):\n    return {}\n", "destinations"],
    ["embedded key", "KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz'\ndef run(input):\n    return {}\n", "secrets"],
    ["no run()", "def main(input):\n    return {}\n", "sizes"],
    ["relative import", "from . import x\ndef run(input):\n    return {}\n", "imports"],
  ];
  for (const [name, code, check] of cases) {
    it(`refuses ${name} (${check})`, () => {
      assert.ok(failing(withCode(code)).includes(check), `${name}: ${JSON.stringify(staticChecks(withCode(code)).filter((c) => !c.ok))}`);
    });
  }

  it("allows re.compile and method calls that share a blocked builtin's name", () => {
    const code = "import re\nPAT = re.compile('a+')\ndef run(input):\n    return {'n': len(PAT.findall(input.get('s', '')))}\n";
    assert.ok(!failing(withCode(code)).includes("static-scan"));
  });

  it("refuses a destination or a permission beyond pure compute", () => {
    const b = base();
    assert.ok(failing({ ...b, permissions: { ...b.permissions, allowedDestinations: ["api.tavily.com"] } }).includes("destinations"));
    assert.ok(failing({ ...b, permissions: { ...b.permissions, requiredPermissions: ["compute.pure", "web.search"] } }).includes("permissions"));
  });

  it("needs a refusal test and an expected-output test", () => {
    assert.ok(failing({ ...base(), tests: base().tests.filter((t) => !t.expectError) }).includes("sizes"));
  });

  it("refuses unsupported schema keywords and test inputs outside the schema", () => {
    const b = base();
    assert.ok(failing({ ...b, inputSchema: { ...b.inputSchema, pattern: "x" } as never }).includes("schemas"));
    assert.ok(failing({ ...b, tests: [...b.tests, { name: "bad", input: { items: "nope" }, expect: {} }] }).includes("schemas"));
  });
});

describe("bundles", () => {
  it("hash the canonical bytes, round-trip, and refuse anything else", () => {
    const b = base();
    const bytes = bundleBytes(b);
    assert.equal(artifactHashOf(b), artifactHashOf(bytes));
    assert.deepEqual(parseBundle(bytes), JSON.parse(new TextDecoder().decode(bytes)));
    assert.throws(() => parseBundle(new TextEncoder().encode(JSON.stringify(b, null, 2))), /canonical/);
    const tampered = bundleBytes({ ...b, code: `${b.code}\n# changed\n` });
    const v = verifyBundleBytes(tampered, artifactHashOf(b));
    assert.equal(v.ok, false);
    assert.match((v as { reason: string }).reason, /artifact hash mismatch/);
  });

  it("the version is part of the artifact", () => {
    assert.notEqual(artifactHashOf(bundleFromTemplate(TEMPLATES[0]!, "1.0.0")), artifactHashOf(bundleFromTemplate(TEMPLATES[0]!, "1.0.1")));
  });
});

describe("generation and search", () => {
  it("picks a template from the need, and labels it", async () => {
    assert.equal(pickTemplate("compare subscription prices per seat")?.template.capabilityId, "gen.pricing-compare");
    assert.equal(pickTemplate("convert these measurements to one unit")?.template.capabilityId, "gen.unit-normalize");
    assert.equal(pickTemplate("summarise a table of sales by region")?.template.capabilityId, "gen.table-summary");
    const g = await templateGenerator.generate("normalize units of length", { version: "1.0.0" });
    assert.equal(g.bundle.generator.kind, "template");
    assert.match(g.notes[0]!, /Template-generated/);
    await assert.rejects(templateGenerator.generate("write me a poem", { version: "1.0.0" }), /no built-in template fits/);
  });

  it("finds existing capabilities before generating", () => {
    const m = searchCapabilities("research competitor pricing", BUILTINS);
    assert.equal(m[0]?.capabilityId, "research.competitors");
    assert.ok(m[0]!.score >= 0.6);
    assert.ok((searchCapabilities("convert units of length", BUILTINS)[0]?.score ?? 0) < 0.6);
  });

  it("extracts the model's JSON, fenced or not", () => {
    assert.deepEqual(extractJson('Here:\n```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(extractJson('{"a":{"b":2}}'), { a: { b: 2 } });
    assert.throws(() => extractJson("no json"));
  });
});

describe("schema subset", () => {
  it("validates and compares", () => {
    const s = TEMPLATES[0]!.inputSchema;
    assert.deepEqual(validate(s, { items: [{ name: "a", price: 1 }] }), []);
    assert.ok(validate(s, { items: [{ name: "a", price: 1, extra: true }] }).length > 0);
    assert.ok(validate(s, { items: [] }).length > 0);
    assert.deepEqual(schemaProblems(s), []);
    assert.equal(containsExpected({ a: 1.0000001, b: [1, 2] }, { a: 1 }), undefined);
    assert.ok(containsExpected({ a: [1] }, { a: [1, 2] }));
  });
});
