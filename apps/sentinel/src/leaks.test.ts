import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { generateMnemonic } from "@qorechain/sdk";
import { findMnemonic, scanForLeaks } from "./leaks.ts";

describe("credential-leak scan", () => {
  it("finds env secrets, key formats and recovery phrases, and never reports a value", async () => {
    const root = mkdtempSync(join(tmpdir(), "qorax-leaks-"));
    const phrase = generateMnemonic(256);
    const apiKey = "upstream_live_0123456789abcdef0123";
    writeFileSync(join(root, ".env"), `QORE_MNEMONIC="${phrase}"\nESCROW_ADDRESS=0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0\n`);
    mkdirSync(join(root, "apps/gateway"), { recursive: true });
    writeFileSync(join(root, "apps/gateway/.env"), `UPSTREAM_API_KEY=${apiKey}\n`);
    mkdirSync(join(root, "apps/agent/.receipts"), { recursive: true });
    writeFileSync(join(root, "apps/agent/.receipts/ok.json"), JSON.stringify({ receiptId: "0x01", amountWei: "1" }));
    mkdirSync(join(root, "apps/control/data"), { recursive: true });
    writeFileSync(join(root, "apps/control/data/tasks.json"), JSON.stringify([{ goal: `debug ${apiKey}` }]));
    mkdirSync(join(root, "apps/agent/out/t1"), { recursive: true });
    writeFileSync(join(root, "apps/agent/out/t1/report.md"), `notes: ${phrase}\nalso sk-ant-api03-${"x".repeat(30)}`);
    // A bundled PEM parser mentions the header without a key; a real key has a base64 body.
    writeFileSync(join(root, "apps/agent/out/t1/lib.js"), 'if(s.indexOf("-----BEGIN PRIVATE KEY-----")!==0)throw new TypeError("x")');
    writeFileSync(join(root, "apps/agent/out/t1/key.pem"), `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC".repeat(3)}\n-----END PRIVATE KEY-----\n`);
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs/a.md"), "Authorization: Bearer <code>, sk-… redacted as [REDACTED]");

    const r = await scanForLeaks({ root, texts: { "gateway audit": "invoke served; Bearer [REDACTED]" } });
    const where = (what: RegExp) => r.hits.filter((h) => what.test(h.what)).map((h) => h.file);
    assert.deepEqual(where(/UPSTREAM_API_KEY/), ["apps/control/data/tasks.json"]);
    assert.ok(where(/QORE_MNEMONIC$/).includes("apps/agent/out/t1/report.md"));
    assert.ok(where(/BIP-39/).includes("apps/agent/out/t1/report.md"));
    assert.ok(where(/Anthropic/).includes("apps/agent/out/t1/report.md"));
    assert.deepEqual(where(/PEM/), ["apps/agent/out/t1/key.pem"], "the parser's label alone is not a key");
    assert.equal(r.targets.find((t) => t.name === "receipts")!.found, 0);
    assert.equal(r.targets.find((t) => t.name === "published docs")!.found, 0);
    assert.equal(r.targets.find((t) => t.name === "gateway audit")!.found, 0);
    const text = JSON.stringify(r);
    assert.ok(!text.includes(apiKey) && !text.includes(phrase), "the report never contains a secret");
  });

  it("recognises only checksummed BIP-39 phrases", () => {
    assert.equal(findMnemonic(`a phrase: ${generateMnemonic(128)} end`), true);
    assert.equal(findMnemonic("the quick brown fox jumps over the lazy dog and runs away from the farm today"), false);
  });
});
