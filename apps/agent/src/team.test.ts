/**
 * The whole team against the real gateway (in process), with PolicyManager modelled in
 * memory (same hashes, rules and errors as the contract) and a stand-in for the sandbox.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { evmToQor, generatePqcKeypair } from "@qorechain/sdk";
import { NETWORKS } from "@qorechain/sdk";
import { signEnvelope, taskGrantTerms, type MessageSigner } from "@qorax/core";
import { getAddress, parseEther, type Address, type Hex } from "viem";
import { createGateway } from "../../gateway/src/app.ts";
import { CAPABILITIES } from "../../gateway/src/capabilities.ts";
import { MemoryPolicyManager, PolicyRefusal } from "../../gateway/src/memory-policy.ts";
import { analysisRequest, checkSpreadsheet, forPresentation } from "./analysis.ts";
import { writeDeliverables } from "./deliverable.ts";
import { GatewayClient } from "./gateway-client.ts";
import { runTeam, type Delegator, type TeamState } from "./team.ts";

void NETWORKS;
const CHAIN = "qorechain-diana";
const TASK: Hex = `0x${"5a".repeat(32)}`;
const PM: Address = "0x00000000000000000000000000000000000000fe";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const FIXTURE = resolve(import.meta.dirname, "../fixtures/sample-sales-fictional.csv");

interface Account extends MessageSigner {
  evm: Address;
}
const account = (n: number): Account => {
  const evm = getAddress(`0x${n.toString(16).padStart(40, "0")}`);
  return { evm, cosmos: evmToQor(evm), pqc: generatePqcKeypair() };
};
const owner = account(0xb1);
const lead = account(0xb2);
const gw = account(0xb3);
const keys = new Map([owner, lead, gw].map((a) => [a.cosmos, a.pqc.publicKey]));

/** What the sandbox would return, with the five raw sample rows the capability includes. */
function analyzeResult(input: unknown) {
  const file = (input as { file: { name: string } }).file;
  return {
    capability: "data.analyze",
    version: "1.0.0",
    mode: "code",
    input: { name: file.name, format: "csv", bytes: 4570, sha256: "f".repeat(64), sheet: null },
    rowCount: 81,
    columnCount: 8,
    truncatedRows: false,
    columns: [],
    sample: { columns: ["deal_id", "month"], rows: [["LN-0001", "2026-01"], ["LN-0002", "2026-01"]] },
    summary: {},
    tables: [{ name: "revenue_usd by plan", columns: ["plan", "revenue_usd", "avg_price_per_seat_usd"], rows: [["Team", 12065.5, 13.49], ["Business", 10200.2, 21.51], ["Starter", 9009.4, 7.91]] }],
    charts: [
      { name: "revenue_usd by month", mediaType: "image/png", bytes: 70, base64: PNG },
      { name: "revenue_usd by plan", mediaType: "image/png", bytes: 70, base64: PNG },
    ],
    result: {
      headlines: ["81 rows analysed; total revenue_usd: 31,275.12", "Largest plan by revenue_usd: Team (38.6% of the total)"],
      columns: { value: "revenue_usd", price: "price_per_seat_usd", units: "seats", time: "month", categories: ["plan", "region"] },
      category: "plan",
      pricePoints: [{ name: "Starter", avgPrice: 7.91 }, { name: "Team", avgPrice: 13.49 }, { name: "Business", avgPrice: 21.51 }],
    },
    withheldRawRows: 0,
    notes: [],
    sandbox: { backend: "docker", isolation: "test stand-in", durationMs: 5 },
  };
}

