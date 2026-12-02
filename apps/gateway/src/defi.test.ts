import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { deriveUnifiedAccount, generateMnemonic, pqcVerify, type UnifiedAccount } from "@qorechain/sdk";
import { getAddress, hexToBytes, keccak256, toHex, type Address, type Hex, type PublicClient } from "viem";
import {
  canonicalJson,
  oracleReportMessage,
  pairId,
  priceToE8,
  qoreNetwork,
  reportFromJson,
  signX402Payment,
  verifyPoolSnapshot,
  verifyPriceReport,
  type DefiAddresses,
  type PaymentRequired,
  type PriceReportJson,
} from "@qorax/core";
import { createGateway } from "./app.ts";
import { CAPABILITIES } from "./capabilities.ts";
import { ETH_USD_SOURCES, MIN_SOURCES, POOL_SNAPSHOT_ID, oraclePrice, poolSnapshot, serveDefi, sourcesHashOf } from "./defi.ts";
import type { LookupFn, Transport } from "./egress.ts";
import type { X402ChainReader } from "./x402.ts";

const net = qoreNetwork({ QORE_NETWORK: "testnet" } as NodeJS.ProcessEnv);
const ADDR: DefiAddresses = {
  qusd: getAddress("0x00000000000000000000000000000000000000c1"),
  qeth: getAddress("0x00000000000000000000000000000000000000c2"),
  amm: getAddress("0x00000000000000000000000000000000000000c3"),
  oracle: getAddress("0x00000000000000000000000000000000000000c4"),
  vaultFactory: getAddress("0x00000000000000000000000000000000000000c5"),
};
const NOW_MS = 1_796_160_000_123;
const publicDns: LookupFn = async () => [{ address: "93.184.215.14", family: 4 }];

/** The three public tickers, answering with these prices (undefined: HTTP 503). */
function tickers(p: { coinbase?: string; kraken?: string; bitstamp?: string }, seen: string[] = []): Transport {
  return async (url) => {
    seen.push(url.hostname);
    const json =
      url.hostname === "api.coinbase.com"
        ? p.coinbase && { data: { amount: p.coinbase, base: "ETH", currency: "USD" } }
        : url.hostname === "api.kraken.com"
          ? p.kraken && { error: [], result: { XETHZUSD: { c: [p.kraken, "0.1"] } } }
          : url.hostname === "www.bitstamp.net"
            ? p.bitstamp && { last: p.bitstamp }
            : undefined;
    return json ? new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } }) : new Response("unavailable", { status: 503 });
  };
}

let gatewayAcc: UnifiedAccount;
let payer: UnifiedAccount;
before(async () => {
  [gatewayAcc, payer] = await Promise.all([0, 1].map(() => deriveUnifiedAccount(generateMnemonic(256), 0))) as [UnifiedAccount, UnifiedAccount];
});

const deps = (transport: Transport, extra: object = {}) => ({
  signer: gatewayAcc,
  evmChainId: 9800,
  net,
  addresses: ADDR,
  egress: { lookup: publicDns, transport },
  now: () => NOW_MS,
  ...extra,
});

