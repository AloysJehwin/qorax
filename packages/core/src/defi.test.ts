import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { before, describe, it } from "node:test";
import { deriveUnifiedAccount, generateMnemonic, type UnifiedAccount } from "@qorechain/sdk";
import { decodeAbiParameters, decodeFunctionData, encodeErrorResult, getAddress, keccak256, toHex, type Hex, type PublicClient } from "viem";
import * as abis from "./defi-abi.ts";
import {
  DEFI_ENV,
  DEFI_REFUSALS,
  DefiClient,
  ORACLE_REPORT_DOMAIN,
  ammAmountOut,
  ammSpotPrice,
  decodeDefiRevert,
  defiCalldata,
  describeRefusal,
  defiAddresses,
  deviationBps,
  fairOut,
  formatE8,
  mandateTuple,
  medianE8,
  oracleReportMessage,
  pairId,
  priceToE8,
  reportFromJson,
  reportToJson,
  signPoolSnapshot,
  signPriceReport,
  slippageFloor,
  tradeQuoteValue,
  verifyPoolSnapshot,
  verifyPriceReport,
  type DefiAddresses,
  type PriceReport,
} from "./defi.ts";
import { qoreNetwork } from "./network.ts";

const net = qoreNetwork({ QORE_NETWORK: "testnet" } as NodeJS.ProcessEnv);
const ORACLE = getAddress("0x00000000000000000000000000000000000000c4");
const report: PriceReport = {
  pair: pairId("ETH/USD"),
  price: priceToE8("1678.10"),
  timestamp: 1_796_160_000n,
  round: 1_796_160_000_123n,
  sourcesHash: keccak256(toHex("observations")),
};

let provider: UnifiedAccount;
let other: UnifiedAccount;
before(async () => {
  [provider, other] = (await Promise.all([0, 1].map(() => deriveUnifiedAccount(generateMnemonic(256), 0)))) as [UnifiedAccount, UnifiedAccount];
});

describe("defi messages", () => {
  it("lays out the oracle report as abi.encode(DOMAIN, chainid, oracle, pair, price, timestamp, round, sourcesHash)", () => {
    const msg = oracleReportMessage(9800, ORACLE, report);
    assert.equal((msg.length - 2) / 2, 8 * 32);
    const d = decodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "bytes32" }, { type: "uint256" }, { type: "uint64" }, { type: "uint64" }, { type: "bytes32" }],
      msg,
    );
    assert.deepEqual(d, [ORACLE_REPORT_DOMAIN, 9800n, ORACLE, report.pair, report.price, report.timestamp, report.round, report.sourcesHash]);
    assert.equal(ORACLE_REPORT_DOMAIN, keccak256(toHex("qorax:oracle-report:v1")));
  });

  it("converts and aggregates 1e8 prices", () => {
    assert.equal(priceToE8("1678.595"), 167_859_500_000n);
    assert.equal(priceToE8("1678.123456789"), 167_812_345_678n);
    assert.equal(priceToE8(3000), 300_000_000_000n);
    assert.throws(() => priceToE8("-1"));
    assert.equal(formatE8(167_859_500_000n), "1678.595");
    assert.equal(formatE8(300_000_000_000n), "3000");
    assert.equal(medianE8([3n, 1n, 2n]), 2n);
    assert.equal(medianE8([4n, 1n, 2n, 3n]), 2n);
    assert.throws(() => medianE8([]));
    assert.equal(deviationBps(101n, 100n), 100);
    assert.equal(deviationBps(99n, 100n), -100);
  });

  it("mirrors the AMM and vault math", () => {
    const E = 10n ** 18n;
    // 1 qETH into 1,000 qETH / 3,000,000 qUSD: 0.3% fee and ~0.1% impact.
    const out = ammAmountOut(1000n * E, 3_000_000n * E, E);
    assert.ok(out > 2987n * E && out < 2989n * E, `${out}`);
    assert.equal(ammSpotPrice(1000n * E, 3_000_000n * E), priceToE8("3000"));
    assert.equal(fairOut(true, E, priceToE8("3000")), 3000n * E);
    assert.equal(fairOut(false, 3000n * E, priceToE8("3000")), E);
    assert.equal(slippageFloor(true, E, priceToE8("3000"), 100), 2970n * E);
    assert.equal(tradeQuoteValue(true, 2n * E, priceToE8("3000")), 6000n * E);
    assert.equal(tradeQuoteValue(false, 500n * E, priceToE8("3000")), 500n * E);
  });

  it("round-trips a report through JSON", () => {
    assert.deepEqual(reportFromJson(reportToJson(report)), report);
    assert.throws(() => reportFromJson({ ...reportToJson(report), pair: "0x12" as Hex }));
  });
});

