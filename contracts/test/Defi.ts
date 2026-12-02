import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { concat, keccak256, parseEther, parseEventLogs, toHex, type Address, type Hex } from "viem";
import {
  ammAmountOut,
  ammSpotPrice,
  oracleReportDigest,
  oracleReportMessage,
  pairId,
  priceToE8,
  slippageFloor,
  type PriceReport,
} from "../../packages/core/src/defi-messages.ts";
import { qorAddressOf } from "../../packages/core/src/registry-messages.ts";

// Real QoreChain precompile addresses: the mock is installed exactly where the contracts look.
const PQC_VERIFY: Address = "0x0000000000000000000000000000000000000a01";
const PQC_KEYS: Address = "0x0000000000000000000000000000000000000a02";
const ETH_USD = pairId("ETH/USD");
const E = (n: string | number) => parseEther(String(n));

describe("Liquidity Guardian: test tokens, QoreAMM, QoreOracle, AgentVault", async () => {
  const { viem, networkHelpers } = await network.create();
  const publicClient = await viem.getPublicClient();
  const chainId = await publicClient.getChainId();
  const [owner, agent, gateway, stranger, trader] = await viem.getWalletClients();
  const KEY = {
    gateway: toHex("gateway (oracle provider) ML-DSA-87 key (stand-in)"),
    rotated: toHex("gateway's rotated key (stand-in)"),
    attacker: toHex("an attacker's ML-DSA-87 key"),
  };
  // MockQorePQC's stand-in signature: keccak256(pubkey ++ message).
  const mockSign = (pubkey: Hex, message: Hex): Hex => keccak256(concat([pubkey, message]));

  async function deployFixture() {
    const mock = await viem.deployContract("MockQorePQC");
    const code = await publicClient.getCode({ address: mock.address });
    await networkHelpers.setCode(PQC_VERIFY, code!);
    await networkHelpers.setCode(PQC_KEYS, code!);
    const keys = await viem.getContractAt("MockQorePQC", PQC_KEYS);
    await keys.write.setKey([gateway.account.address, KEY.gateway, true]);
    await keys.write.setKey([stranger.account.address, KEY.attacker, true]);

    // The oracle provider is an AgentRegistry identity (the gateway), registered with its consent.
    const escrow = await viem.deployContract("TaskEscrow");
    const agents = await viem.deployContract("AgentRegistry", [escrow.address]);
    const input = {
      qorAddress: qorAddressOf(gateway.account.address),
      evmAddress: gateway.account.address,
      mlkemPublicKey: "0x" as Hex,
      endpoint: "https://gateway.example",
      metadataHash: keccak256(toHex("gateway metadata")),
    };
    const msg = await agents.read.registrationMessage([owner.account.address, input]);
    await agents.write.register([input, mockSign(KEY.gateway, msg)], { account: owner.account });
    const providerId = await agents.read.agentIdOf([gateway.account.address]);

    const qusd = await viem.deployContract("QoraxTestToken", ["Qorax Test USD (testnet, no value)", "qUSD", E(1000), E(5000)]);
    const qeth = await viem.deployContract("QoraxTestToken", ["Qorax Test ETH (testnet, no value)", "qETH", E(1), E(5)]);
    const amm = await viem.deployContract("QoreAMM", [qeth.address, qusd.address, "Qorax AMM LP qETH/qUSD (testnet)", "qLP"]);
    const other = await viem.deployContract("QoreAMM", [qeth.address, qusd.address, "Another pool (testnet)", "qLP2"]);
    const oracle = await viem.deployContract("QoreOracle", [agents.address, providerId, 600n]);
    const factory = await viem.deployContract("AgentVaultFactory", [oracle.address]);

    // Owner seeds the pool at 3,000 qUSD per qETH.
    for (const t of [qeth, qusd]) {
      await t.write.mint([owner.account.address, E(10_000_000)]);
      await t.write.approve([amm.address, E(10_000_000)], { account: owner.account });
      await t.write.approve([other.address, E(10_000_000)], { account: owner.account });
    }
    await amm.write.addLiquidity([E(1000), E(3_000_000), 0n, 0n, owner.account.address], { account: owner.account });
    await other.write.addLiquidity([E(10), E(30_000), 0n, 0n, owner.account.address], { account: owner.account });

    await factory.write.createVault({ account: owner.account });
    const [vaultAddress] = await factory.read.vaultsOf([owner.account.address]);
    const vault = await viem.getContractAt("AgentVault", vaultAddress!);
    for (const [t, amount] of [[qeth, E(10)], [qusd, E(30_000)]] as const) {
      await t.write.approve([vault.address, amount], { account: owner.account });
      await vault.write.deposit([t.address, amount], { account: owner.account });
    }
    const expiresAt = BigInt((await networkHelpers.time.latest()) + 86_400 * 3);
    await vault.write.setMandate([mandate({ expiresAt }), [amm.address]], { account: owner.account });
    return { keys, agents, providerId, qusd, qeth, amm, other, oracle, factory, vault, expiresAt };
  }
  type Fx = Awaited<ReturnType<typeof deployFixture>>;

  function mandate(o: Partial<{ executor: Address; expiresAt: bigint; perTx: bigint; perDay: bigint; slippage: number; cashOutBelow: bigint }> = {}) {
    return {
      executor: o.executor ?? agent.account.address,
      expiresAt: o.expiresAt ?? 0n,
      pair: ETH_USD,
      maxTradeQuotePerTx: o.perTx ?? E(5_000),
      maxTradeQuotePerDay: o.perDay ?? E(8_000),
      maxSlippageBps: o.slippage ?? 100,
      cashOutBelowPrice: o.cashOutBelow ?? priceToE8("2500"),
      dataBudgetWei: E("0.5"),
    };
  }

  let rounds = 0n;
  /** A report signed with `key` (default: the oracle provider's), fresh unless told otherwise. */
  async function signed(fx: Fx, o: Partial<PriceReport> & { key?: Hex; ageSeconds?: number } = {}) {
    const now = BigInt(await networkHelpers.time.latest());
    const report: PriceReport = {
      pair: o.pair ?? ETH_USD,
      price: o.price ?? priceToE8("3000"),
      timestamp: o.timestamp ?? now - BigInt(o.ageSeconds ?? 0),
      round: o.round ?? (rounds += 1n) + 1_000n,
      sourcesHash: o.sourcesHash ?? keccak256(toHex("coinbase,kraken,bitstamp")),
    };
    const signature = mockSign(o.key ?? KEY.gateway, oracleReportMessage(chainId, fx.oracle.address, report));
    return { report, signature };
  }

  const asAgent = { account: agent.account };

  // ------------------------------------------------------------------ test tokens

  describe("test tokens", () => {
    it("are named as testnet test tokens and say so on chain", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      assert.match(await fx.qusd.read.name(), /testnet, no value/);
      assert.equal(await fx.qusd.read.symbol(), "qUSD");
      assert.match(await fx.qeth.read.NOTICE(), /No value/);
      assert.equal(await fx.qeth.read.decimals(), 18);
    });

    it("faucet drips per call and caps each address per UTC day", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const t = fx.qusd;
      for (let i = 0; i < 5; i++) await t.write.faucet({ account: trader.account });
      assert.equal(await t.read.balanceOf([trader.account.address]), E(5000));
      assert.equal(await t.read.faucetRemaining([trader.account.address]), 0n);
      await viem.assertions.revertWithCustomErrorWithArgs(t.write.faucet({ account: trader.account }), t, "FaucetDailyCapReached", [E(5000), E(5000)]);
      // Another address has its own allowance.
      await t.write.faucet({ account: stranger.account });
      // The next UTC day the cap resets.
      await networkHelpers.time.increase(86_400);
      await t.write.faucet({ account: trader.account });
      assert.equal(await t.read.balanceOf([trader.account.address]), E(6000));
    });

    it("only the deployer mints", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(fx.qeth.write.mint([stranger.account.address, 1n], { account: stranger.account }), fx.qeth, "NotMinter");
    });
  });

  // ------------------------------------------------------------------ AMM

  describe("QoreAMM", () => {
    it("first deposit mints sqrt(x*y) minus the locked minimum, and emits Mint and Sync", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const [r0, r1] = await fx.amm.read.getReserves();
      assert.equal(r0, E(1000));
      assert.equal(r1, E(3_000_000));
      assert.equal(await fx.amm.read.spotPrice(), priceToE8("3000"));
      const supply = await fx.amm.read.totalSupply();
      assert.equal(await fx.amm.read.balanceOf(["0x000000000000000000000000000000000000dEaD"]), 1000n);
      assert.equal(await fx.amm.read.balanceOf([owner.account.address]), supply - 1000n);
      const logs = await publicClient.getContractEvents({ address: fx.amm.address, abi: fx.amm.abi, eventName: "Sync", fromBlock: 0n });
      assert.equal(logs.at(-1)!.args.spotPrice, priceToE8("3000"));
    });

    it("adds at the pool ratio and removes a proportional share", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const before = await fx.amm.read.balanceOf([owner.account.address]);
      // Offers too much qUSD: only the ratio's worth is taken.
      await fx.amm.write.addLiquidity([E(10), E(50_000), E(10), E(29_000), owner.account.address], { account: owner.account });
      const [r0, r1] = await fx.amm.read.getReserves();
      assert.equal(r0, E(1010));
      assert.equal(r1, E(3_030_000));
      const minted = (await fx.amm.read.balanceOf([owner.account.address])) - before;
      const eth0 = await fx.qeth.read.balanceOf([owner.account.address]);
      await viem.assertions.emit(fx.amm.write.removeLiquidity([minted, 0n, 0n, owner.account.address], { account: owner.account }), fx.amm, "Burn");
      const got = (await fx.qeth.read.balanceOf([owner.account.address])) - eth0;
      assert.ok(got > E("9.999") && got <= E(10), `got ${got}`);
      await viem.assertions.revertWithCustomError(
        fx.amm.write.addLiquidity([E(1), E(1), E(1), E(2_999), owner.account.address], { account: owner.account }),
        fx.amm,
        "InsufficientAmount",
      );
    });

    it("swaps with the 0.3% fee, honours minOut and emits Swap with the new reserves", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const [r0, r1] = await fx.amm.read.getReserves();
      const expected = ammAmountOut(r0, r1, E(1));
      assert.equal(await fx.amm.read.getAmountOut([true, E(1)]), expected);
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.amm.write.swap([true, E(1), expected + 1n, owner.account.address], { account: owner.account }),
        fx.amm,
        "InsufficientOutput",
        [expected, expected + 1n],
      );
      const hash = await fx.amm.write.swap([true, E(1), expected, owner.account.address], { account: owner.account });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      const [swap] = parseEventLogs({ abi: fx.amm.abi, logs: receipt.logs, eventName: "Swap" });
      assert.equal(swap!.args.amountOut, expected);
      assert.equal(swap!.args.reserve0, r0 + E(1));
      assert.equal(swap!.args.reserve1, r1 - expected);
      assert.equal(swap!.args.spotPrice, ammSpotPrice(r0 + E(1), r1 - expected));
      // k never decreases (the fee stays in the pool).
      assert.ok((r0 + E(1)) * (r1 - expected) >= r0 * r1);
      assert.equal(await fx.amm.read.swapCount(), 1n);
    });

    it("quotes execution price and impact, and depth moves the price by the asked amount", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const [out, exec, impact, after] = await fx.amm.read.quote([true, E(1)]);
      assert.equal(out, await fx.amm.read.getAmountOut([true, E(1)]));
      assert.equal(exec, (out * 100_000_000n) / E(1));
      // ~0.3% fee + ~0.1% impact for 0.1% of the reserve.
      assert.ok(impact >= 35n && impact <= 45n, `impact ${impact}`);
      assert.ok(after < (await fx.amm.read.spotPrice()));
      for (const zeroForOne of [true, false]) {
        const size = await fx.amm.read.depth([zeroForOne, 200n]);
        const [, , , spotAfter] = await fx.amm.read.quote([zeroForOne, size]);
        const spot = await fx.amm.read.spotPrice();
        // Selling token0 pushes the price down 2%; selling token1 pushes it up about 2%.
        const moved = zeroForOne ? ((spot - spotAfter) * 10_000n) / spot : ((spotAfter - spot) * 10_000n) / spot;
        assert.ok(moved >= 199n && moved <= 205n, `moved ${moved} bps`);
      }
      await viem.assertions.revertWithCustomError(fx.amm.read.depth([true, 10_000n]), fx.amm, "BadImpact");
    });
  });

  // ------------------------------------------------------------------ oracle

  describe("QoreOracle", () => {
    it("signs exactly the bytes core builds (domain, chain id, oracle address, report)", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const { report } = await signed(fx);
      assert.equal(await fx.oracle.read.reportMessage([report]), oracleReportMessage(chainId, fx.oracle.address, report));
      assert.equal(await fx.oracle.read.reportDigest([report]), oracleReportDigest(chainId, fx.oracle.address, report));
      assert.equal(await fx.oracle.read.pairId(["ETH/USD"]), ETH_USD);
      assert.equal(await fx.oracle.read.DOMAIN(), keccak256(toHex("qorax:oracle-report:v1")));
    });

    it("verifies the provider's report as a view and stores it on push", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const { report, signature } = await signed(fx, { price: priceToE8("2987.65") });
      assert.equal(await fx.oracle.read.verifyReport([report, signature]), priceToE8("2987.65"));
      await viem.assertions.emitWithArgs(fx.oracle.write.push([report, signature], { account: stranger.account }), fx.oracle, "PriceUpdated", [
        ETH_USD,
        report.price,
        report.timestamp,
        report.round,
        report.sourcesHash,
        stranger.account.address,
      ]);
      const [price, , round] = await fx.oracle.read.freshPrice([ETH_USD]);
      assert.equal(price, report.price);
      assert.equal(round, report.round);
      // The same report again is accepted (idempotent), a different one for that round is not.
      await fx.oracle.write.push([report, signature]);
      const conflict = await signed(fx, { round: report.round, price: priceToE8("1") });
      await viem.assertions.revertWithCustomError(fx.oracle.write.push([conflict.report, conflict.signature]), fx.oracle, "RoundConflict");
    });

    it("refuses a report signed by another key, a tampered price, or one signed for another oracle", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const forged = await signed(fx, { key: KEY.attacker });
      await viem.assertions.revertWithCustomErrorWithArgs(fx.oracle.read.verifyReport([forged.report, forged.signature]), fx.oracle, "BadPqcSignature", [
        gateway.account.address,
      ]);
      const good = await signed(fx);
      const tampered = { ...good.report, price: good.report.price * 2n };
      await viem.assertions.revertWithCustomError(fx.oracle.read.verifyReport([tampered, good.signature]), fx.oracle, "BadPqcSignature");
      const elsewhere = mockSign(KEY.gateway, oracleReportMessage(chainId, fx.factory.address, good.report));
      await viem.assertions.revertWithCustomError(fx.oracle.read.verifyReport([good.report, elsewhere]), fx.oracle, "BadPqcSignature");
      const otherChain = mockSign(KEY.gateway, oracleReportMessage(chainId + 1, fx.oracle.address, good.report));
      await viem.assertions.revertWithCustomError(fx.oracle.read.verifyReport([good.report, otherChain]), fx.oracle, "BadPqcSignature");
    });

    it("refuses stale, future, zero-price, zero-round and older-round reports", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const stale = await signed(fx, { ageSeconds: 601 });
      await viem.assertions.revertWithCustomError(fx.oracle.read.verifyReport([stale.report, stale.signature]), fx.oracle, "StaleReport");
      const future = await signed(fx, { ageSeconds: -600 });
      await viem.assertions.revertWithCustomError(fx.oracle.read.verifyReport([future.report, future.signature]), fx.oracle, "ReportFromFuture");
      const zero = await signed(fx, { price: 0n });
      await viem.assertions.revertWithCustomError(fx.oracle.read.verifyReport([zero.report, zero.signature]), fx.oracle, "ZeroPrice");
      const zeroRound = await signed(fx, { round: 0n });
      await viem.assertions.revertWithCustomError(fx.oracle.read.verifyReport([zeroRound.report, zeroRound.signature]), fx.oracle, "ZeroRound");

      const older = await signed(fx, { round: 10n });
      const newer = await signed(fx, { round: 11n });
      await fx.oracle.write.push([newer.report, newer.signature]);
      await viem.assertions.revertWithCustomErrorWithArgs(fx.oracle.write.push([older.report, older.signature]), fx.oracle, "OldRound", [10n, 11n]);
      // A higher round with an older timestamp than the stored one is refused too.
      const backdated = await signed(fx, { round: 12n, timestamp: newer.report.timestamp - 5n });
      await viem.assertions.revertWithCustomError(fx.oracle.write.push([backdated.report, backdated.signature]), fx.oracle, "OlderThanLatest");
      await networkHelpers.time.increase(601);
      await viem.assertions.revertWithCustomError(fx.oracle.read.freshPrice([ETH_USD]), fx.oracle, "StaleReport");
    });

    it("refuses reports once the provider identity is revoked or its key rotated", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      // Rotated: the chain now holds another key than the identity recorded.
      await fx.keys.write.setKey([gateway.account.address, KEY.rotated, true]);
      const rotated = await signed(fx, { key: KEY.rotated });
      await viem.assertions.revertWithCustomError(fx.oracle.read.verifyReport([rotated.report, rotated.signature]), fx.oracle, "ProviderKeyRotated");
      await fx.keys.write.setKey([gateway.account.address, KEY.gateway, true]);
      await fx.agents.write.revoke([fx.providerId], { account: owner.account });
      const good = await signed(fx);
      await viem.assertions.revertWithCustomError(fx.oracle.read.verifyReport([good.report, good.signature]), fx.oracle, "ProviderInactive");
    });

    it("lets only the owner change the staleness bound, within limits", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(fx.oracle.write.setMaxAge([300n], { account: stranger.account }), fx.oracle, "NotOwner");
      await viem.assertions.revertWithCustomError(fx.oracle.write.setMaxAge([5n]), fx.oracle, "BadMaxAge");
      await fx.oracle.write.setMaxAge([300n]);
      assert.equal(await fx.oracle.read.maxAge(), 300n);
    });
  });

  // ------------------------------------------------------------------ vault

  describe("AgentVault", () => {
    it("is created per owner by the factory and holds the owner's deposits", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      assert.equal((await fx.vault.read.owner()).toLowerCase(), owner.account.address.toLowerCase());
      assert.equal((await fx.vault.read.oracle()).toLowerCase(), fx.oracle.address.toLowerCase());
      assert.equal(await fx.factory.read.vaultCount(), 1n);
      assert.equal(await fx.qeth.read.balanceOf([fx.vault.address]), E(10));
      assert.equal(await fx.qusd.read.balanceOf([fx.vault.address]), E(30_000));
      const m = await fx.vault.read.mandate();
      assert.equal(m.executor.toLowerCase(), agent.account.address.toLowerCase());
      assert.deepEqual((await fx.vault.read.pools()).map((p) => p.toLowerCase()), [fx.amm.address.toLowerCase()]);
      await viem.assertions.revertWithCustomError(fx.vault.write.deposit([fx.qeth.address, 1n], { account: stranger.account }), fx.vault, "NotOwner");
      await viem.assertions.revertWithCustomError(fx.vault.write.withdraw([fx.qeth.address, 1n, stranger.account.address], { account: agent.account }), fx.vault, "NotOwner");
      await viem.assertions.revertWithCustomError(fx.vault.write.setMandate([mandate({ expiresAt: fx.expiresAt, executor: stranger.account.address }), [fx.amm.address]], asAgent), fx.vault, "NotOwner");
    });

    it("executes a mandated rebalance both ways and records it", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const { report, signature } = await signed(fx);
      const quoted = await fx.amm.read.getAmountOut([true, E(1)]);
      const hash = await fx.vault.write.rebalance([fx.amm.address, true, E(1), 0n, report, signature], asAgent);
      const logs = (await publicClient.waitForTransactionReceipt({ hash })).logs;
      const [ev] = parseEventLogs({ abi: fx.vault.abi, logs, eventName: "Rebalanced" });
      assert.equal(ev!.args.executor.toLowerCase(), agent.account.address.toLowerCase());
      assert.equal(ev!.args.amountOut, quoted);
      assert.equal(ev!.args.oraclePrice, report.price);
      assert.equal(ev!.args.round, report.round);
      assert.equal(ev!.args.tradeQuote, E(3000));
      assert.equal(ev!.args.spentToday, E(3000));
      // The executor's report is now the oracle's latest (pull oracle).
      assert.equal((await fx.oracle.read.latest([ETH_USD]))[2], report.round);
      assert.equal(await fx.qeth.read.balanceOf([fx.vault.address]), E(9));
      assert.equal(await fx.qusd.read.balanceOf([fx.vault.address]), E(30_000) + quoted);
      // The agent's own balances never change: it holds nothing.
      assert.equal(await fx.qeth.read.balanceOf([agent.account.address]), 0n);

      // Back the other way with the same (latest) report: buying qETH with 2,000 qUSD.
      await fx.vault.write.rebalance([fx.amm.address, false, E(2000), 0n, report, signature], asAgent);
      assert.equal(await fx.vault.read.spentToday(), E(5000));
      assert.equal(await fx.vault.read.remainingToday(), E(3000));
      assert.equal(await fx.vault.read.tradeCount(), 2n);
    });

    it("refuses an executor outside the mandate", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const { report, signature } = await signed(fx);
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.vault.write.rebalance([fx.amm.address, true, E(1), 0n, report, signature], { account: stranger.account }),
        fx.vault,
        "NotExecutor",
        [stranger.account.address],
      );
      // Not even the owner trades through the executor path.
      await viem.assertions.revertWithCustomError(
        fx.vault.write.rebalance([fx.amm.address, true, E(1), 0n, report, signature], { account: owner.account }),
        fx.vault,
        "NotExecutor",
      );
    });

    it("refuses a pool outside the mandate", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const { report, signature } = await signed(fx);
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.vault.write.rebalance([fx.other.address, true, E(1), 0n, report, signature], asAgent),
        fx.vault,
        "PoolNotAllowed",
        [fx.other.address],
      );
    });

    it("refuses a trade over the per-transaction cap", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const { report, signature } = await signed(fx);
      // 2 qETH at 3,000 = 6,000 qUSD > 5,000.
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.vault.write.rebalance([fx.amm.address, true, E(2), 0n, report, signature], asAgent),
        fx.vault,
        "OverPerTxCap",
        [E(6000), E(5000)],
      );
      await viem.assertions.revertWithCustomError(
        fx.vault.write.rebalance([fx.amm.address, false, E(5001), 0n, report, signature], asAgent),
        fx.vault,
        "OverPerTxCap",
      );
    });

    it("refuses a trade over the daily cap, and resets the next UTC day", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const first = await signed(fx);
      await fx.vault.write.rebalance([fx.amm.address, false, E(4000), 0n, first.report, first.signature], asAgent);
      await fx.vault.write.rebalance([fx.amm.address, true, E(1), 0n, first.report, first.signature], asAgent);
      // 7,000 spent; 1,500 more would be 8,500 > 8,000.
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.vault.write.rebalance([fx.amm.address, false, E(1500), 0n, first.report, first.signature], asAgent),
        fx.vault,
        "OverDailyCap",
        [E(8500), E(8000)],
      );
      await networkHelpers.time.increase(86_400);
      const next = await signed(fx);
      await fx.vault.write.rebalance([fx.amm.address, false, E(1500), 0n, next.report, next.signature], asAgent);
      assert.equal(await fx.vault.read.spentToday(), E(1500));
    });

    it("refuses a trade whose execution is worse than the oracle price allows", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      // The real price is 3,200 but the pool still trades at 3,000: selling qETH there loses > 1%.
      const { report, signature } = await signed(fx, { price: priceToE8("3200") });
      await viem.assertions.revertWithCustomError(
        fx.vault.write.rebalance([fx.amm.address, true, E(1), 0n, report, signature], asAgent),
        fx.vault,
        "SlippageTooHigh",
      );
      // Buying qETH in that pool is a better price than the oracle's: allowed.
      await fx.vault.write.rebalance([fx.amm.address, false, E(1000), 0n, report, signature], asAgent);
      // At the pool's own price, with a 0.35% bound: a small trade passes (0.3% fee), but a
      // size the pool is too shallow for (fee + ~0.16% impact) is refused.
      await fx.vault.write.setMandate([mandate({ expiresAt: fx.expiresAt, slippage: 35 }), [fx.amm.address]], { account: owner.account });
      const atPool = await signed(fx, { price: await fx.amm.read.spotPrice() });
      await fx.vault.write.rebalance([fx.amm.address, false, E(10), 0n, atPool.report, atPool.signature], asAgent);
      await viem.assertions.revertWithCustomError(
        fx.vault.write.rebalance([fx.amm.address, false, E(4900), 0n, atPool.report, atPool.signature], asAgent),
        fx.vault,
        "SlippageTooHigh",
      );
    });

    it("never accepts less than the slippage floor even when the executor asks for less", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const { report, signature } = await signed(fx);
      const floor = slippageFloor(true, E(1), report.price, 100);
      const hash = await fx.vault.write.rebalance([fx.amm.address, true, E(1), 1n, report, signature], asAgent);
      const [ev] = parseEventLogs({ abi: fx.vault.abi, logs: (await publicClient.waitForTransactionReceipt({ hash })).logs, eventName: "Rebalanced" });
      assert.ok(ev!.args.amountOut >= floor);
    });

    it("refuses a stale report", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const { report, signature } = await signed(fx, { ageSeconds: 601 });
      await viem.assertions.revertWithCustomError(
        fx.vault.write.rebalance([fx.amm.address, true, E(1), 0n, report, signature], asAgent),
        fx.oracle,
        "StaleReport",
      );
    });

    it("refuses a report signed by a key that is not the oracle provider's", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const { report, signature } = await signed(fx, { key: KEY.attacker });
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.vault.write.rebalance([fx.amm.address, true, E(1), 0n, report, signature], asAgent),
        fx.oracle,
        "BadPqcSignature",
        [gateway.account.address],
      );
    });

    it("refuses a replayed old round", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const old = await signed(fx, { round: 100n });
      await fx.vault.write.rebalance([fx.amm.address, true, E("0.1"), 0n, old.report, old.signature], asAgent);
      const newer = await signed(fx, { round: 101n });
      await fx.oracle.write.push([newer.report, newer.signature], { account: stranger.account });
      // Still fresh and validly signed, but older than what the oracle has seen.
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.vault.write.rebalance([fx.amm.address, true, E("0.1"), 0n, old.report, old.signature], asAgent),
        fx.oracle,
        "OldRound",
        [100n, 101n],
      );
    });

    it("refuses a report for another pair", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const { report, signature } = await signed(fx, { pair: pairId("BTC/USD") });
      await viem.assertions.revertWithCustomError(
        fx.vault.write.rebalance([fx.amm.address, true, E(1), 0n, report, signature], asAgent),
        fx.vault,
        "WrongPair",
      );
    });

    it("refuses every trade after the mandate expires", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      await networkHelpers.time.increaseTo(fx.expiresAt + 1n);
      const { report, signature } = await signed(fx);
      await viem.assertions.revertWithCustomError(
        fx.vault.write.rebalance([fx.amm.address, true, E(1), 0n, report, signature], asAgent),
        fx.vault,
        "MandateExpired",
      );
      assert.equal(await fx.vault.read.canTrade([agent.account.address]), false);
    });

    it("lets the owner withdraw while paused, and refuses the executor while paused", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      await fx.vault.write.setPaused([true], { account: owner.account });
      const { report, signature } = await signed(fx);
      await viem.assertions.revertWithCustomError(
        fx.vault.write.rebalance([fx.amm.address, true, E(1), 0n, report, signature], asAgent),
        fx.vault,
        "VaultPaused",
      );
      await viem.assertions.revertWithCustomError(fx.vault.write.setPaused([false], asAgent), fx.vault, "NotOwner");
      const ownerEth = await fx.qeth.read.balanceOf([owner.account.address]);
      await fx.vault.write.withdraw([fx.qeth.address, E(10), owner.account.address], { account: owner.account });
      assert.equal(await fx.qeth.read.balanceOf([fx.vault.address]), 0n);
      assert.equal(await fx.qeth.read.balanceOf([owner.account.address]), ownerEth + E(10));
      await fx.vault.write.withdraw([fx.qusd.address, E(30_000), owner.account.address], { account: owner.account });
      assert.equal(await fx.qusd.read.balanceOf([fx.vault.address]), 0n);
    });

    it("refuses the executor once revoked", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.emitWithArgs(fx.vault.write.revokeExecutor({ account: owner.account }), fx.vault, "ExecutorRevoked", [
        agent.account.address,
      ]);
      const { report, signature } = await signed(fx);
      await viem.assertions.revertWithCustomError(
        fx.vault.write.rebalance([fx.amm.address, true, E(1), 0n, report, signature], asAgent),
        fx.vault,
        "NotExecutor",
      );
    });

    it("cash-out rule: sells all qETH for qUSD only once the oracle price is below the threshold", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const high = await signed(fx, { price: priceToE8("2600") });
      await viem.assertions.revertWithCustomErrorWithArgs(
        fx.vault.write.cashOut([fx.amm.address, 0n, high.report, high.signature], asAgent),
        fx.vault,
        "CashOutNotTriggered",
        [priceToE8("2600"), priceToE8("2500")],
      );
      // The price fell, and the pool already trades there (other traders sold). A 2% bound,
      // because selling the vault's 10 qETH into this pool costs ~1.2% (fee + impact).
      await fx.amm.write.swap([true, E(100), 0n, trader.account.address], { account: owner.account });
      await fx.vault.write.setMandate([mandate({ expiresAt: fx.expiresAt, slippage: 200 }), [fx.amm.address]], { account: owner.account });
      const spot = await fx.amm.read.spotPrice();
      assert.ok(spot < priceToE8("2500"), `spot ${spot}`);
      const low = await signed(fx, { price: spot });
      await viem.assertions.emit(fx.vault.write.cashOut([fx.amm.address, 0n, low.report, low.signature], asAgent), fx.vault, "CashedOut");
      assert.equal(await fx.qeth.read.balanceOf([fx.vault.address]), 0n);
      // Cash-out obeys the slippage bound but not the trade caps (10 qETH ~ 24,000 qUSD > 5,000 per tx).
      assert.equal(await fx.vault.read.spentToday(), 0n);
    });

    it("validates a new mandate and replaces its pools", async () => {
      const fx = await networkHelpers.loadFixture(deployFixture);
      const asOwner = { account: owner.account };
      const exp = fx.expiresAt;
      await viem.assertions.revertWithCustomErrorWithArgs(fx.vault.write.setMandate([mandate({ expiresAt: exp, executor: "0x0000000000000000000000000000000000000000" }), [fx.amm.address]], asOwner), fx.vault, "BadMandate", ["executor"]);
      await viem.assertions.revertWithCustomErrorWithArgs(fx.vault.write.setMandate([mandate({ expiresAt: 1n }), [fx.amm.address]], asOwner), fx.vault, "BadMandate", ["expiry"]);
      await viem.assertions.revertWithCustomErrorWithArgs(fx.vault.write.setMandate([mandate({ expiresAt: exp, perTx: E(10), perDay: E(5) }), [fx.amm.address]], asOwner), fx.vault, "BadMandate", ["caps"]);
      await viem.assertions.revertWithCustomErrorWithArgs(fx.vault.write.setMandate([mandate({ expiresAt: exp, slippage: 2001 }), [fx.amm.address]], asOwner), fx.vault, "BadMandate", ["slippage"]);
      await viem.assertions.revertWithCustomErrorWithArgs(fx.vault.write.setMandate([mandate({ expiresAt: exp }), [fx.amm.address, fx.amm.address]], asOwner), fx.vault, "BadMandate", ["pools"]);
      await fx.vault.write.setMandate([mandate({ expiresAt: exp }), [fx.other.address]], asOwner);
      assert.equal(await fx.vault.read.poolAllowed([fx.amm.address]), false);
      assert.equal(await fx.vault.read.poolAllowed([fx.other.address]), true);
      assert.equal(await fx.vault.read.mandateVersion(), 2n);
    });
  });
});
