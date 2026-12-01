import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deriveUnifiedAccount, pqcVerify } from "@qorechain/sdk";
import { encodePacked, hexToBytes, keccak256, toHex, type Address, type Hex } from "viem";
import {
  DeliverableError,
  OWNER_KEM_PUBLIC_KEY_LENGTH,
  deliverableSignBytes,
  deliverableUri,
  deriveOwnerKemKeypair,
  openDeliverable,
  openDeliverableFile,
  sealDeliverable,
  sealedHashFromUri,
  deliverableSha256,
  signDeliverable,
} from "./deliver.ts";
import { localSealedStore } from "./deliver-data.ts";

// Public BIP-39 test vectors: never funded, never used on chain.
const OWNER_PHRASE = `${"abandon ".repeat(23)}art`;
const OTHER_PHRASE =
  "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title";

const owner = await deriveUnifiedAccount(OWNER_PHRASE, 0);
const ownerKeys = deriveOwnerKemKeypair(owner, OWNER_PHRASE);
const report = new TextEncoder().encode("# Competitor pricing\n\n| Notion | $10 |\n| Asana | $10.99 |\n".repeat(40));

const rejectsWith = (fn: () => unknown, code: DeliverableError["code"]) =>
  assert.throws(fn, (e: unknown) => e instanceof DeliverableError && e.code === code);

describe("owner seal keys", () => {
  it("derive deterministically from the phrase and the address", async () => {
    const again = deriveOwnerKemKeypair(owner, ` ${OWNER_PHRASE.toUpperCase()} `);
    assert.equal(ownerKeys.publicKey.length, OWNER_KEM_PUBLIC_KEY_LENGTH);
    assert.deepEqual(again.publicKey, ownerKeys.publicKey);
    const second = await deriveUnifiedAccount(OWNER_PHRASE, 1);
    assert.notDeepEqual(deriveOwnerKemKeypair(second, OWNER_PHRASE).publicKey, ownerKeys.publicKey);
    assert.deepEqual(ownerKeys.publicKey.subarray(0, 1568), ownerKeys.mlkemPublicKey);
    assert.deepEqual(ownerKeys.publicKey.subarray(1568), ownerKeys.x25519PublicKey);
  });

  it("refuse an invalid phrase without echoing it", () => {
    assert.throws(() => deriveOwnerKemKeypair(owner, "not a phrase"), /not a valid BIP-39 phrase/);
  });
});

describe("sealDeliverable / openDeliverable", () => {
  it("round-trips a report, with content and sealed hashes", () => {
    const s = sealDeliverable(report, ownerKeys.publicKey, { name: "report.md", mime: "text/markdown" });
    assert.equal(s.mode, "hybrid");
    assert.equal(s.contentHash, deliverableSha256(report));
    assert.equal(s.sealedHash, deliverableSha256(s.sealed));
    assert.ok(s.sealed.length < report.length, "compressed before sealing");
    const opened = openDeliverableFile(ownerKeys, s.sealed, { contentHash: s.contentHash, sealedHash: s.sealedHash });
    assert.deepEqual(opened.plaintext, report);
    assert.equal(opened.name, "report.md");
    assert.equal(opened.mime, "text/markdown");
  });

  it("round-trips binary data with every codec, and the hex form of the key", () => {
    const bin = new Uint8Array(randomBytes(70_000));
    for (const codec of ["brotli", "deflate", "none"] as const) {
      const s = sealDeliverable(bin, toHex(ownerKeys.publicKey), { codec });
      assert.deepEqual(openDeliverable(ownerKeys, s.sealed, { sealedHash: s.sealedHash }), bin);
    }
  });

  it("seals the same file differently every time (fresh encapsulation), same content hash", () => {
    const a = sealDeliverable(report, ownerKeys.publicKey);
    const b = sealDeliverable(report, ownerKeys.publicKey);
    assert.notEqual(a.sealedHash, b.sealedHash);
    assert.equal(a.contentHash, b.contentHash);
  });

  it("refuses the wrong owner key", async () => {
    const other = await deriveUnifiedAccount(OTHER_PHRASE, 0);
    const otherKeys = deriveOwnerKemKeypair(other, OTHER_PHRASE);
    const s = sealDeliverable(report, ownerKeys.publicKey);
    rejectsWith(() => openDeliverable(otherKeys, s.sealed), "DECRYPTION_FAILED");
  });

  it("refuses tampered sealed bytes", () => {
    const s = sealDeliverable(report, ownerKeys.publicKey);
    const tampered = s.sealed.slice();
    tampered[tampered.length - 20]! ^= 0x01;
    rejectsWith(() => openDeliverable(ownerKeys, tampered, { sealedHash: s.sealedHash }), "SEALED_HASH_MISMATCH");
    rejectsWith(() => openDeliverable(ownerKeys, tampered), "DECRYPTION_FAILED");
    const header = s.sealed.slice();
    header[10]! ^= 0x80;
    rejectsWith(() => openDeliverable(ownerKeys, header), "DECRYPTION_FAILED");
  });

  it("refuses a file that does not match the anchored content hash", () => {
    const s = sealDeliverable(report, ownerKeys.publicKey);
    rejectsWith(() => openDeliverable(ownerKeys, s.sealed, { contentHash: deliverableSha256(new Uint8Array([1])) }), "CONTENT_HASH_MISMATCH");
  });

  it("binds the chain id", () => {
    const s = sealDeliverable(report, ownerKeys.publicKey, { chainId: "qorechain-vladi" });
    rejectsWith(() => openDeliverable(ownerKeys, s.sealed), "DECRYPTION_FAILED");
    assert.deepEqual(openDeliverable(ownerKeys, s.sealed, { chainId: "qorechain-vladi" }), report);
  });

  it("accepts a bare ML-KEM-1024 key and rejects malformed keys", () => {
    const s = sealDeliverable(report, ownerKeys.mlkemPublicKey);
    assert.equal(s.mode, "mlkem");
    assert.deepEqual(openDeliverable(ownerKeys, s.sealed), report);
    rejectsWith(() => sealDeliverable(report, new Uint8Array(1599)), "BAD_KEY");
    rejectsWith(() => sealDeliverable(report, new Uint8Array(1600)), "BAD_KEY");
    rejectsWith(() => sealDeliverable(report, "0xzz"), "BAD_KEY");
  });
});

