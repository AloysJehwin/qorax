import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evmToQor } from "@qorechain/sdk";
import { keccak256, parseEther, toHex, type Address, type Hex } from "viem";
import { qoreNetwork, versionKey } from "@qorax/core";
import { analyze } from "./analyze.ts";
import type { Charge, Facts, GrantFact, Opened } from "./collect.ts";

const net = qoreNetwork({});
const ESCROW = "0x1Ef2aB130d4E50C80C510C2c3a9485f6896569C0" as Address;
const OWNER = "0x00000000000000000000000000000000000000a1" as Address;
const AGENT = "0x00000000000000000000000000000000000000a2" as Address;
const GATEWAY = "0x00000000000000000000000000000000000000a3" as Address;
const PROVIDER = "0x00000000000000000000000000000000000000b0" as Address;
const ATTACKER = "0x00000000000000000000000000000000000000ee" as Address;
const NOW = 1_800_000_000;
const id = (s: string) => keccak256(toHex(s));
const tx = (s: string) => keccak256(toHex(`tx ${s}`));

function opened(task: string, budget = "3", perCall = "1", expiresAt = NOW + 3600): Opened {
  return { taskId: id(task), owner: OWNER, agent: AGENT, gateway: GATEWAY, budget: parseEther(budget), perCallCap: parseEther(perCall), expiresAt: BigInt(expiresAt), block: 100n, tx: tx(`open ${task}`) };
}
function charge(task: string, receipt: string, amount: string, block = 110n, provider = PROVIDER): Charge {
  return { taskId: id(task), receiptId: id(receipt), provider, amount: parseEther(amount), resultHash: id(`r ${receipt}`), block, tx: tx(`charge ${receipt}`) };
}

/** A healthy world: one task, two settled receipts, closed with the right refund. */
function facts(over: (f: Facts) => void = () => {}): Facts {
  const f: Facts = {
    net,
    escrowAddress: ESCROW,
    registries: null,
    head: { block: 200n, time: NOW },
    scan: { from: 0n, to: 200n, chunks: 1, complete: true },
    escrow: {
      opened: [opened("t1")],
      approved: [{ taskId: id("t1"), provider: PROVIDER }],
      charges: [charge("t1", "a", "0.5"), charge("t1", "b", "0.25")],
      closed: [{ taskId: id("t1"), refund: parseEther("2.25"), block: 120n, tx: tx("close t1") }],
      states: { [id("t1")]: { budget: 0n, spent: parseEther("0.75"), closed: true, expiresAt: NOW + 3600 } },
      signatures: { [tx("charge a")]: { verdict: "verified" }, [tx("charge b")]: { verdict: "verified" } },
      chargeTimes: {},
      local: [],
      reported: [],
    },
    registry: { capabilities: [], identities: [], events: [] },
    policy: { grants: [], anchors: [] },
    auth: { links: [], windows: [] },
    accounts: [],
    gateway: { source: "test", reachable: true, events: [] },
    x402: [],
    rollup: { mode: "simulated", rollupId: null, audits: [], frauds: [], note: "" },
    rollupLinks: [],
    notes: [],
    rpc: { calls: 0, rateLimited: 0 },
  };
  over(f);
  return f;
}
const ids = (r: ReturnType<typeof analyze>) => r.findings.map((f) => f.id);
const has = (r: ReturnType<typeof analyze>, prefix: string) => r.findings.find((f) => f.id.startsWith(prefix));

