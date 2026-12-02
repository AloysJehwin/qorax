import assert from "node:assert/strict";
import { test } from "node:test";
import { pairId, type PriceReport } from "@qorax/core";
import { guardianRoutes, validateSession, type GuardianApiDeps } from "./api.ts";
import { GuardianHistory } from "./history.ts";
import { openMandateProposal, sealMandateProposal, validateMandateDraft } from "./proposal.ts";
import { runSession, type ExecArgs, type GuardianPorts, type VaultRead } from "./runner.ts";
import { GUARDIAN_EVENT_TYPES, type Decision, type GuardianEvent, type Hex, type Mandate, type OracleTick, type PoolRef, type Position } from "./types.ts";
import type { GuardianViews } from "./views.ts";

const E = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;
const P = (n: number) => BigInt(Math.round(n * 1e8));
const ADDR = (c: string) => `0x${c.repeat(40)}` as Hex;

/** A fake world: a pool, an oracle, a vault that enforces the per-tx cap like the contract. */
function fakePorts(o: { oracle?: number[]; pool?: { r0: number; r1: number }; budget?: bigint } = {}) {
  let seq = 0;
  const oracle = o.oracle ?? [1650];
  const pool = { reserve0: E(o.pool?.r0 ?? 200), reserve1: E(o.pool?.r1 ?? 335_000) };
  const vault: VaultRead = {
    address: ADDR("a"),
    owner: ADDR("b"),
    executor: ADDR("c"),
    expiresAt: 2_000_000_000n,
    maxTradeQuotePerTx: E(1000),
    maxTradeQuotePerDay: E(3000),
    remainingToday: E(3000),
    spentToday: 0n,
    maxSlippageBps: 150,
    cashOutBelowPrice: P(1340.73),
    dataBudgetWei: o.budget ?? 50_000_000_000_000_000n,
    mandateVersion: 1n,
    paused: false,
    pool: ADDR("d"),
    balances: { qeth: E(5), qusd: E(10_000) },
  };
  const calls = { trades: 0, mined: 0, flush: 0, sealed: 0, sims: [] as ExecArgs[] };
  const vaultAnswer = (a: ExecArgs) => {
    const quote = a.zeroForOne ? (a.amountIn * a.report.price) / 100_000_000n : a.amountIn;
    return quote > vault.maxTradeQuotePerTx ? `OverPerTxCap(${quote}, ${vault.maxTradeQuotePerTx})` : null;
  };
  let t = 1_800_000_000_000;
  const ports: GuardianPorts = {
    priceWei: 2_000_000_000_000_000n,
    now: () => t,
    sleep: async (ms) => void (t += ms),
    setup: async () => [{ step: "l2-balance", detail: "covered" }],
    readVault: async () => ({ ...vault }),
    buyPrice: async () => {
      const price = oracle[Math.min(seq, oracle.length - 1)]!;
      seq++;
      const report: PriceReport = { pair: pairId("ETH/USD"), price: P(price), timestamp: BigInt(Math.floor(t / 1000)), round: BigInt(t), sourcesHash: `0x${"0".repeat(64)}` };
      return { report, signature: "0x01", priceE8: P(price), signer: ADDR("e"), verified: true, costWei: 2_000_000_000_000_000n, receipt: { capability: "oracle.price", txId: `0x${seq.toString(16).padStart(64, "0")}`, amountWei: "2000000000000000", sequencedAt: 1, status: "sequenced" } };
    },
    buySnapshot: async () => ({
      block: 100 + seq,
      reserve0: pool.reserve0,
      reserve1: pool.reserve1,
      spotE8: (pool.reserve1 * 100_000_000n) / pool.reserve0,
      verified: true,
      costWei: 2_000_000_000_000_000n,
      receipt: { capability: "pool.snapshot", txId: `0x${(1000 + seq).toString(16).padStart(64, "0")}`, amountWei: "2000000000000000", sequencedAt: 1, status: "sequenced" },
    }),
    simulateRebalance: async (a) => {
      calls.sims.push(a);
      return vaultAnswer(a);
    },
    simulateCashOut: async () => null,
    rebalance: async (a) => {
      calls.trades++;
      vault.remainingToday -= E(1000);
      return { txHash: `0x${"7".repeat(64)}`, url: "https://explore.test/tx/7", gasUsed: 368_000n, costWei: 41_000_000_000_000_000n, amountIn: a.amountIn, amountOut: a.minOut, oraclePrice: a.report.price, executionPrice: a.report.price, spentToday: E(1000) };
    },
    cashOut: async () => {
      throw new Error("not in this test");
    },
    mineRefusal: async () => {
      calls.mined++;
      return { txHash: `0x${"9".repeat(64)}`, url: "https://explore.test/tx/9", gasUsed: 300_000n, costWei: 22_000_000_000_000_000n, status: "reverted" as const };
    },
    risk: async (rows) => ({ ok: true, backend: "fake", result: { ticks: rows.length } }),
    batches: async () => [{ index: 7, postedTx: `0x${"b".repeat(64)}`, postedAt: Math.floor(t / 1000), status: "pending" as const, payments: 4 }],
    receipts: async (ids) => new Map(ids.map((id) => [id.toLowerCase(), { status: "posted" as const, batchIndex: 7 }])),
    flush: async () => void calls.flush++,
    seal: async () => {
      calls.sealed++;
      return { tokenId: "42", registry: ADDR("f"), txHash: `0x${"5".repeat(64)}`, url: "https://explore.test/tx/5", taskId: `0x${"6".repeat(64)}`, contentHash: `0x${"1".repeat(64)}`, sealedHash: `0x${"2".repeat(64)}`, bytes: 100, sealedBytes: 200 };
    },
  };
  return { ports, calls, vault };
}

