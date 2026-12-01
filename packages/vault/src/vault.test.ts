import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Vault,
  VaultDeniedError,
  emptyVaultFile,
  newVaultKey,
  parseVaultFile,
  readVaultSealed,
  removeEntry,
  sealEntry,
  type VaultFile,
} from "./vault.ts";

const NOW = 1_800_000_000;
const SECRET = "tvly-THIS-IS-A-TEST-SECRET-0123456789";
const tavilyScope = { name: "tavily", capabilityIds: ["research.competitors"], destinations: ["api.tavily.com"], expiresAt: NOW + 3600 };

function sealedVault(key = newVaultKey()): { key: string; file: VaultFile } {
  const { file } = sealEntry(emptyVaultFile(key), SECRET, tavilyScope, NOW);
  return { key, file };
}
const at = (t: number) => ({ now: () => t });

describe("vault: sealing", () => {
  it("stores only QoreSeal ciphertext and opens with the right VAULT_KEY", () => {
    const { key, file } = sealedVault();
    const text = JSON.stringify(file);
    assert.ok(!text.includes(SECRET), "the sealed file never contains the value");
    assert.match(file.entries[0]!.sealed, /^qoreseal:/);
    const { vault, refused } = Vault.unlock(parseVaultFile(text), key, at(NOW));
    assert.deepEqual(refused, []);
    assert.deepEqual(vault.list().map((s) => [s.name, s.version]), [["tavily", 1]]);
  });

  it("fails loudly with another key, and when someone edits an entry's scope", () => {
    const { key, file } = sealedVault();
    assert.throws(() => Vault.unlock(file, newVaultKey()), /does not match/);
    const widened: VaultFile = { ...file, entries: [{ ...file.entries[0]!, destinations: ["api.tavily.com", "evil.example"] }] };
    assert.throws(() => Vault.unlock(widened, key), /altered/, "the scope is the ciphertext's AAD");
    const extended: VaultFile = { ...file, entries: [{ ...file.entries[0]!, expiresAt: NOW + 10 * 365 * 86400 }] };
    assert.throws(() => Vault.unlock(extended, key), /altered/);
  });

  it("reads VAULT_SEALED as a path, as JSON or as base64", () => {
    const { file } = sealedVault();
    const json = JSON.stringify(file);
    assert.equal(readVaultSealed("vault.json", (p) => (p === "vault.json" ? json : undefined)).keyId, file.keyId);
    assert.equal(readVaultSealed(Buffer.from(json).toString("base64"), () => undefined).keyId, file.keyId);
    assert.equal(readVaultSealed(json, () => undefined).keyId, file.keyId);
    assert.throws(() => readVaultSealed("missing/file.json", () => undefined), /neither/);
  });
});

describe("vault: withCredential", () => {
  it("releases the secret only to a call in scope, and audits without the value", async () => {
    const { key, file } = sealedVault();
    const { vault } = Vault.unlock(file, key, at(NOW));
    const seen: string[] = [];
    const out = await vault.withCredential("research.competitors", "https://api.tavily.com/search", (s) => {
      seen.push(s);
      return "ok";
    });
    assert.equal(out, "ok");
    assert.deepEqual(seen, [SECRET]);

    const deny = (cap: string, url: string) =>
      assert.rejects(vault.withCredential(cap, url, () => assert.fail("must not be called")), VaultDeniedError);
    await deny("model.claude", "https://api.tavily.com/search"); // other capability
    await deny("research.competitors", "https://evil.example/steal"); // other host
    await deny("research.competitors", "http://api.tavily.com/search"); // not https
    await deny("research.competitors", "https://api.tavily.com.evil.example/"); // suffix trick
    await deny("research.competitors", "not a url");

    const trail = vault.auditTrail();
    assert.equal(trail.filter((e) => e.outcome === "released").length, 1);
    assert.equal(trail.filter((e) => e.outcome === "denied").length, 5);
    assert.ok(!JSON.stringify(trail).includes(SECRET), "audit events never hold the value");
    assert.equal(trail[0]!.name, "tavily");
    assert.equal(trail[0]!.destination, "api.tavily.com");
  });

  it("refuses an expired credential", async () => {
    const { key, file } = sealedVault();
    const { vault } = Vault.unlock(file, key, at(NOW + 3601));
    await assert.rejects(vault.withCredential("research.competitors", "https://api.tavily.com/", () => 1), /expired/);
    assert.equal(vault.covers("research.competitors", "https://api.tavily.com/"), false);
  });

  it("refuses overlapping scopes instead of guessing", async () => {
    const vault = Vault.fromPlain([
      { ...tavilyScope, secret: "first-secret-value" },
      { ...tavilyScope, name: "tavily-2", secret: "second-secret-value" },
    ], at(NOW));
    await assert.rejects(vault.withCredential("research.competitors", "https://api.tavily.com/", () => 1), /must not overlap/);
  });

  it("scrubs every held secret for the redactor", () => {
    const vault = Vault.fromPlain([{ ...tavilyScope, secret: SECRET }], at(NOW));
    const r = vault.scrub(`key=${SECRET} again ${SECRET}`);
    assert.equal(r.count, 2);
    assert.equal(r.text, "key=[REDACTED] again [REDACTED]");
  });
});

describe("vault: rotation", () => {
  it("a new version replaces the old in the file, and the old entry is refused if put back", () => {
    const { key, file } = sealedVault();
    const old = file.entries[0]!;
    const r = sealEntry(file, "tvly-NEW-SECRET-abcdefghijklmnop", tavilyScope, NOW + 60);
    assert.equal(r.entry.version, 2);
    assert.equal(r.rotatedFrom, 1);
    assert.equal(r.file.entries.length, 1, "the old ciphertext is removed");
    assert.equal(r.file.retired.tavily, 1);

    // Someone restores the old entry next to the new one: it is refused, v2 is used.
    const rolledBack: VaultFile = { ...r.file, entries: [...r.file.entries, old] };
    const { vault, refused } = Vault.unlock(rolledBack, key, at(NOW + 120));
    assert.equal(refused.length, 1);
    assert.match(refused[0]!, /v1 was replaced/);
    assert.deepEqual(vault.list().map((s) => s.version), [2]);
  });

  it("in memory: rotate() retires the current version and keeps scrubbing the old value", async () => {
    const vault = Vault.fromPlain([{ ...tavilyScope, secret: "old-secret-value-123" }], at(NOW));
    const scope = vault.rotate("tavily", "new-secret-value-456");
    assert.equal(scope.version, 2);
    assert.equal(await vault.withCredential("research.competitors", "https://api.tavily.com/", (s) => s), "new-secret-value-456");
    assert.throws(() => vault.add({ ...tavilyScope, version: 1, createdAt: NOW }, "old-secret-value-123"), /replaced/);
    assert.equal(vault.scrub("leaked old-secret-value-123").count, 1);
  });

  it("removing a credential retires its version too", () => {
    const { key, file } = sealedVault();
    const removed = removeEntry(file, "tavily");
    const { vault, refused } = Vault.unlock({ ...removed, entries: file.entries }, key, at(NOW));
    assert.equal(vault.list().length, 0);
    assert.equal(refused.length, 1);
  });
});