describe("sentinel: receipts and TaskEscrow", () => {
  it("passes a consistent task with no findings above info", () => {
    const r = analyze(facts());
    assert.deepEqual(r.findings.filter((f) => f.severity !== "info"), []);
    assert.equal(r.summary.checks, r.summary.checksPassed, JSON.stringify(r.checks.filter((c) => !c.ok)));
    assert.equal(r.escrow.tasks[0]!.spentWei, parseEther("0.75").toString());
    assert.equal(r.escrow.signatures.verified, 2);
  });

  it("flags spending over the budget, over the per-call cap and to an unapproved provider", () => {
    const r = analyze(
      facts((f) => {
        f.escrow.charges.push(charge("t1", "c", "2"), charge("t1", "d", "1", 111n, ATTACKER));
        f.escrow.closed = [];
        f.escrow.states = {};
      }),
    );
    assert.equal(has(r, "receipts:overspend")?.severity, "critical");
    assert.equal(has(r, "receipts:overcap")?.severity, "critical");
    assert.equal(has(r, "receipts:provider")?.severity, "critical");
    assert.ok(r.checks.some((c) => c.name.startsWith("spent ≤ budget") && !c.ok));
    assert.ok(has(r, "receipts:book"), "the rollup accounting rule refuses the same charges");
  });

  it("flags a close whose refund is wrong and a contract state that disagrees with its events", () => {
    const r = analyze(
      facts((f) => {
        f.escrow.closed[0]!.refund = parseEther("3");
        f.escrow.states[id("t1")] = { budget: 0n, spent: parseEther("0.5"), closed: true, expiresAt: NOW };
      }),
    );
    assert.equal(has(r, "receipts:refund")?.severity, "high");
    assert.equal(has(r, "receipts:state")?.severity, "high");
  });

  it("flags a receipt paid twice: in TaskEscrow twice, anchored and settled, and on the rollup", () => {
    const r = analyze(
      facts((f) => {
        f.escrow.charges.push({ ...charge("t1", "a", "0.5"), tx: tx("again") });
        f.escrow.closed = [];
        f.escrow.states = {};
        f.policy.anchors.push({ receiptId: id("b"), signer: GATEWAY, commitment: id("c"), block: 150n, tx: tx("anchor"), settledInEscrow: true });
        f.rollupLinks.push({ receiptId: id("a"), taskId: "aa", status: "final", source: "demo.json" });
      }),
    );
    assert.equal(has(r, "receipts:double")?.severity, "critical");
    assert.equal(has(r, "receipts:venue")?.severity, "high");
    assert.equal(has(r, "receipts:rollup")?.severity, "high");
    assert.ok(r.checks.some((c) => c.name.startsWith("each receipt paid once") && !c.ok));
  });

  it("reports a gateway signature that fails off-chain re-verification", () => {
    const r = analyze(facts((f) => (f.escrow.signatures[tx("charge b")] = { verdict: "failed", reason: "bad" })));
    assert.equal(has(r, "receipts:sig")?.severity, "high");
    assert.equal(r.escrow.signatures.failed, 1);
  });

  it("flags an edited saved receipt and a settlement the control API invented", () => {
    const r = analyze(
      facts((f) => {
        f.escrow.local.push({ file: "x.json", taskId: id("t1"), receiptId: id("z"), provider: ATTACKER, amountWei: 1n, escrow: ESCROW, signature: "failed" });
        f.escrow.reported.push({ taskId: id("t1"), capability: "docs.outline", txHash: tx("never") });
      }),
    );
    assert.equal(has(r, "receipts:local")?.severity, "high");
    assert.equal(has(r, "receipts:reported")?.severity, "high");
  });

  it("notes an expired open task whose budget is idle", () => {
    const r = analyze(
      facts((f) => {
        f.escrow.opened = [opened("t1", "3", "1", NOW - 10)];
        f.escrow.closed = [];
        f.escrow.states = { [id("t1")]: { budget: parseEther("2.25"), spent: parseEther("0.75"), closed: false, expiresAt: NOW - 10 } };
      }),
    );
    assert.equal(has(r, "authorizations:idle")?.severity, "low");
    assert.equal(r.authorizations.openTasks, 1);
  });
});