async function setup(o: { model?: boolean; budget?: string } = {}) {
  let clock = Math.floor(Date.now() / 1000);
  const now = () => clock;
  const policy = new MemoryPolicyManager({ chainId: 9800, address: PM, now });
  policy.openTask(TASK, { owner: owner.evm, agent: lead.evm, budget: parseEther("3"), perCallCap: parseEther("1"), expiresAt: clock + 3600 });
  const capIds = ["research.competitors", "docs.outline", "data.analyze", "model.claude"];
  const root = policy.recordGrant(
    owner.evm,
    taskGrantTerms({
      taskId: TASK,
      agent: lead.evm,
      capabilities: capIds.map((id) => ({ id, version: "1.0.0" })),
      budgetWei: parseEther(o.budget ?? "2"),
      perCallWei: parseEther(Number(o.budget ?? "2") < 1 ? o.budget! : "1"),
      maxCalls: 10,
      expiresAt: clock + 3600,
    }),
  );
  const analyzed: unknown[] = [];
  const { app, audit } = createGateway({
    chainId: CHAIN,
    evmChainId: 9800,
    signer: gw,
    publicKeyOf: async (a) => keys.get(a),
    upstreamApiKey: "demo_0123456789abcdef0123456789abcdef",
    ownerAddress: owner.cosmos,
    escrowAddress: "0x00000000000000000000000000000000000000e5",
    providerAddress: "0x00000000000000000000000000000000000000aa",
    policy,
    now,
    dataAnalyze: {
      manifest: {} as never,
      invoke: async (input) => {
        analyzed.push(input);
        return analyzeResult(input) as never;
      },
    },
    ...(o.model
      ? {
          callModel: async () =>
            ({
              id: "m1",
              type: "message",
              role: "assistant",
              model: "test",
              stop_reason: "tool_use",
              content: [
                {
                  type: "tool_use",
                  id: "t1",
                  name: "submit_team_plan",
                  input: { competitors: ["Notion", "Asana"], research_task: "Price Notion and Asana", analysis_task: "Revenue by plan", presentation_task: "Deck", deck_title: "Where we stand", angle: "Raise Starter" },
                },
              ],
            }) as never,
        }
      : {}),
  });
  const grant = signEnvelope(owner, {
    chainId: CHAIN,
    to: "gateway",
    type: "grant",
    taskId: TASK,
    body: { agent: lead.cosmos, capabilities: capIds, maxCalls: 10, expiresAt: clock + 3600, policyGrant: root },
  });
  const g = await app.request("/v1/grants", { method: "POST", body: JSON.stringify(grant), headers: { "content-type": "application/json" } });
  assert.equal(g.status, 200, await g.clone().text());

  /** Every request body each sender made, to check who received what. */
  const sent = new Map<string, string[]>();
  const gatewayFor = (signer: MessageSigner) =>
    new GatewayClient("http://gateway.test", signer, CHAIN, TASK, ((input: string, init?: RequestInit) => {
      sent.set(signer.cosmos, [...(sent.get(signer.cosmos) ?? []), String(init?.body ?? "")]);
      return app.request(input, init);
    }) as typeof fetch);
  const delegator: Delegator = {
    readGrant: (h) => policy.getGrant(h),
    delegate: async (parent, t) => ({ grantHash: policy.delegate(lead.evm, parent, t), url: "https://explorer.test/tx/delegate" }),
    escalate: async (parent, t) => {
      try {
        policy.delegate(lead.evm, parent, t);
        return { refused: false, reason: "accepted" };
      } catch (e) {
        if (e instanceof PolicyRefusal) return { refused: true, reason: e.message };
        throw e;
      }
    },
    revoke: async (h) => {
      policy.revoke(lead.evm, h);
      return { url: "https://explorer.test/tx/revoke" };
    },
  };
  return { app, audit, policy, root, analyzed, sent, gatewayFor, delegator, advance: (s: number) => (clock += s) };
}

const settledAll = async (r: { taskId: string; receiptId: string }) => ({ ok: true as const, txHash: `0x${r.receiptId.slice(2, 66)}` });

