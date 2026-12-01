import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gatewayConcurrencyRun } from "./concurrency.ts";

describe("gateway call reservation under concurrency", () => {
  it("serves at most maxCalls of 20 simultaneous invokes, and signs receipts only for those", async () => {
    const r = await gatewayConcurrencyRun({ attempts: 20, maxCalls: 3, providerDelayMs: 40 });
    assert.equal(r.served, 3);
    assert.equal(r.refused, 17);
    assert.equal(r.providerCalls, 3, "the provider was called only for reserved calls");
    assert.equal(r.receiptsWei, r.allowedWei);
  });
});