describe("sentinel: registry, policy, authorizations, gateway, rollup", () => {
  it("flags stored manifest bytes that do not match, and gateway code that changed since publishing", () => {
    const r = analyze(
      facts((f) => {
        f.registry.capabilities.push(
          { capabilityId: "research.competitors", version: "1.0.0", status: "active", latest: true, priceWei: "1", providerAgentId: "2", providerId: "qor1x", manifestHash: id("m"), storedBytesMatch: true, artifactHash: id("old"), codeMatches: false, publishedAt: 1 },
          { capabilityId: "docs.outline", version: "1.0.0", status: "active", latest: true, priceWei: "1", providerAgentId: "2", providerId: "qor1x", manifestHash: id("n"), storedBytesMatch: false, publishedAt: 1 },
        );
      }),
    );
    assert.equal(has(r, "registry:code:research.competitors@1.0.0")?.severity, "high");
    assert.equal(has(r, "registry:bytes:docs.outline@1.0.0")?.severity, "critical");
  });

  it("flags activity under a revoked or expired grant, from the chain and from the gateway audit", () => {
    const grant: GrantFact = {
      grantHash: id("g1"),
      taskId: id("t1"),
      owner: OWNER,
      issuer: OWNER,
      agent: AGENT,
      parent: `0x${"00".repeat(32)}` as Hex,
      depth: 0,
      revoked: true,
      active: false,
      maxCalls: 5,
      expiresAt: NOW + 3600,
      budget: parseEther("1"),
      perCallCap: parseEther("1"),
      capabilities: [versionKey("docs.outline", "1.0.0")],
      recordedBlock: 90n,
      recordedTx: tx("grant"),
      revokedBlock: 105n,
      revokedTx: tx("revoke"),
      revokedAt: NOW - 100,
    };
    const r = analyze(
      facts((f) => {
        f.policy.grants.push(grant);
        f.gateway.events.push({ id: 7, at: new Date((NOW - 50) * 1000).toISOString(), kind: "invoke", taskId: id("t1"), actor: evmToQor(AGENT), message: "docs.outline served" });
      }),
    );
    assert.equal(r.findings.filter((x) => x.id.startsWith("policy:unauthorized-charge")).length, 2, "both charges came after block 105");
    assert.ok(has(r, "policy:gateway-after"));
    assert.ok(r.checks.some((c) => c.area === "policy" && !c.ok));
    assert.deepEqual(r.policy.grants[0]!.capabilities, [versionKey("docs.outline", "1.0.0").slice(0, 10) + "…" + versionKey("docs.outline", "1.0.0").slice(-8)]);

    // A revoked child while its parent (or a sibling) is still live: the task stays authorized.
    const parent: GrantFact = { ...grant, grantHash: id("root"), revoked: false, active: true, revokedBlock: undefined, revokedTx: undefined, revokedAt: undefined };
    const child: GrantFact = { ...grant, parent: id("root"), depth: 1, agent: ATTACKER };
    const ok = analyze(facts((f) => f.policy.grants.push(parent, child)));
    assert.equal(ok.findings.filter((x) => x.area === "policy").length, 0, JSON.stringify(ok.findings));
    // Revoking the root deactivates the child too (isActive walks up the chain).
    const rootRevoked = analyze(facts((f) => f.policy.grants.push({ ...parent, revoked: true, revokedBlock: 105n, revokedAt: NOW - 100 }, { ...child, revoked: false, revokedBlock: undefined, revokedAt: undefined })));
    assert.equal(rootRevoked.findings.filter((x) => x.id.startsWith("policy:unauthorized-charge")).length, 2);
  });

  it("flags an unscoped agent window and a linked key without limits", () => {
    const r = analyze(
      facts((f) => {
        f.auth.windows.push({ role: "agent", address: "qor1agent", found: true, live: true, remainingTxs: "5", remainingBlocks: "100", remainingValueUqor: "1000000", allowedTargets: [], nativeOnly: false });
        f.auth.windows.push({ role: "owner", address: "qor1owner", found: true, live: true, remainingTxs: "1", remainingBlocks: "10", remainingValueUqor: "1", allowedTargets: [ESCROW], nativeOnly: false });
        f.auth.links.push({ owner: "qor1owner", pubkeyHex: "ab".repeat(32), label: "x", permissions: ["send"], expiresAt: NOW + 10, revoked: false, active: true });
      }),
    );
    assert.equal(has(r, "authorizations:unscoped")?.severity, "medium");
    assert.equal(has(r, "authorizations:nolimit")?.severity, "high");
    assert.equal(r.authorizations.liveWindows, 2);
  });

  it("groups the gateway's refusals, redactions and egress blocks", () => {
    const ev = (i: number, kind: string, message: string, actor?: string) => ({ id: i, at: new Date().toISOString(), kind, message, ...(actor ? { actor } : {}) });
    const r = analyze(
      facts((f) => {
        f.gateway.events.push(
          ev(1, "redacted", "removed 3 credential(s) from the research.competitors response"),
          ev(2, "blocked", "research.competitors: egress blocked: api.tavily.com resolves to 169.254.169.254"),
          ev(3, "blocked", "x402 payment refused for docs.outline: payment envelope: replayed nonce", "x402"),
          ev(4, "blocked", 'invoke blocked: capability "model.claude" is not in the grant', "qor1agent"),
          ev(5, "blocked", 'vault refused a credential to docs.outline for evil.example: no credential', "vault"),
        );
      }),
    );
    assert.ok(has(r, "gateway:redacted") && has(r, "gateway:egress") && has(r, "gateway:x402") && has(r, "gateway:refused") && has(r, "gateway:vault"));
    assert.equal(r.gateway.counts.blocked, 4);
    assert.equal(r.gateway.counts.egressBlocks, 1);
  });

  it("raises a watchtower verdict that is not valid", () => {
    const r = analyze(facts((f) => f.rollup.audits.push({ rollupId: "r1", checkedAt: "now", verdicts: { valid: 3, fraud: 1 } })));
    assert.equal(has(r, "rollup:audit")?.severity, "high");
  });

  it("computes provider earnings from Charged events and x402 transfers", () => {
    const r = analyze(facts((f) => f.x402.push({ provider: PROVIDER, payments: [{ tx: "0x1", amountWei: parseEther("0.5").toString(), from: AGENT, height: "1", at: "t" }], source: "test" })));
    const e = r.earnings.find((x) => x.provider.toLowerCase() === PROVIDER.toLowerCase())!;
    assert.equal(e.escrow.count, 2);
    assert.equal(e.escrow.totalWei, parseEther("0.75").toString());
    assert.equal(e.x402.count, 1);
    assert.deepEqual(e.escrow.byPrice, { "0.5 QOR": 1, "0.25 QOR": 1 });
  });

  it("gives every finding a stable id, so watch mode alerts once", () => {
    const a = ids(analyze(facts((f) => f.escrow.charges.push(charge("t1", "c", "2")))));
    const b = ids(analyze(facts((f) => f.escrow.charges.push(charge("t1", "c", "2")))));
    assert.deepEqual(a, b);
  });
});