test("a session: ticks, a capped rebalance, the probe refused and mined, L2 batch, sealed report, done", async () => {
  const { ports, calls } = fakePorts({ oracle: [1650] }); // pool ~1675: 150 bps above
  const events: GuardianEvent[] = [];
  const s = await runSession(ports, { minutes: 1, tickSeconds: 10, probe: "mine", probeAtTick: 2, maxTrades: 1, riskEvery: 3 }, (e) => events.push(e));
  const types = new Set(events.map((e) => e.type));
  for (const t of ["setup", "tick", "snapshot", "analysis", "decision", "trade", "refusal", "l2batch", "sealed", "done"] as const) assert.ok(types.has(t), `missing ${t}`);
  for (const e of events) {
    assert.ok(GUARDIAN_EVENT_TYPES.includes(e.type));
    assert.equal(typeof e.at, "number");
    assert.equal(e.sessionId, s.sessionId);
  }
  assert.equal(s.ticks, 6);
  assert.equal(s.trades, 1);
  assert.equal(calls.trades, 1);
  // The only trade asked for was inside the per-tx cap; the vault saw one oversized request: the probe.
  const oversized = calls.sims.filter((a) => (a.zeroForOne ? (a.amountIn * a.report.price) / 100_000_000n : a.amountIn) > E(1000));
  assert.equal(oversized.length, 1);
  assert.equal(calls.mined, 1);
  const refusals = events.filter((e): e is Extract<GuardianEvent, { type: "refusal" }> => e.type === "refusal");
  assert.deepEqual(
    refusals.map((r) => [r.source, r.probe]),
    [
      ["simulation", true],
      ["chain", true],
    ],
  );
  assert.match(refusals[1]!.plain, /per-transaction cap/);
  assert.equal(calls.flush, 1);
  assert.equal(s.sealed?.tokenId, "42");
  assert.deepEqual(s.l2Batches, [7]);
  assert.equal(s.riskRuns.ok, 2);
  // Every decision was sealed into the report token.
  const decisions = events.filter((e) => e.type === "decision");
  assert.ok(decisions.length >= 3);
  const tick = events.find((e) => e.type === "tick") as Extract<GuardianEvent, { type: "tick" }>;
  assert.equal(tick.pair, "ETH/USD");
  assert.equal(tick.costUqor, "2000");
  assert.ok(tick.l2 && tick.l2.txId.startsWith("0x"));
  assert.equal(typeof tick.deviationBps, "number");
  assert.equal(events.at(-1)!.type, "done");
});

