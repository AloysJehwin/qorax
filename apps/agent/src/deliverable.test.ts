import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { qoreNetwork } from "@qorax/core";
import { writeDeliverables } from "./deliverable.ts";

describe("deliverables", () => {
  it("writes a .pptx and a report with the on-chain settlement links", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qorax-deck-"));
    const tx = "0x9c461617fcbda5de4cad23f1d7c08823b15e6b9bffb5ccbfdc55b1935a95d5b6";
    const { pptxPath, reportPath } = await writeDeliverables(dir, {
      goal: "Compare Acme and Globex",
      deck: { title: "Pricing review", subtitle: "Acme vs Globex", slides: [{ title: "Pricing", bullets: ["Acme $19"] }], recommendation: "Price at $24." },
      competitors: [
        { name: "Acme", plan: "Starter", monthlyPriceUsd: 19, source: "https://example.com/acme", evidence: "Starter is $19 per month." },
        { name: "Quiet Co", plan: "No public monthly price found", monthlyPriceUsd: null, source: "" },
      ],
      research: { provider: "tavily", retrieved: "2026-11-30", note: "Live web search (Tavily) made by the Qorax gateway." },
      calls: [
        { capability: "research.competitors", amountWei: "500000000000000000", receiptId: "0x1", txHash: tx },
        { capability: "model.claude", amountWei: "100000000000000000", receiptId: "0x2", error: "ReceiptAlreadySettled" },
      ],
      net: qoreNetwork({}),
      taskId: "0xa01b64b0b55edc139ec0712747d331e5b357235be7ab1dc0a332f2aa17746e17",
      escrow: "0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0",
      mode: "scripted",
    });
    assert.equal(readFileSync(pptxPath).subarray(0, 2).toString(), "PK", "a .pptx is a zip file");
    const report = readFileSync(reportPath, "utf8");
    assert.match(report, new RegExp(`explore\\.qore\\.network/tx/${tx}`));
    assert.match(report, /Total settled: 0\.5 QOR/);
    assert.match(report, /ReceiptAlreadySettled/);
    assert.match(report, /\| Quiet Co \| - \| not published \| - \|/);
    assert.match(report, /Live web search \(Tavily\)/);
    assert.match(report, /Starter is \$19 per month/);
    assert.ok(!report.includes("$null"));
  });
});