describe("content address", () => {
  it("names the sealed hash and reads it back", () => {
    const h = deliverableSha256(report);
    assert.equal(deliverableUri(h.toUpperCase().replace("0X", "0x")), `qorax://${h}`);
    assert.equal(sealedHashFromUri(deliverableUri(h)), h);
    assert.equal(sealedHashFromUri("https://example.com"), undefined);
    assert.throws(() => deliverableUri("0x1234"));
  });

  it("local store returns only bytes that still hash to their name", () => {
    const dir = mkdtempSync(join(tmpdir(), "qorax-store-"));
    const store = localSealedStore(dir);
    const s = sealDeliverable(report, ownerKeys.publicKey);
    assert.equal(store.put(s.sealed), s.sealedHash);
    assert.deepEqual(store.get(s.sealedHash), s.sealed);
    const [name] = readdirSync(dir);
    writeFileSync(join(dir, name!), new Uint8Array([1, 2, 3]));
    assert.equal(store.get(s.sealedHash), undefined);
    assert.equal(store.get(deliverableSha256(new Uint8Array([9]))), undefined);
  });
});

describe("agent signature over the anchored message", () => {
  const registry: Address = "0x1111111111111111111111111111111111111111";
  const taskId: Hex = keccak256(toHex("task"));
  const s = sealDeliverable(report, ownerKeys.publicKey);
  const uri = deliverableUri(s.sealedHash);

  it("is the packed, domain-separated layout the contract returns", () => {
    const expected = encodePacked(
      ["string", "uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32"],
      ["qorax:deliverable:v1", 9800n, registry, taskId, s.contentHash, s.sealedHash, keccak256(toHex(uri))],
    );
    assert.deepEqual(deliverableSignBytes(9800, registry, taskId, s.contentHash, s.sealedHash, uri), hexToBytes(expected));
    assert.notDeepEqual(deliverableSignBytes(9800, registry, taskId, s.contentHash, s.sealedHash, `${uri}x`), hexToBytes(expected));
  });

  it("verifies against the agent's ML-DSA-87 key, and not once any field changes", async () => {
    const agent = await deriveUnifiedAccount(OTHER_PHRASE, 0);
    const sig = hexToBytes(signDeliverable(agent, { evmChainId: 9800 }, registry, taskId, s.contentHash, s.sealedHash, uri));
    assert.equal(sig.length, 4627);
    assert.ok(pqcVerify(agent.pqc.publicKey, deliverableSignBytes(9800, registry, taskId, s.contentHash, s.sealedHash, uri), sig));
    assert.ok(!pqcVerify(agent.pqc.publicKey, deliverableSignBytes(9801, registry, taskId, s.contentHash, s.sealedHash, uri), sig));
    assert.ok(!pqcVerify(agent.pqc.publicKey, deliverableSignBytes(9800, registry, taskId, deliverableSha256(new Uint8Array()), s.sealedHash, uri), sig));
    assert.ok(!pqcVerify(owner.pqc.publicKey, deliverableSignBytes(9800, registry, taskId, s.contentHash, s.sealedHash, uri), sig));
  });
});