test("the data budget stops the watcher: no purchase beyond it, then flush and seal", async () => {
  const { ports, calls } = fakePorts({ budget: 10_000_000_000_000_000n }); // 0.01 QOR = 5 calls
  const events: GuardianEvent[] = [];
  const s = await runSession(ports, { minutes: 5, tickSeconds: 5, maxTrades: 0, dataSpentWei: 2_000_000_000_000_000n }, (e) => events.push(e));
  assert.equal(s.stoppedBy, "data-budget");
  assert.equal(s.dataBudgetExhausted, true);
  assert.equal(s.ticks, 2); // 0.002 spent before + 2 ticks x 0.004 = 0.01
  assert.equal(BigInt(s.dataSpentWei), 10_000_000_000_000_000n);
  const stop = events.find((e) => e.type === "decision" && e.agent === "watcher") as Decision | undefined;
  assert.match(stop!.summary, /data budget exhausted/);
  assert.equal(calls.flush, 1);
  assert.equal(calls.sealed, 1);
});

test("a used-up data budget starts nothing: no setup, no purchase, no seal", async () => {
  const { ports, calls } = fakePorts({ budget: 3_000_000_000_000_000n });
  let setups = 0;
  const events: GuardianEvent[] = [];
  const s = await runSession({ ...ports, setup: async () => (setups++, []) }, { minutes: 1, tickSeconds: 5 }, (e) => events.push(e));
  assert.equal(s.stoppedBy, "data-budget");
  assert.equal(setups, 0);
  assert.equal(calls.sealed, 0);
  assert.deepEqual(events.map((e) => e.type), ["decision", "done"]);
});

test("history: ticks newest last, decisions newest first and sealed into the report token", () => {
  const h = new GuardianHistory();
  const sid = "0xs";
  h.record({ type: "tick", at: 1, sessionId: sid, seq: 1, id: "t1", pair: "ETH/USD", price: 1650, signer: ADDR("e"), verified: true, costUqor: "2000", l2ReceiptId: "0x1" });
  h.record({ type: "snapshot", at: 1, sessionId: sid, seq: 1, block: 1, poolPrice: 1675, reserve0: "1", reserve1: "1", verified: true, costUqor: "2000" });
  h.record({ type: "tick", at: 2, sessionId: sid, seq: 2, id: "t2", pair: "ETH/USD", price: 1651, signer: ADDR("e"), verified: true, costUqor: "2000" });
  h.record({ type: "decision", at: 3, sessionId: sid, id: "d1", agent: "analyst", action: "hold", summary: "x", withinMandate: true });
  h.record({ type: "decision", at: 4, sessionId: sid, id: "d2", agent: "executor", action: "rebalance", summary: "y", withinMandate: true, txHash: ADDR("7") });
  h.record({ type: "setup", at: 0, sessionId: sid, step: "task", detail: "" });
  h.record({ type: "sealed", at: 5, sessionId: sid, tokenId: "3", registry: ADDR("f"), txHash: ADDR("5"), url: "u", taskId: ADDR("6"), contentHash: ADDR("1"), sealedHash: ADDR("2"), bytes: 1, sealedBytes: 1 });
  const ticks: OracleTick[] = h.ticks(10);
  assert.deepEqual(ticks.map((t) => t.id), ["t1", "t2"]);
  assert.equal((ticks[0] as unknown as { type?: string }).type, undefined);
  const ds: Decision[] = h.decisions(10);
  assert.deepEqual(ds.map((d) => d.id), ["d2", "d1"]);
  assert.ok(ds.every((d) => d.tokenId === "3" && d.registry === ADDR("f")));
  const agents = h.agents(ADDR("c"));
  assert.deepEqual(agents.map((a) => a.role), ["watcher", "analyst", "executor"]);
  assert.equal(h.dataSpentWei(ADDR("a"), 0), 6_000_000_000_000_000n); // the session has no "done" yet: it still counts
});