describe("ML-DSA-87 signed reports and snapshots", () => {
  it("verifies the provider's report and nothing else", () => {
    const sig = signPriceReport(provider, 9800, ORACLE, report);
    assert.equal((sig.length - 2) / 2, 4627);
    assert.ok(verifyPriceReport(report, sig, provider.pqc.publicKey, 9800, ORACLE));
    assert.equal(verifyPriceReport(report, sig, other.pqc.publicKey, 9800, ORACLE), false, "another key");
    assert.equal(verifyPriceReport({ ...report, price: report.price + 1n }, sig, provider.pqc.publicKey, 9800, ORACLE), false, "tampered price");
    assert.equal(verifyPriceReport({ ...report, round: report.round - 1n }, sig, provider.pqc.publicKey, 9800, ORACLE), false, "another round");
    assert.equal(verifyPriceReport(report, sig, provider.pqc.publicKey, 9801, ORACLE), false, "another chain");
    assert.equal(verifyPriceReport(report, sig, provider.pqc.publicKey, 9800, getAddress("0x00000000000000000000000000000000000000c5")), false, "another oracle");
    assert.equal(verifyPriceReport(report, "0x1234", provider.pqc.publicKey, 9800, ORACLE), false, "malformed signature");
  });

  it("signs a pool snapshot over its canonical JSON", () => {
    const snap = { pool: "0xabc", reserve0: "1", reserve1: "2", depth: [{ impactBps: 50 }] };
    const sig = signPoolSnapshot(provider, snap);
    assert.ok(verifyPoolSnapshot({ depth: [{ impactBps: 50 }], reserve1: "2", reserve0: "1", pool: "0xabc" }, sig, provider.pqc.publicKey), "key order does not matter");
    assert.equal(verifyPoolSnapshot({ ...snap, reserve1: "3" }, sig, provider.pqc.publicKey), false);
  });
});

