import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BackendError, BackendMissing, backend, ndjsonSplitter } from "./backend.ts";
import { ETH_USD_PAIR_ID, decodeOracleLatest, decodePrice1e8, oracleLatest } from "./onchain.ts";
import {
  V1_CHALLENGES,
  analysisFromEvent,
  challengesFromBatches,
  costPerCharge,
  decisionFromEvent,
  guardianApi,
  guardianSourcesFrom,
  l2Api,
  l2SourceFrom,
  mapL2Batch,
  mapL2Exit,
  mapL2Info,
  mapL2Receipt,
  normalizeEvent,
  tickFromEvent,
  toMs,
  txOf,
  type GuardianEvent,
  type SeqBatch,
  type SeqExit,
  type SeqReceipt,
} from "./guardianApi.ts";

/* ------------------------------------------------------------------ fixtures (wire shapes from apps/rollup and the runner) */

const AGENT = "0x0885c0b3D5E0e1E3c2f1F2B3E7b1e1A8F1d26219";
const GATEWAY = "0x80E5e1A2c3B4d5E6f708192a3B4c5D6e7F80F68f";
const ROLLUP = "0x2652dc813cB5A86c2FC3c3606D4b8bC024212d35";

const BATCHES: SeqBatch[] = [
  { index: 2, stateRoot: "0xaa", txCount: 1, postedTx: "0x02", postedAt: 1_764_600_000, finalAt: 1_764_600_600, status: "pending", payments: 50, dataBytes: 4718, gasUsed: "474565", feeWei: "53400000000000000", url: "https://explore.qore.network/tx/0x02" },
  { index: 1, stateRoot: "0xbb", txCount: 1, postedTx: "0x01", postedAt: 1_764_599_000, finalAt: 1_764_599_600, status: "rejected" },
  { index: 0, stateRoot: "0xcc", txCount: 2, postedTx: "0x", postedAt: 1_764_598_000, finalAt: 1_764_598_600, status: "final", payments: 20, feeWei: "56000000000000000" },
];

const RECEIPT: SeqReceipt = {
  txId: "0xr1",
  payer: AGENT,
  payee: GATEWAY,
  amountWei: "1000000000000000",
  memo: "demo.tick",
  sequencedAt: 1_764_600_100,
  batchIndex: 2,
  status: "posted",
  signature: "0xdeadbeef",
};

const EXIT: SeqExit = {
  exitId: "19:0",
  batchIndex: 19,
  withdrawalIndex: 0,
  account: GATEWAY,
  recipient: GATEWAY,
  amountWei: "239000000000000000",
  nonce: "0",
  proof: [],
  claimableAt: 1_764_600_000,
  final: true,
};

/** A fetch that answers from a table of path -> (status, body). */
function fakeFetch(table: Record<string, [number, unknown] | ((init?: RequestInit) => [number, unknown])>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, ...(init ? { init } : {}) });
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const hit = table[path];
    if (!hit) return new Response(JSON.stringify({ error: `no route ${path}` }), { status: 404 });
    const [status, body] = typeof hit === "function" ? hit(init) : hit;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { f, calls };
}

/* ------------------------------------------------------------------ backend */