describe("oracle.price", () => {
  it("is listed at a per-tick price, sold per call, and may reach only the three public tickers", () => {
    const c = CAPABILITIES.find((x) => x.id === "oracle.price")!;
    assert.equal(c.priceUqor, "2000");
    assert.equal(c.x402, true);
    assert.deepEqual(new Set(c.allowedDestinations), new Set(ETH_USD_SOURCES.map((s) => new URL(s.url).hostname)));
    const p = CAPABILITIES.find((x) => x.id === POOL_SNAPSHOT_ID)!;
    assert.deepEqual(p.allowedDestinations, [new URL(net.evmRpc).hostname]);
  });

  it("signs the median of live tickers as a QoreOracle report, in the contract's exact encoding", async () => {
    const seen: string[] = [];
    const r = await oraclePrice({}, deps(tickers({ coinbase: "1678.595", kraken: "1677.93000", bitstamp: "1678.10" }, seen)));
    assert.deepEqual(new Set(seen), new Set(["api.coinbase.com", "api.kraken.com", "www.bitstamp.net"]));
    const report = reportFromJson(r.report as PriceReportJson);
    assert.equal(report.pair, pairId("ETH/USD"));
    assert.equal(report.price, priceToE8("1678.10"));
    assert.equal(r.price, "1678.1");
    assert.equal(report.timestamp, BigInt(Math.floor(NOW_MS / 1000)));
    assert.equal(report.round, BigInt(NOW_MS));
    // The bytes QoreOracle.reportMessage builds (contracts/test/Defi.ts checks this function against the contract).
    assert.equal(r.message, oracleReportMessage(9800, ADDR.oracle, report));
    assert.ok(pqcVerify(gatewayAcc.pqc.publicKey, hexToBytes(r.message), hexToBytes(r.signature)), "ML-DSA-87 over the report message");
    assert.ok(verifyPriceReport(report, r.signature, gatewayAcc.pqc.publicKey, 9800, ADDR.oracle));
    // Bound to this oracle and this chain.
    assert.equal(verifyPriceReport(report, r.signature, gatewayAcc.pqc.publicKey, 9800, ADDR.amm), false);
    assert.equal(verifyPriceReport(report, r.signature, gatewayAcc.pqc.publicKey, 9801, ADDR.oracle), false);
    assert.equal(verifyPriceReport({ ...report, price: report.price + 1n }, r.signature, gatewayAcc.pqc.publicKey, 9800, ADDR.oracle), false);
    // sourcesHash commits to every observation.
    assert.equal(report.sourcesHash, sourcesHashOf("ETH/USD", r.sources));
    assert.equal(r.sources.filter((s) => s.used).length, 3);
    assert.equal(r.spreadBps, 3);
  });

  it("leaves out a source far from the median and still signs with two", async () => {
    const r = await oraclePrice({}, deps(tickers({ coinbase: "1678.00", kraken: "1679.00", bitstamp: "1900.00" })));
    const left = r.sources.find((s) => s.source === "bitstamp")!;
    assert.equal(left.used, false);
    assert.match(left.error!, /from the median/);
    assert.equal(reportFromJson(r.report as PriceReportJson).price, priceToE8("1678.5"));
  });

  it(`refuses to sign with fewer than ${MIN_SOURCES} sources`, async () => {
    const r = await serveDefi("oracle.price", {}, deps(tickers({ coinbase: "1678.00" })));
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.status, 502);
    assert.match(!r.ok ? r.reason : "", /only 1 of 3 price sources/);
  });

  it("never fetches a source outside its egress allowlist", async () => {
    const seen: string[] = [];
    const evil = { name: "evil", url: "https://prices.evil.example/eth", parse: () => "1" };
    const r = await oraclePrice({}, deps(tickers({ coinbase: "1678", kraken: "1678" }, seen), { sources: [...ETH_USD_SOURCES.slice(0, 2), evil] }));
    assert.ok(!seen.includes("prices.evil.example"));
    const e = r.sources.find((s) => s.source === "evil")!;
    assert.equal(e.used, false);
    assert.match(e.error!, /egress blocked/);
  });

  it("serves ETH/USD only and answers 503 when the contracts are not deployed", async () => {
    const bad = await serveDefi("oracle.price", { pair: "BTC/USD" }, deps(tickers({})));
    assert.equal(!bad.ok && bad.status, 400);
    // No deployment on mainnet: refused before any fetch.
    const seen: string[] = [];
    const mainnet = qoreNetwork({ QORE_NETWORK: "mainnet" } as NodeJS.ProcessEnv);
    const missing = await serveDefi("oracle.price", {}, { signer: gatewayAcc, evmChainId: 9801, net: mainnet, egress: { lookup: publicDns, transport: tickers({ coinbase: "1", kraken: "1" }, seen) } });
    assert.equal(!missing.ok && missing.status, 503);
    assert.deepEqual(seen, []);
  });
});

/** A public client answering QoreAMM / QoreOracle reads from fixed state. */
function fakeChain(): PublicClient {
  const r0 = 1000n * 10n ** 18n;
  const r1 = 1_678_000n * 10n ** 18n;
  const reads: Record<string, (args: readonly unknown[]) => unknown> = {
    token0: () => ADDR.qeth,
    token1: () => ADDR.qusd,
    getReserves: () => [r0, r1, 1_796_159_000n],
    spotPrice: () => (r1 * 100_000_000n) / r0,
    totalSupply: () => 40_963n * 10n ** 18n,
    swapCount: () => 7n,
    quote: ([z, a]) => [(a as bigint) * (z ? 1677n : 1n), 167_800_000_000n, 31n, 167_700_000_000n],
    depth: ([, bps]) => (bps as bigint) * 10n ** 17n,
    latest: () => [167_810_000_000n, 1_796_159_900n, 1_796_159_900_123n, keccak256(toHex("s")), keccak256(toHex("d"))],
    maxAge: () => 900n,
    providerAgentId: () => 2n,
    provider: () => [gatewayAcc.evm, true, gatewayAcc.cosmos],
  };
  const sync = { reserve0: r0, reserve1: r1, spotPrice: 167_800_000_000n };
  return {
    getBlockNumber: async () => 11_200_000n,
    getBlock: async () => ({ timestamp: 1_796_160_000n }),
    readContract: async (p: { functionName: string; args?: readonly unknown[] }) => reads[p.functionName]!(p.args ?? []),
    getLogs: async () => [],
    __sync: sync,
  } as unknown as PublicClient;
}

