import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deriveUnifiedAccount } from "@qorechain/sdk";
import { deriveOwnerKemKeypair, localSealedStore, openDeliverableFile, qoreNetwork, deliverableSha256 } from "@qorax/core";
import { toHex, type Address } from "viem";
import { deliverConfigFromEnv, deliveryTxs, fileFromPath, resolveOwnerKemKey, sealAndAnchor, windowAdmits, windowTargets } from "./anchor.ts";
import { writeDeliverables } from "./deliverable.ts";

const REGISTRY: Address = "0x2222222222222222222222222222222222222222";
const DATA: Address = "0x3333333333333333333333333333333333333333";
const ESCROW: Address = "0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0";
const PHRASE = `${"abandon ".repeat(23)}art`;

describe("sealed delivery settings", () => {
  it("is on by default with the built-in testnet contracts, and env overrides them", () => {
    const cfg = deliverConfigFromEnv({}, { storeDir: "/tmp/x" });
    assert.equal(cfg?.registry, "0x79Fa108AF605bA093Dc5aa0Ad59F11a14206feB6", "DeliverableRegistry built into @qorax/core");
    assert.equal(cfg?.data, "0x9A9d641E03Bb98bd3fe78F64820A667B027bA606", "DeliverableData built into @qorax/core");
    assert.equal(cfg?.agentRegistry, "0x2349cDDF203c7b63733Cd2f2D9AEfDab02aAa749");
    assert.equal(cfg?.storeDir, "/tmp/x");
    const own = deliverConfigFromEnv({ DELIVERABLE_REGISTRY_ADDRESS: REGISTRY, DELIVERABLE_DATA_ADDRESS: DATA }, { storeDir: "/tmp/x" });
    assert.equal(own?.registry, REGISTRY);
    assert.equal(own?.data, DATA);
    assert.throws(() => deliverConfigFromEnv({ DELIVERABLE_REGISTRY_ADDRESS: "0x12" }, { storeDir: "/tmp/x" }), /0x address/);
  });

  it("has explicit off switches", () => {
    assert.equal(deliverConfigFromEnv({ SEALED_DELIVERY: "off" }, { storeDir: "/tmp/x" }), undefined);
    assert.equal(deliverConfigFromEnv({ DELIVERABLE_REGISTRY_ADDRESS: "off" }, { storeDir: "/tmp/x" }), undefined);
    assert.equal(deliverConfigFromEnv({ QORE_NETWORK: "mainnet" }, { storeDir: "/tmp/x" }), undefined, "no deployment on mainnet");
    const noData = deliverConfigFromEnv({ DELIVERABLE_DATA_ADDRESS: "off" }, { storeDir: "/tmp/x" });
    assert.ok(noData?.registry);
    assert.equal(noData?.data, undefined, "sealed bytes stay in the store");
  });

  it("widens the agent's window to the registry and DeliverableData only when delivery is on", () => {
    const cfg = deliverConfigFromEnv({ DELIVERABLE_REGISTRY_ADDRESS: REGISTRY, DELIVERABLE_DATA_ADDRESS: DATA }, { storeDir: "/tmp/x" });
    assert.deepEqual(windowTargets(ESCROW), [ESCROW]);
    assert.deepEqual(windowTargets(ESCROW, cfg), [ESCROW, REGISTRY, DATA]);
    assert.equal(deliveryTxs(undefined, 2), 0);
    assert.equal(deliveryTxs(cfg, 2), 4);
    assert.ok(windowAdmits([ESCROW.toUpperCase().replace("0X", "0x"), REGISTRY, DATA], windowTargets(ESCROW, cfg)));
    assert.ok(!windowAdmits([ESCROW], windowTargets(ESCROW, cfg)));
  });

  it("needs an owner seal key: AgentRegistry, else OWNER_MLKEM_PUBLIC_KEY", async () => {
    const net = qoreNetwork({});
    await assert.rejects(resolveOwnerKemKey(net, {}, ESCROW), /publish-key/);
    assert.deepEqual(await resolveOwnerKemKey(net, { ownerKemKey: "0xab" }, ESCROW), { key: "0xab", source: "env" });
  });
});

describe("sealAndAnchor", () => {
  it("seals a real deck and report into the content-addressed store, openable only by the owner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qorax-seal-"));
    const files = await writeDeliverables(dir, {
      goal: "Compare Acme and Globex",
      deck: { title: "Pricing review", subtitle: "Acme vs Globex", slides: [{ title: "Pricing", bullets: ["Acme $19"] }], recommendation: "Price at $24." },
      competitors: [{ name: "Acme", plan: "Starter", monthlyPriceUsd: 19, source: "https://example.com/acme" }],
      calls: [],
      net: qoreNetwork({}),
      taskId: `0x${"ab".repeat(32)}`,
      escrow: ESCROW,
      mode: "scripted",
    });
    const owner = await deriveUnifiedAccount(PHRASE, 0);
    const keys = deriveOwnerKemKeypair(owner, PHRASE);
    const storeDir = join(dir, "store");
    // No DeliverableData and no AgentRegistry lookup: this test stays off the network.
    const cfg = deliverConfigFromEnv(
      { DELIVERABLE_REGISTRY_ADDRESS: REGISTRY, DELIVERABLE_DATA_ADDRESS: "off", AGENT_REGISTRY_ADDRESS: "off", OWNER_MLKEM_PUBLIC_KEY: toHex(keys.publicKey) },
      { storeDir },
    )!;
    const steps: string[] = [];
    // No DeliverableData and anchor: false, so nothing touches a chain.
    const r = await sealAndAnchor(
      qoreNetwork({}),
      owner,
      cfg,
      { taskId: `0x${"ab".repeat(32)}`, owner: owner.evm as Address, files: [fileFromPath(files.reportPath), fileFromPath(files.pptxPath)], anchor: false },
      (kind) => steps.push(kind),
    );
    assert.deepEqual(r.failed, []);
    assert.equal(r.sealed.length, 2);
    assert.deepEqual(steps, ["sealing", "stored", "stored"]);
    const deck = r.sealed[1]!;
    assert.equal(deck.storage, "store");
    assert.ok(deck.sealedBytes < deck.plainBytes / 4, `deck sealed to ${deck.sealedBytes} of ${deck.plainBytes} bytes`);
    const bytes = localSealedStore(storeDir).get(deck.sealedHash)!;
    const opened = openDeliverableFile(keys, bytes, { contentHash: deck.contentHash, sealedHash: deck.sealedHash });
    assert.equal(opened.name, "presentation.pptx");
    assert.equal(deliverableSha256(opened.plaintext), deck.contentHash);
  });
});