describe("backend", () => {
  it("turns a 404 into BackendMissing, and a refused write into BackendError", async () => {
    const { f } = fakeFetch({ "/api/guardian/sessions/stop": [403, { ok: false, reason: "access code required" }] });
    const b = backend({ base: "http://x", fetch: f });
    await assert.rejects(b.get("/api/guardian/pools"), (e: unknown) => e instanceof BackendMissing && /answered 404/.test(e.message));
    await assert.rejects(b.post("/api/guardian/sessions/stop", {}), (e: unknown) => e instanceof BackendError && e.message === "access code required");
  });

  it("reports an unreachable backend as missing", async () => {
    const b = backend({ base: "http://x", fetch: (async () => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch });
    await assert.rejects(b.get("/api/l2/info"), (e: unknown) => e instanceof BackendMissing && e.status === "unreachable");
  });

  it("keeps a 404 for an unknown record as an error, not a missing endpoint", async () => {
    const { f } = fakeFetch({ "/api/l2/exit/9%3A9": [404, { error: "unknown exit (not batched yet?)" }] });
    // the table key is matched literally; register the unknown-exit answer
    const b = backend({ base: "", fetch: f });
    await assert.rejects(l2Api(b).exit("9:9"), (e: unknown) => e instanceof BackendError && /unknown exit/.test(e.message));
  });

  it("sends the access code on writes only", async () => {
    const { f, calls } = fakeFetch({ "/api/guardian/sessions/stop": [200, { ok: true }], "/api/guardian/agents": [200, []] });
    const b = backend({ base: "", fetch: f, accessCode: () => "s3cret" });
    await b.get("/api/guardian/agents");
    await b.post("/api/guardian/sessions/stop", {});
    assert.equal((calls[0]!.init?.headers as Record<string, string> | undefined)?.["x-qorax-access"], undefined);
    assert.equal((calls[1]!.init?.headers as Record<string, string>)["x-qorax-access"], "s3cret");
  });

  it("splits NDJSON across chunk boundaries", () => {
    const s = ndjsonSplitter();
    assert.deepEqual(s.push('{"type":"tick","at":1}\n{"type":"ana'), [{ type: "tick", at: 1 }]);
    assert.deepEqual(s.push('lysis","at":2}\n\n'), [{ type: "analysis", at: 2 }]);
    assert.deepEqual(s.push('{"type":"done","at":3}'), []);
    assert.deepEqual(s.flush(), [{ type: "done", at: 3 }]);
    const bad = ndjsonSplitter().push("not json\n");
    assert.equal((bad[0] as { type: string }).type, "error");
  });
});

/* ------------------------------------------------------------------ guardian fetchers */

describe("guardian fetchers", () => {
  it("call the runner's endpoints with the right query", async () => {
    const tick = { id: "t1", at: 1_764_600_000_000, pair: "ETH/USD", price: 3012.5, signer: "0x01", verified: true, l2: { txId: "0xr1", status: "sequenced" }, poolPrice: 3010, deviationBps: 8 };
    const { f, calls } = fakeFetch({
      "/api/guardian/ticks?pair=ETH%2FUSD&limit=200": [200, [tick]],
      "/api/guardian/decisions?limit=100": [200, []],
      "/api/guardian/pools": [200, [{ id: "p", address: "0xA0b6DDF5900D983BcEC923198244c4c46B5a4505", token0: { symbol: "qETH", address: "0x1", decimals: 18 }, token1: { symbol: "qUSD", address: "0x2", decimals: 18 }, feeBps: 30, label: "qETH / qUSD" }]],
    });
    const g = guardianSourcesFrom(guardianApi(backend({ base: "", fetch: f })));
    const ticks = await g.oracleTicks!("ETH/USD", 200);
    assert.equal(ticks[0]!.l2?.status, "sequenced");
    assert.equal(ticks[0]!.deviationBps, 8);
    assert.deepEqual(await g.decisions!(), []);
    assert.equal((await g.pools!())[0]!.feeBps, 30);
    assert.equal(calls[0]!.url, "/api/guardian/ticks?pair=ETH%2FUSD&limit=200");
    await assert.rejects(g.mandates!(), BackendMissing);
  });

  it("streams a session as events and refuses without the access code", async () => {
    const lines = [
      { type: "tick", at: "2026-12-01T22:00:00Z", tick: { price: 3000, pair: "ETH/USD", verified: true, costUqor: "1000", l2: { txId: "0xr1", status: "sequenced" } } },
      { type: "done", at: 1_764_626_400 },
    ];
    const ok = (async () => new Response(lines.map((l) => JSON.stringify(l)).join("\n"), { status: 200, headers: { "content-type": "application/x-ndjson" } })) as unknown as typeof fetch;
    const got: GuardianEvent[] = [];
    await guardianApi(backend({ base: "", fetch: ok })).startSession({ minutes: 5, tickSeconds: 10 }, (e) => got.push(e));
    assert.deepEqual(
      got.map((e) => e.type),
      ["tick", "done"],
    );
    assert.equal(got[0]!.at, Date.parse("2026-12-01T22:00:00Z"));
    assert.equal(got[1]!.at, 1_764_626_400_000);
    const refused = (async () => new Response(JSON.stringify({ ok: false, reason: "wrong access code" }), { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(guardianApi(backend({ base: "", fetch: refused })).startSession({ minutes: 5, tickSeconds: 10 }, () => {}), /wrong access code/);
  });
});

/* ------------------------------------------------------------------ L2 mappers */

describe("L2 mappers", () => {
  it("maps the sequencer's info and says it is not simulated", () => {
    const i = mapL2Info({ rollup: ROLLUP, chainId: 9800, sequencerId: "0xs", cosmosChainId: "qorechain-diana", challengeWindow: 600 });
    assert.equal(i.simulated, false);
    assert.equal(i.challengeWindowSec, 600);
    assert.equal(i.cosmosChainId, "qorechain-diana");
    assert.equal(i.rollupId, ROLLUP);
  });

  it("maps batches with their L1 tx, gas, fee and finality", () => {
    const b = mapL2Batch(BATCHES[0]!);
    assert.equal(b.submittedTime, 1_764_600_000);
    assert.equal(b.finalTime, 1_764_600_600);
    assert.equal(b.l1Tx, "0x02");
    assert.equal(b.l1TxUrl, "https://explore.qore.network/tx/0x02");
    assert.equal(b.feeWei, "53400000000000000");
    assert.equal(mapL2Batch(BATCHES[2]!).l1Tx, undefined, "an unreadable posted tx (0x) has no link");
  });

  it("maps receipts without claiming a browser-side signature check", () => {
    const r = mapL2Receipt(RECEIPT);
    assert.equal(r.amountUqor, "1000");
    assert.equal(r.capability, "demo.tick");
    assert.equal(r.at, 1_764_600_100_000);
    assert.equal(r.status, "posted");
    assert.equal(r.signatureVerified, false);
    assert.equal(r.sequencerSigned, true);
  });

  it("maps exits to pending, claimable or claimed", () => {
    assert.equal(mapL2Exit({ ...EXIT, final: false, claimableAt: 2_000 }, 1_000).status, "pending");
    assert.equal(mapL2Exit({ ...EXIT, final: false, claimableAt: 1_000 }, 1_000).status, "claimable");
    assert.equal(mapL2Exit({ ...EXIT, claimed: true }, 1_000).status, "claimed");
    assert.equal(mapL2Exit(EXIT, 1).amountUqor, "239000");
  });

  it("derives upheld challenges from rejected batches and keeps v1 history", () => {
    const c = challengesFromBatches(BATCHES.map(mapL2Batch), ROLLUP);
    assert.deepEqual(
      c.map((x) => [x.batchIndex, x.status, x.contract]),
      [[1, "upheld", "current"]],
    );
    assert.equal(V1_CHALLENGES[0]!.batchIndex, 21);
    assert.equal(V1_CHALLENGES[0]!.contract, "previous");
  });

  it("computes the cost per charge from batches with a fee", () => {
    const c = costPerCharge(BATCHES.map(mapL2Batch));
    assert.equal(c.payments, 70);
    assert.equal(c.batches, 2);
    assert.ok(Math.abs(c.feeQor - 0.1094) < 1e-9);
    assert.ok(Math.abs(c.perChargeQor! - 0.1094 / 70) < 1e-12);
    assert.equal(costPerCharge([]).perChargeQor, undefined);
  });

  it("merges receipts and exits of the followed accounts", async () => {
    const { f } = fakeFetch({
      [`/api/l2/receipts/${AGENT}?limit=200`]: [200, [RECEIPT]],
      [`/api/l2/receipts/${GATEWAY}?limit=200`]: [200, [RECEIPT, { ...RECEIPT, txId: "0xr0", sequencedAt: 1 }]],
      [`/api/l2/exits/${AGENT}`]: [200, []],
      [`/api/l2/exits/${GATEWAY}`]: [200, [EXIT]],
      "/api/l2/exit/19%3A0": [200, { ...EXIT, claimed: true }],
      "/api/l2/batches?limit=200": [200, BATCHES],
      "/api/l2/batches?limit=50": [200, BATCHES],
    });
    const src = l2SourceFrom(l2Api(backend({ base: "", fetch: f })), () => [AGENT, GATEWAY, AGENT.toLowerCase()], () => 1_764_700_000);
    const rs = await src.receipts!();
    assert.deepEqual(
      rs.map((r) => r.id),
      ["0xr1", "0xr0"],
    );
    const ws = await src.withdrawals!();
    assert.equal(ws[0]!.status, "claimed", "a final exit's paid state is read from exit/<id>");
    const cs = await src.challenges!();
    assert.equal(cs.length, 2);
    assert.equal((await src.batches()).length, 3);
  });
});

/* ------------------------------------------------------------------ stream events */

describe("session events", () => {
  it("normalizes times in seconds, ms and ISO", () => {
    assert.equal(toMs(1_764_600_000), 1_764_600_000_000);
    assert.equal(toMs(1_764_600_000_123), 1_764_600_000_123);
    assert.equal(toMs("2026-12-01T00:00:00Z"), Date.parse("2026-12-01T00:00:00Z"));
    assert.equal(toMs(undefined, 7), 7);
  });

  it("reads a tick nested or flattened, with its L2 receipt and cost", () => {
    const nested = tickFromEvent(normalizeEvent({ type: "tick", at: 1, tick: { id: "a", price: 3000.5, pair: "ETH/USD", verified: true, costWei: "1000000000000000", l2: { txId: "0xr", status: "sequenced" } } }));
    assert.equal(nested?.price, 3000.5);
    assert.equal(nested?.costUqor, "1000");
    assert.equal(nested?.l2?.txId, "0xr");
    const flat = tickFromEvent(normalizeEvent({ type: "tick", at: 2, price: "2999", poolPrice: 2990, deviationBps: 30, l2: { txId: "0xs", status: "posted", batchIndex: 4 } }));
    assert.equal(flat?.price, 2999);
    assert.equal(flat?.poolPrice, 2990);
    assert.equal(flat?.l2?.batchIndex, 4);
    assert.equal(tickFromEvent(normalizeEvent({ type: "tick", at: 3 })), undefined);
  });

  it("reads decisions, refusals and analysis whatever the field names", () => {
    const d = decisionFromEvent(normalizeEvent({ type: "decision", at: 1, decision: { id: "d1", agent: "executor", action: "rebalance", summary: "sell 0.1 qETH", withinMandate: true, txHash: "0xt" } }));
    assert.equal(d.action, "rebalance");
    assert.equal(d.txHash, "0xt");
    const r = decisionFromEvent(normalizeEvent({ type: "refusal", at: 2, reason: "over the daily cap" }));
    assert.equal(r.action, "refused");
    assert.equal(r.withinMandate, false);
    assert.equal(r.summary, "over the daily cap");
    const a = analysisFromEvent(normalizeEvent({ type: "analysis", at: 3, analysis: { deviation: 42, depth: "125000", volatilityBps: 18, remainingToday: 750 } }));
    assert.deepEqual([a.deviationBps, a.depthQusd, a.volatilityBps, a.remainingCapQusd], [42, 125000, 18, 750]);
  });

  it("links a transaction from its hash or the backend's URL", () => {
    assert.deepEqual(txOf({ txHash: "0xab" }, "https://e"), { hash: "0xab", url: "https://e/tx/0xab" });
    assert.deepEqual(txOf({ tx: "0xab", url: "https://x/tx/0xab" }, "https://e"), { hash: "0xab", url: "https://x/tx/0xab" });
    assert.deepEqual(txOf({}, "https://e"), {});
  });

  it("treats a refusal answer as an error event", () => {
    assert.equal(normalizeEvent({ ok: false, reason: "no vault" }).type, "error");
  });
});

describe("on-chain reads", () => {
  it("decodes QoreOracle.latest and QoreAMM.spotPrice (1e8), from real testnet answers", async () => {
    const latest =
      "0x00000000000000000000000000000000000000000000000000000026ac82a3c0000000000000000000000000000000000000000000000000000000006b0f4c85000000000000000000000000000000000000000000000000000001a233c2eb620e600eab1f4286840c982fbb90a6f057ee89110755ab419d5bb45b834cfd7471b55abb60670d274f19acc975dff6ac2e428aeb982ee196a959e96d8dc17fd49e";
    const d = decodeOracleLatest(latest);
    assert.equal(d.price, 0x26ac82a3c0 / 1e8);
    assert.equal(d.timestamp, 0x6b0f4c85);
    assert.equal(decodePrice1e8("0x00000000000000000000000000000000000000000000000000000026bfbb57fd"), 0x26bfbb57fd / 1e8);
    assert.throws(() => decodePrice1e8("0x12"), /short/);
    let sent: unknown[] = [];
    const rpc = async <T,>(_m: string, p?: unknown[]): Promise<T> => {
      sent = p ?? [];
      return latest as T;
    };
    const r = await oracleLatest(rpc, "0x8537015645c1e47F36038d13199093a39aD92Ea4");
    assert.equal(r.price, d.price);
    assert.equal((sent[0] as { data: string }).data, `0x79feb107${ETH_USD_PAIR_ID.slice(2)}`);
  });
});