describe("agent team", () => {
  it("staffs three children under bounded on-chain grants; only the analysis agent gets the spreadsheet", async () => {
    const t = await setup();
    const sheet = { name: "sample-sales-fictional.csv", bytes: readFileSync(FIXTURE) };
    assert.equal(checkSpreadsheet(sheet), undefined);
    const snapshots: TeamState[] = [];
    const settled: string[] = [];
    const r = await runTeam({
      goal: "Research the pricing of my competitors Notion, Asana and ClickUp, combine it with my sales spreadsheet and prepare a deck.",
      taskId: TASK,
      lead,
      rootGrant: t.root,
      delegator: t.delegator,
      gatewayFor: t.gatewayFor,
      catalog: CAPABILITIES,
      spreadsheet: sheet,
      escalation: "simulate",
      revokeCheck: true,
      settle: async (rc) => {
        settled.push(rc.capability);
        return settledAll(rc);
      },
      onTeam: (s) => snapshots.push(s),
    });

    // The team: a lead and three children, each with its own grant and its own key.
    assert.deepEqual(r.team.agents.map((a) => a.role), ["lead", "research", "analysis", "presentation"]);
    const children = r.team.agents.slice(1);
    for (const c of children) {
      assert.ok(c.grantHash && c.grantUrl && c.keyFingerprint, `${c.role} has a grant and a key`);
      assert.equal(c.calls, 1);
    }
    assert.equal(new Set(children.map((c) => c.address)).size, 3, "a different key-committed address per child");
    const rootRecord = (await t.policy.getGrant(t.root))!;
    assert.equal(rootRecord.delegated, parseEther("1"), "0.5 + 0.25 + 0.25 QOR delegated, all within the root");

    // Refusals: the escalation (on chain), the presentation agent's reach for raw data and the revoked child.
    const why = r.team.blocked.map((b) => `${b.role}/${b.refusedBy}: ${b.reason}`);
    assert.ok(why.some((w) => /^lead\/PolicyManager: ExceedsParentBudget\(2000000000000000000, 1000000000000000000\)/.test(w)), why.join("\n"));
    assert.ok(why.some((w) => /^presentation\/gateway: .*not in the presentation agent's grant/.test(w)), why.join("\n"));
    assert.ok(why.some((w) => /^research\/PolicyManager: .*revoked/.test(w)), why.join("\n"));

    // Data flow: the spreadsheet went to the analysis agent only, and no raw row went further.
    const b64 = Buffer.from(sheet.bytes).toString("base64").slice(0, 60);
    const byRole = (role: string) => (t.sent.get(evmToQor(r.team.agents.find((a) => a.role === role)!.address as Address)) ?? []).join("\n");
    assert.ok(byRole("analysis").includes(b64));
    for (const role of ["lead", "research", "presentation"]) assert.ok(!byRole(role).includes(b64), `${role} never sent the spreadsheet`);
    assert.ok(!byRole("presentation").includes("LN-0001"), "the presentation agent never sees a raw row");
    assert.equal(t.analyzed.length, 1);
    assert.ok(!JSON.stringify(r.analysis).includes("LN-0001"), "the sample rows are dropped before the deck");

    // The lead settles every receipt (only the task's agent can charge TaskEscrow).
    assert.deepEqual(settled.sort(), ["data.analyze", "docs.outline", "research.competitors"]);
    assert.ok(r.calls.every((c) => c.txHash && c.role));
    assert.equal(r.team.agents[0]!.status, "done");
    assert.ok(snapshots.length > 5, "Mission Control gets a stream of team states");

    // The deck: research + analysis, with the sandbox's PNG charts and a native comparison chart.
    assert.ok(r.deck.slides.some((s) => s.title === "Your prices against the market"));
    const dir = mkdtempSync(join(tmpdir(), "qorax-team-"));
    const files = await writeDeliverables(dir, {
      goal: "g",
      deck: r.deck,
      competitors: r.competitors,
      calls: r.calls,
      net: { chainId: CHAIN, explorer: "https://explore.qore.network" } as never,
      taskId: TASK,
      escrow: "0x00000000000000000000000000000000000000e5",
      mode: r.mode,
      ...(r.research ? { research: r.research } : {}),
      ...(r.analysis ? { analysis: r.analysis } : {}),
      team: r.team,
    });
    const zip = readFileSync(files.pptxPath).toString("latin1");
    assert.ok((zip.match(/ppt\/media\/image-\d+-\d+\.png/g) ?? []).length >= 2, "the sandbox charts are in the deck");
    assert.ok(/ppt\/charts\/chart\d+\.xml/.test(zip), "and a native price comparison chart");
    const report = readFileSync(files.reportPath, "utf8");
    assert.match(report, /## The agent team/);
    assert.match(report, /ExceedsParentBudget/);
    assert.doesNotMatch(report, /LN-0001/);
  });

  it("plans with Claude through the gateway when a model is granted, and settles the lead's own receipt", async () => {
    const t = await setup({ model: true });
    const r = await runTeam({
      goal: "Price Notion and Asana for me and make a deck.",
      taskId: TASK,
      lead,
      rootGrant: t.root,
      delegator: t.delegator,
      gatewayFor: t.gatewayFor,
      catalog: CAPABILITIES,
      escalation: "off",
      settle: settledAll,
    });
    assert.equal(r.mode, "claude");
    assert.equal(r.modelTurns, 1);
    assert.equal(r.deck.title, "Where we stand");
    assert.deepEqual(r.team.agents.map((a) => a.role), ["lead", "research", "presentation"], "no spreadsheet: no analysis agent");
    assert.equal(r.team.agents[0]!.calls, 1);
    assert.ok(r.calls.some((c) => c.role === "lead" && c.capability === "model.claude" && c.txHash));
    // Claude saw no spreadsheet content: there was none, and the lead's prompt carries names only.
    assert.ok(!(t.sent.get(lead.cosmos) ?? []).join("").includes("base64"));
  });

  it("does not staff a role the lead cannot afford", async () => {
    const t = await setup({ budget: "0.6" });
    const r = await runTeam({
      goal: "Research the pricing of my competitors Acme and Globex.",
      taskId: TASK,
      lead,
      rootGrant: t.root,
      delegator: t.delegator,
      gatewayFor: t.gatewayFor,
      catalog: CAPABILITIES,
      spreadsheet: { name: "s.csv", bytes: Buffer.from("plan,revenue\nA,1\n") },
      escalation: "off",
    });
    // 0.6 QOR: research (0.5) fits, then nothing else does.
    assert.deepEqual(r.team.agents.map((a) => a.role), ["lead", "research"]);
    assert.ok(r.calls.every((c) => c.error === "not settled"));
  });
});

describe("analysis hand-off", () => {
  it("drops the raw sample and keeps aggregates, charts and price points", () => {
    const p = forPresentation(analyzeResult({ file: { name: "x.csv" } }));
    assert.ok(!JSON.stringify(p).includes("LN-0001"));
    assert.equal(p.charts.length, 2);
    assert.deepEqual(p.pricePoints.map((x) => x.name), ["Starter", "Team", "Business"]);
    assert.equal(p.priceColumn, "price_per_seat_usd");
  });

  it("sends the file and the fixed program, and checks uploads before any money moves", () => {
    const req = analysisRequest({ name: "s.csv", bytes: Buffer.from("a,b\n1,2\n") });
    assert.equal((req.file as { base64: string }).base64, Buffer.from("a,b\n1,2\n").toString("base64"));
    assert.match(String(req.code), /save_chart/);
    assert.match(checkSpreadsheet({ name: "x.exe", bytes: Buffer.from("a") }) ?? "", /\.csv or \.xlsx/);
    assert.match(checkSpreadsheet({ name: "x.xlsx", bytes: Buffer.from("a,b") }) ?? "", /not a valid workbook/);
    assert.match(checkSpreadsheet({ name: "x.csv", bytes: Uint8Array.from([0xff, 0xfe, 0x00]) }) ?? "", /UTF-8|not text/);
    assert.match(checkSpreadsheet({ name: "x.csv", bytes: new Uint8Array(2 * 1024 * 1024) }) ?? "", /larger than/);
  });
});