const pool: PoolRef = { id: "qeth-qusd", address: ADDR("d"), token0: { symbol: "qETH", address: ADDR("1"), decimals: 18 }, token1: { symbol: "qUSD", address: ADDR("2"), decimals: 18 }, feeBps: 30, label: "test" };
const mandate: Mandate = {
  id: ADDR("9"),
  owner: ADDR("b"),
  vault: ADDR("a"),
  createdBlock: 1,
  expiresAt: 2_000_000_000,
  status: "active",
  txHash: ADDR("8"),
  spentToday: "0",
  dataSpentQor: "0.048",
  pool: ADDR("d"),
  maxPerTx: "1000",
  maxPerDay: "3000",
  maxSlippageBps: 150,
  cashOut: { kind: "price-below", price: "1340.73" },
  dataBudgetQor: "0.05",
  dataPerCallQor: "0.002",
  maxDataCalls: 25,
  expiryHours: 168,
};
const position: Position = { mandateId: ADDR("9"), pool, amount0: "3.87", amount1: "11868.84", valueQusd: "18270.1", updatedBlock: 5 };

function apiDeps(over: Partial<GuardianApiDeps> = {}): GuardianApiDeps {
  const history = new GuardianHistory();
  const views = {
    pools: () => [pool],
    mandates: async () => [mandate],
    positions: async () => [position],
    vaults: async () => [ADDR("a")],
    mandateSince: async () => 0,
    chainDecisions: async () => [{ id: "c1", at: 10, agent: "executor", action: "rebalance", summary: "from the vault's events", withinMandate: true, txHash: ADDR("3") }] as Decision[],
    chainTicks: async () => [],
  } as unknown as GuardianViews;
  return { mode: "local", views, history, agentEvm: ADDR("c"), maxMinutes: 30, ports: async () => fakePorts().ports, proposalKey: new Uint8Array(32).fill(7), ...over };
}

test("API: GET shapes match the console's interfaces", async () => {
  const deps = apiDeps();
  const app = guardianRoutes(async () => deps);
  const get = async (p: string) => {
    const r = await app.request(p);
    assert.equal(r.status, 200, p);
    return r.json() as Promise<unknown>;
  };
  const pools = (await get("/pools")) as PoolRef[];
  assert.deepEqual(Object.keys(pools[0]!).sort(), ["address", "feeBps", "id", "label", "token0", "token1"]);
  const ms = (await get("/mandates")) as Mandate[];
  for (const k of ["id", "owner", "vault", "createdBlock", "expiresAt", "status", "txHash", "spentToday", "dataSpentQor", "pool", "maxPerTx", "maxPerDay", "maxSlippageBps", "cashOut", "dataBudgetQor", "dataPerCallQor", "maxDataCalls", "expiryHours"]) assert.ok(k in ms[0]!, k);
  const ps = (await get("/positions")) as Position[];
  assert.deepEqual(Object.keys(ps[0]!).sort(), ["amount0", "amount1", "mandateId", "pool", "updatedBlock", "valueQusd"]);
  assert.deepEqual(await get("/ticks?pair=ETH%2FUSD&limit=200"), []);
  const ds = (await get("/decisions?limit=100")) as Decision[];
  assert.equal(ds[0]!.id, "c1"); // chain trades merged in when the history lacks them
  const ag = (await get("/agents")) as { role: string; status: string; address?: string }[];
  assert.deepEqual(ag.map((a) => a.role), ["watcher", "analyst", "executor"]);
  assert.ok(ag.every((a) => ["idle", "watching", "computing", "executing", "paused", "failed"].includes(a.status)));
});

