import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executionRefusal } from "./agent-link.ts";

// The events of a real refused payment on qorechain-diana (tx 324EBF4F…7310, 2026-12-01):
// code 0, the relayer paid the fee, the owner's money did not move.
const refused = [
  { type: "tx", attributes: [{ key: "fee", value: "120000uqor" }] },
  {
    type: "abstractaccount_execution_failed",
    attributes: [
      { key: "account", value: "qor1uc824fpypvht8gafxf0gz000zte7vvk5puphaw" },
      { key: "lane", value: "cosmos" },
      { key: "nonce", value: "0" },
      { key: "reason", value: "per-tx limit 1000000uqor exceeded (attempted 2000000): spending limit exceeded" },
    ],
  },
];

describe("agent payments: reading the chain's verdict", () => {
  it("reports a code-0 transaction with a failed execution as refused, with the chain's reason", () => {
    assert.equal(executionRefusal(refused), "per-tx limit 1000000uqor exceeded (attempted 2000000): spending limit exceeded");
  });
  it("reports a payment without a failure event as executed", () => {
    assert.equal(executionRefusal([{ type: "transfer", attributes: [{ key: "amount", value: "10000uqor" }] }]), undefined);
  });
});
