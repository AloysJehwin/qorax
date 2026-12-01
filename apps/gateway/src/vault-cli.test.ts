import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { Vault, parseVaultFile } from "@qorax/vault";

const cli = resolve(import.meta.dirname, "vault-cli.ts");
const dir = mkdtempSync(join(tmpdir(), "qorax-vault-"));
const envPath = join(dir, ".env");
const filePath = join(dir, "sealed.json");
after(() => rmSync(dir, { recursive: true, force: true }));

const TAVILY = "tvly-cli-test-secret-0123456789abcdef";
const run = (args: string[], input?: string) => {
  const r = spawnSync(process.execPath, ["--import", "tsx", cli, ...args, "--env", envPath, "--file", filePath], { input: input ?? "", encoding: "utf8", cwd: resolve(import.meta.dirname, ".."), env: { ...process.env, INIT_CWD: dir } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

describe("pnpm vault (CLI)", () => {
  it("init writes VAULT_KEY to the env file without printing it", () => {
    const r = run(["init"]);
    assert.equal(r.code, 0, r.out);
    const env = readFileSync(envPath, "utf8");
    const key = /^VAULT_KEY=([0-9a-f]{64})$/m.exec(env)?.[1];
    assert.ok(key, "VAULT_KEY is in the env file");
    assert.ok(!r.out.includes(key), "and never printed");
    assert.equal(statSync(envPath).mode & 0o777, 0o600);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
  });

  it("seal reads the secret from stdin, refuses it on argv, and never prints it", () => {
    const refused = run(["seal", "tavily", TAVILY, "--capabilities", "research.competitors", "--destinations", "api.tavily.com"]);
    assert.notEqual(refused.code, 0);
    assert.match(refused.out, /never from the command line/);

    const r = run(["seal", "tavily", "--capabilities", "research.competitors", "--destinations", "api.tavily.com", "--expires", "30d"], `${TAVILY}\n`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /sealed "tavily" v1/);
    assert.ok(!r.out.includes(TAVILY));
    assert.ok(!readFileSync(filePath, "utf8").includes(TAVILY), "only ciphertext on disk");
  });

  it("rotates on a second seal, and list/verify show scopes but no values", () => {
    const r = run(["seal", "tavily", "--capabilities", "research.competitors", "--destinations", "api.tavily.com"], "tvly-rotated-secret-abcdefghijklmnop");
    assert.match(r.out, /v2, replacing v1 \(now refused\)/);
    const listed = run(["list"]);
    assert.match(listed.out, /tavily\s+v2\s+research\.competitors\s+api\.tavily\.com/);
    assert.match(listed.out, /retired: tavily v1 and older/);
    const verified = run(["verify"]);
    assert.equal(verified.code, 0, verified.out);
    assert.match(verified.out, /1 credential\(s\) open with VAULT_KEY/);
    for (const out of [r.out, listed.out, verified.out]) assert.ok(!out.includes("tvly-"), "no value printed");

    const key = /^VAULT_KEY=(\w+)$/m.exec(readFileSync(envPath, "utf8"))![1]!;
    const { vault } = Vault.unlock(parseVaultFile(readFileSync(filePath, "utf8")), key);
    assert.deepEqual(vault.list().map((s) => s.version), [2]);
  });

  it("migrate seals raw keys from the env file under their default scopes", () => {
    writeFileSync(envPath, `${readFileSync(envPath, "utf8")}UPSTREAM_API_KEY=demo_raw_upstream_0123456789\nANTHROPIC_API_KEY=sk-ant-test-0123456789abcdef\n`);
    const r = run(["migrate"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /sealed "upstream" v1: docs\.outline,research\.competitors -> docs-provider/);
    assert.match(r.out, /sealed "anthropic" v1: model\.claude -> api\.anthropic\.com/);
    assert.ok(!r.out.includes("sk-ant-test") && !r.out.includes("demo_raw_upstream"));
  });
});
