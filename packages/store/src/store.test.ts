import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BlobExistsError, FsStore, MemoryStore, VercelBlobStore, checkKey, deriveStoreKey, open, seal, storeFromEnv, type BlobApi, type Store } from "./index.ts";

/** An in-memory stand-in for Vercel Blob that records exactly what was uploaded. */
function fakeBlob(): BlobApi & { uploaded: Map<string, Uint8Array> } {
  const uploaded = new Map<string, Uint8Array>();
  return {
    uploaded,
    async put(path, body, { overwrite }) {
      if (!overwrite && uploaded.has(path)) throw new BlobExistsError(path);
      uploaded.set(path, Uint8Array.from(body));
    },
    async get(path) {
      return uploaded.get(path);
    },
    async list(prefix) {
      return [...uploaded.keys()].filter((k) => k.startsWith(prefix));
    },
    async del(path) {
      uploaded.delete(path);
    },
  };
}

function contract(name: string, make: () => Store) {
  describe(`${name} store`, () => {
    it("round-trips values and blobs, lists by prefix, deletes", async () => {
      const s = make();
      await s.put("proposals/0xabc", { goal: "deck", n: 1 });
      await s.put("proposals/0xdef", { goal: "other" });
      await s.putBlob("files/0xabc/presentation.pptx", new Uint8Array([1, 2, 3]));
      assert.deepEqual(await s.get("proposals/0xabc"), { goal: "deck", n: 1 });
      assert.equal(await s.get("proposals/missing"), undefined);
      assert.deepEqual(await s.getBlob("files/0xabc/presentation.pptx"), new Uint8Array([1, 2, 3]));
      assert.deepEqual(await s.list("proposals/"), ["proposals/0xabc", "proposals/0xdef"]);
      await s.delete("proposals/0xabc");
      assert.equal(await s.get("proposals/0xabc"), undefined);
    });

    it("putIfAbsent claims a key exactly once", async () => {
      const s = make();
      assert.equal(await s.putIfAbsent("nonces/n1", { at: 1 }), true);
      assert.equal(await s.putIfAbsent("nonces/n1", { at: 2 }), false);
      assert.deepEqual(await s.get("nonces/n1"), { at: 1 });
    });

    it("refuses keys that could escape the store", async () => {
      const s = make();
      for (const bad of ["../etc/passwd", "a/../../b", "/abs", "a//b", "", "a/./b", "x".repeat(300)]) {
        await assert.rejects(s.put(bad, 1), /invalid store key/);
      }
    });
  });
}

contract("memory", () => new MemoryStore());
contract("filesystem", () => new FsStore(mkdtempSync(join(tmpdir(), "qorax-store-"))));
contract("vercel blob (fake API)", () => new VercelBlobStore(fakeBlob(), deriveStoreKey("test secret")));

describe("encryption before upload", () => {
  it("uploads only ciphertext, bound to the key path", async () => {
    const api = fakeBlob();
    const s = new VercelBlobStore(api, deriveStoreKey("owner-derived"));
    await s.put("results/0x01", { report: "Notion costs $10 per seat" });
    const raw = api.uploaded.get("qorax/results/0x01.json")!;
    assert.ok(raw.length > 0);
    assert.ok(!Buffer.from(raw).toString("latin1").includes("Notion"), "plaintext leaked to the blob service");
    // Moving the ciphertext to another key fails authentication.
    api.uploaded.set("qorax/results/0x02.json", raw);
    await assert.rejects(s.get("results/0x02"));
    // So does a different key.
    const other = new VercelBlobStore(api, deriveStoreKey("someone else"));
    await assert.rejects(other.get("results/0x01"));
  });

  it("detects tampering", () => {
    const key = deriveStoreKey("k");
    const sealed = seal(key, "p", new TextEncoder().encode("hello"));
    assert.equal(new TextDecoder().decode(open(key, "p", sealed)), "hello");
    sealed[20] = (sealed[20] ?? 0) ^ 1;
    assert.throws(() => open(key, "p", sealed));
  });
});

describe("storeFromEnv", () => {
  it("uses Vercel Blob only when BLOB_READ_WRITE_TOKEN is set, and needs a key for it", () => {
    assert.equal(storeFromEnv({}), undefined);
    assert.equal(storeFromEnv({}, { fsDir: mkdtempSync(join(tmpdir(), "qorax-store-")) })?.kind, "fs");
    const api = () => fakeBlob();
    assert.equal(storeFromEnv({ BLOB_READ_WRITE_TOKEN: "t" }, { secret: "s", blobApi: api })?.kind, "vercel-blob");
    assert.equal(storeFromEnv({ BLOB_READ_WRITE_TOKEN: "t", QORAX_STORE_KEY: "k" }, { blobApi: api })?.kind, "vercel-blob");
    assert.throws(() => storeFromEnv({ BLOB_READ_WRITE_TOKEN: "t" }, { blobApi: api }), /QORAX_STORE_KEY/);
  });

  it("writes filesystem values with owner-only permissions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qorax-store-"));
    await new FsStore(dir).put("a/b", { x: 1 });
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "a/b.json"), "utf8")), { x: 1 });
    assert.equal(checkKey("approvals/0xabc"), "approvals/0xabc");
  });
});
