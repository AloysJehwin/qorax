import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { REQUIREMENTS_LOCK } from "./requirements.ts";

test("the embedded lock (used by the Vercel bootstrap) matches python/requirements.txt (used by the Docker image)", () => {
  const file = readFileSync(new URL("../python/requirements.txt", import.meta.url), "utf8");
  assert.equal(REQUIREMENTS_LOCK, file);
});

test("every locked package is pinned with sha256 hashes", () => {
  const entries = REQUIREMENTS_LOCK.split(/\n(?=[a-z])/).filter((e) => /^[a-z]/.test(e));
  assert.ok(entries.length >= 10);
  for (const e of entries) {
    assert.match(e, /^[a-z0-9-]+(\[[^\]]+\])?==[\w.]+/, e.slice(0, 60));
    assert.match(e, /--hash=sha256:[0-9a-f]{64}/, e.slice(0, 60));
  }
});