describe("pool.snapshot", () => {
  it("returns reserves, spot price, depth and the oracle comparison, signed with the gateway's ML-DSA-87 key", async () => {
    const r = await poolSnapshot({ sizes: ["1", "2.5"], maxEvents: 5 }, deps(tickers({}), { pub: fakeChain() }));
    const s = r.snapshot;
    assert.equal(s.pool, ADDR.amm);
    assert.equal(s.spotPrice, "1678");
    assert.equal(s.reserve0, (1000n * 10n ** 18n).toString());
    assert.equal(s.depth.length, 4);
    assert.deepEqual(s.depthAtImpact.map((d) => d.impactBps), [50, 100, 200]);
    assert.equal(s.oracle?.price, "1678.1");
    assert.equal(s.oracle?.poolVsOracleBps, 0);
    assert.match(s.note, /test tokens/);
    assert.ok(verifyPoolSnapshot(s, r.signature, gatewayAcc.pqc.publicKey));
    assert.equal(verifyPoolSnapshot({ ...s, reserve1: "1" }, r.signature, gatewayAcc.pqc.publicKey), false);
    // JSON-safe: no bigints left to break canonical JSON.
    assert.doesNotThrow(() => canonicalJson(s));
  });

  it("refuses malformed sizes", async () => {
    const r = await serveDefi(POOL_SNAPSHOT_ID, { sizes: ["-1"] }, deps(tickers({}), { pub: fakeChain() }));
    assert.equal(!r.ok && r.status, 400);
  });
});

// ------------------------------------------------------------------ sold per call

class FakePayments implements X402ChainReader {
  readonly txs = new Map<string, { from: Address; to: Address; value: bigint }>();
  add(from: Address, to: Address, value: bigint): Hex {
    const h = `0x${randomBytes(32).toString("hex")}` as Hex;
    this.txs.set(h, { from, to, value });
    return h;
  }
  async getTransaction(h: Hex) {
    const t = this.txs.get(h);
    return t ? { ...t, input: "0x" as Hex } : null;
  }
  async getTransactionReceipt(h: Hex) {
    return this.txs.has(h) ? { status: "success" as const, blockNumber: 99n } : null;
  }
  async getBlockNumber() {
    return 100n;
  }
  async getBlockTimestamp() {
    return BigInt(Math.floor(Date.now() / 1000) - 5);
  }
}

describe("oracle.price over x402", () => {
  it("answers 402 at 0.002 QOR, then serves a signed report for the payment", async () => {
    const payTo = getAddress("0x00000000000000000000000000000000000000aa");
    const chain = new FakePayments();
    const keys = new Map([[payer.cosmos, payer.pqc.publicKey]]);
    const { app } = createGateway({
      chainId: "qorechain-diana",
      evmChainId: 9800,
      signer: gatewayAcc,
      publicKeyOf: async (a) => keys.get(a),
      upstreamApiKey: "demo_0123456789abcdef0123456789abcdef",
      x402: { payTo, chain, minConfirmations: 1, maxPaymentAgeSeconds: 900 },
      egress: { lookup: publicDns, transport: tickers({ coinbase: "1678.20", kraken: "1678.40", bitstamp: "1678.30" }) },
      defi: { net, addresses: ADDR },
    });
    const body = "{}";
    const unpaid = await app.request("/x402/oracle.price", { method: "POST", headers: { "content-type": "application/json" }, body });
    assert.equal(unpaid.status, 402);
    const req = ((await unpaid.json()) as PaymentRequired).accepts[0]!;
    assert.equal(req.maxAmountRequired, (2_000n * 10n ** 12n).toString());
    assert.equal(req.payTo, payTo);

    const tx = chain.add(payer.evm as Address, payTo, 2_000n * 10n ** 12n);
    const { header } = signX402Payment(payer, "qorechain-diana", { resource: "/x402/oracle.price", payTo, network: "qorechain-diana", scheme: "qorechain-exact" }, { txHash: tx, amountWei: 2_000n * 10n ** 12n }, body);
    const paid = await app.request("/x402/oracle.price", { method: "POST", headers: { "content-type": "application/json", "x-payment": header }, body });
    assert.equal(paid.status, 200);
    const out = (await paid.json()) as { result: { report: PriceReportJson; signature: Hex; oracle: Address }; receipt: { receiptId: Hex } };
    const report = reportFromJson(out.result.report);
    assert.equal(report.price, priceToE8("1678.30"));
    assert.ok(verifyPriceReport(report, out.result.signature, gatewayAcc.pqc.publicKey, 9800, ADDR.oracle));
    assert.equal(out.receipt.receiptId, tx);
  });
});