test("API: POST /sessions streams NDJSON GuardianEvents, refuses bad input, one at a time", async () => {
  const deps = apiDeps();
  const app = guardianRoutes(async () => deps);
  const bad = await app.request("/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ minutes: 99, tickSeconds: 5 }) });
  assert.equal(bad.status, 400);
  const res = await app.request("/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ minutes: 0.5, tickSeconds: 10 }) });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /ndjson/);
  const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as GuardianEvent);
  assert.equal(lines[0]!.type, "setup");
  assert.equal(lines.at(-1)!.type, "done");
  assert.ok(lines.some((e) => e.type === "tick"));
  // The history now serves what the stream carried.
  const ticks = (await (await app.request("/ticks?limit=2")).json()) as OracleTick[];
  assert.equal(ticks.length, 2);
  assert.ok(typeof ticks[0]!.costUqor === "string");
  const stop = await app.request("/sessions/stop", { method: "POST" });
  assert.equal(stop.status, 404); // nothing running any more
});

test("API: a spawned session (local mode) relays the child's events", async () => {
  const deps = apiDeps({
    ports: undefined,
    spawn: async (req, emit) => {
      emit({ type: "setup", at: 1, sessionId: req.sessionId, step: "x", detail: "child" });
      emit({ type: "done", at: 2, sessionId: req.sessionId, summary: { sessionId: req.sessionId, vault: ADDR("a"), startedAt: 1, endedAt: 2, ticks: 0, paidCalls: 0, dataSpentWei: "0", dataBudgetWei: "0", dataBudgetExhausted: false, trades: 0, refusals: 0, decisions: 0, l2Batches: [], riskRuns: { ok: 0, attempted: 0 }, stoppedBy: "time" } });
    },
  });
  const app = guardianRoutes(async () => deps);
  const res = await app.request("/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ minutes: 1, tickSeconds: 5 }) });
  const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as GuardianEvent);
  assert.deepEqual(lines.map((e) => e.type), ["setup", "done"]);
  assert.equal(((await (await app.request("/sessions")).json()) as unknown[]).length, 1);
});

test("mandate proposals: sealed, checked, expiring; validation mirrors the vault's bounds", async () => {
  const key = new Uint8Array(32).fill(7);
  const draft = { pool: ADDR("d"), maxPerTx: "1000", maxPerDay: "3000", maxSlippageBps: 150, cashOut: { kind: "price-below" as const, price: "1340.73" }, dataBudgetQor: "0.05", dataPerCallQor: "0.002", maxDataCalls: 25, expiryHours: 168 };
  assert.equal(validateMandateDraft(draft), undefined);
  assert.match(validateMandateDraft({ ...draft, maxSlippageBps: 2001 }) ?? "", /2000/);
  assert.match(validateMandateDraft({ ...draft, maxPerDay: "10" }) ?? "", /at least maxPerTx/);
  assert.match(validateMandateDraft({ ...draft, cashOut: { kind: "drawdown", pct: 10 } }) ?? "", /only a price-below/);
  const tok = sealMandateProposal(key, { kind: "qorax-mandate-proposal", draft, createdAt: 1, approveBy: 2_000_000_000 });
  const ok = openMandateProposal(key, tok, 100);
  assert.equal(ok.ok, true);
  assert.equal(openMandateProposal(new Uint8Array(32), tok, 100).ok, false);
  assert.equal(openMandateProposal(key, `${tok.split(".")[0]}x.${tok.split(".")[1]}`, 100).ok, false);
  assert.equal(openMandateProposal(key, tok, 2_000_000_001).ok, false);
  const app = guardianRoutes(async () => apiDeps());
  const r = (await (await app.request(`/proposals/${tok}`)).json()) as { ok: boolean; note: string };
  assert.equal(r.ok, true);
  assert.match(r.note, /your own wallet/);
  assert.equal(validateSession({ minutes: 5, tickSeconds: 2 }, 30), "tickSeconds must be 3 to 120");
});