describe("defi client", () => {
  const ADDR: DefiAddresses = {
    qusd: getAddress("0x00000000000000000000000000000000000000c1"),
    qeth: getAddress("0x00000000000000000000000000000000000000c2"),
    amm: getAddress("0x00000000000000000000000000000000000000c3"),
    oracle: ORACLE,
    vaultFactory: getAddress("0x00000000000000000000000000000000000000c5"),
  };

  it("takes addresses from env overrides, and says which are missing", () => {
    const env = Object.fromEntries(Object.entries(DEFI_ENV).map(([k, name]) => [name, ADDR[k as keyof DefiAddresses]]));
    assert.deepEqual(defiAddresses(qoreNetwork({ QORE_NETWORK: "mainnet" } as NodeJS.ProcessEnv), env as NodeJS.ProcessEnv), ADDR);
    assert.throws(() => defiAddresses(qoreNetwork({ QORE_NETWORK: "mainnet" } as NodeJS.ProcessEnv), {}), /QUSD_ADDRESS/);
  });

  it("decodes refusals from the vault and the oracle it calls", () => {
    const capErr = encodeErrorResult({ abi: abis.agentVaultAbi, errorName: "OverPerTxCap", args: [6000n, 5000n] });
    assert.equal(decodeDefiRevert(capErr), "OverPerTxCap(6000, 5000)");
    const stale = encodeErrorResult({ abi: abis.qoreOracleAbi, errorName: "StaleReport", args: [1n, 1000n, 900n] });
    assert.equal(decodeDefiRevert(stale), "StaleReport(1, 1000, 900)");
    assert.match(decodeDefiRevert("0xdeadbeef"), /unknown error/);
  });

  it("builds calldata a browser wallet can send, and explains refusals in plain words", () => {
    const sig = "0x1234" as Hex;
    const data = defiCalldata.rebalance({ pool: ADDR.amm, zeroForOne: true, amountIn: 5n, minOut: 4n, report, signature: sig });
    const d = decodeFunctionData({ abi: abis.agentVaultAbi, data });
    assert.equal(d.functionName, "rebalance");
    assert.deepEqual(d.args, [ADDR.amm, true, 5n, 4n, report, sig]);
    assert.equal(decodeFunctionData({ abi: abis.qoraxTestTokenAbi, data: defiCalldata.faucet() }).functionName, "faucet");
    assert.equal(describeRefusal("OverPerTxCap(6000, 5000)"), "the trade is larger than the mandate's per-transaction cap");
    assert.match(describeRefusal("OldRound(1, 2)"), /replay/);
    assert.equal(describeRefusal("Something else"), "Something else");
    // Every custom error of the contracts has a plain-language text.
    for (const e of [...abis.agentVaultAbi, ...abis.qoreOracleAbi, ...abis.qoreAmmAbi, ...abis.qoraxTestTokenAbi]) {
      if (e.type === "error" && !e.name.startsWith("ERC20") && !e.name.startsWith("SafeERC20") && !["ReentrancyGuardReentrantCall", "SameToken", "InsufficientLiquidityMinted", "InsufficientAmount", "BadImpact", "BadFaucetConfig", "BadMaxAge", "NoPrice"].includes(e.name)) {
        assert.ok(DEFI_REFUSALS[e.name], `no text for ${e.name}`);
      }
    }
  });

  it("builds the mandate tuple with the pair id", () => {
    const t = mandateTuple({
      executor: ADDR.qusd,
      expiresAt: 1n,
      pair: "ETH/USD",
      maxTradeQuotePerTx: 1n,
      maxTradeQuotePerDay: 2n,
      maxSlippageBps: 100,
      cashOutBelowPrice: 0n,
      dataBudgetWei: 0n,
    });
    assert.equal(t.pair, pairId("ETH/USD"));
    assert.equal(mandateTuple({ ...t, pair: t.pair }).pair, t.pair);
  });

  it("reads a pool's reserves, spot price and depth at one block", async () => {
    const calls: { fn: string; block?: bigint }[] = [];
    const pub = {
      getBlockNumber: async () => 500n,
      readContract: async (p: { functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
        calls.push({ fn: p.functionName, block: p.blockNumber });
        const a = p.args ?? [];
        switch (p.functionName) {
          case "token0":
            return ADDR.qeth;
          case "token1":
            return ADDR.qusd;
          case "getReserves":
            return [10n ** 21n, 3n * 10n ** 24n, 7n];
          case "spotPrice":
            return priceToE8("3000");
          case "totalSupply":
            return 5n;
          case "swapCount":
            return 2n;
          case "quote":
            return [ammAmountOut(a[0] ? 10n ** 21n : 3n * 10n ** 24n, a[0] ? 3n * 10n ** 24n : 10n ** 21n, a[1] as bigint), 1n, 40n, 2n];
          case "depth":
            return (a[1] as bigint) * 1_000n;
          default:
            throw new Error(p.functionName);
        }
      },
    } as unknown as PublicClient;
    const s = await new DefiClient(net, ADDR, pub).readPool({ sizes: [10n ** 18n], impactsBps: [100] });
    assert.equal(s.spotPrice, priceToE8("3000"));
    assert.equal(s.depth.length, 2);
    // Selling token1, the size is valued at the spot price: 1 qETH worth of qUSD.
    assert.equal(s.depth[1]!.amountIn, 3000n * 10n ** 18n);
    assert.deepEqual(s.depthAtImpact, [{ impactBps: 100, sellToken0: 100_000n, sellToken1: 100_000n }]);
    assert.ok(calls.every((c) => c.block === 500n), "every read at the same block");
  });
});

describe("defi ABIs", () => {
  const root = new URL("../../../", import.meta.url).pathname;
  const pairs = [
    ["QoraxTestToken", abis.qoraxTestTokenAbi],
    ["QoreAMM", abis.qoreAmmAbi],
    ["QoreOracle", abis.qoreOracleAbi],
    ["AgentVault", abis.agentVaultAbi],
    ["AgentVaultFactory", abis.agentVaultFactoryAbi],
  ] as const;
  for (const [name, abi] of pairs) {
    const path = `${root}contracts/artifacts/contracts/defi/${name}.sol/${name}.json`;
    it(`${name} matches the compiled contract`, { skip: !existsSync(path) && "contracts not built" }, () => {
      const artifact = JSON.parse(readFileSync(path, "utf8")) as { abi: unknown };
      assert.deepEqual(abi, artifact.abi, "run pnpm contracts:build && pnpm defi:abi");
    });
  }
});
