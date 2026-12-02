/**
 * defi: deploy and drive the Liquidity Guardian on the QoreChain testnet.
 *
 *   pnpm defi deploy                 qUSD, qETH (testnet test tokens), QoreAMM, QoreOracle, AgentVaultFactory
 *   pnpm defi seed [--qeth 200]      mint test tokens, seed the pool at the live ETH/USD price, push that
 *                                    report to the oracle, create the owner's vault, deposit, set the mandate
 *   pnpm defi price [--push]         a live oracle.price report (gateway code, gateway key); --push relays it
 *   pnpm defi snapshot               a live pool.snapshot (gateway code, gateway key), checked against the chain's key
 *   pnpm defi status                 pool, oracle and the owner's vault, read from the chain
 *   pnpm defi rebalance [--qusd 500 | --qeth 0.2] [--send]
 *                                    the agent rebalances the owner's vault toward the oracle price, inside the
 *                                    mandate; without --send only simulated (eth_call from the agent's address)
 *   pnpm defi refusals [--send-over-cap]
 *                                    what the vault refuses, simulated from live state: over the per-tx cap,
 *                                    a stranger, a pool outside the mandate, a forged, stale or replayed report
 *
 * Every command that signs opens its own scoped EVM window first (contract creation needs an
 * unscoped one). On the shared testnet, run each under the chain lock. Every transaction is
 * appended to contracts/deployments/<network>.defi.json with its explorer link and cost.
 *
 * The oracle provider is the gateway's AgentRegistry identity: reports are signed here with the
 * gateway's ML-DSA-87 key by the same code the gateway runs for oracle.price
 * (apps/gateway/src/defi.ts). The owner relays transactions, so the gateway account spends nothing.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createWalletClient, encodeDeployData, getAddress, getContractAddress, http, maxUint256, parseEther, parseEventLogs, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  AGENT_ENV,
  DEFI_PAIR,
  GATEWAY_ENV,
  OWNER_ENV,
  accountFromEnv,
  agentVaultAbi,
  assertTestnet,
  classifyEvmWindowRejection,
  defiClient,
  defiRevertReason,
  deviationBps,
  evmChain,
  formatE8,
  loadEnv,
  oracleReportMessage,
  qoreNetwork,
  readEnvValue,
  registryClient,
  reportFromJson,
  signPriceReport,
  slippageFloor,
  txUrl,
  verifyPoolSnapshot,
  type DefiAddresses,
  type DefiClient,
  type PriceReport,
  type PriceReportJson,
  type UnifiedAccount,
} from "@qorax/core";
import { oraclePrice, poolSnapshot } from "../apps/gateway/src/defi.ts";
import { addEvidence, fmtQor, openScopedWindow, publicClient, readRecord, txCost, writeRecord, type EvidenceRow } from "./lib/defi-ops.ts";

loadEnv(resolve(".env"));
const net = qoreNetwork();
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const E = (n: string | number) => parseEther(String(n));
const pub = publicClient(net);

const owner = () => accountFromEnv(OWNER_ENV);
const gateway = () => accountFromEnv(GATEWAY_ENV, { GATEWAY_MNEMONIC: process.env.GATEWAY_MNEMONIC ?? readEnvValue("apps/gateway/.env", "GATEWAY_MNEMONIC") });
const agent = () => accountFromEnv(AGENT_ENV, { AGENT_MNEMONIC: process.env.AGENT_MNEMONIC ?? readEnvValue("apps/agent/.env", "AGENT_MNEMONIC") });

function addresses(): DefiAddresses {
  const r = readRecord(net);
  if (r.contracts) return r.contracts;
  throw new Error("no deployment recorded: run pnpm defi deploy");
}
const client = (): DefiClient => defiClient(net, addresses(), pub);

/** Record a sent transaction with its real cost. */
async function record(step: string, account: EvidenceRow["account"], tx: { txHash: Hex; url: string }, note?: string): Promise<void> {
  const c = await txCost(pub, tx.txHash);
  addEvidence(net, { step, account, tx: tx.txHash, url: tx.url, gasUsed: c.gasUsed.toString(), costWei: c.costWei.toString(), status: c.status, ...(note ? { note } : {}) });
  console.log(`  ${step.padEnd(34)} gas ${String(c.gasUsed).padStart(9)}  ${fmtQor(c.costWei).padStart(14)}  ${tx.url}`);
}

/** A live, gateway-signed oracle.price report: the same code and key as the gateway's capability. */
async function liveReport(gw: UnifiedAccount, oracle: Address) {
  const r = await oraclePrice({}, { signer: gw, evmChainId: net.evmChainId, net, addresses: { ...addresses(), oracle } });
  const report = reportFromJson(r.report as PriceReportJson);
  console.log(`oracle.price ${DEFI_PAIR} ${r.price}  (median of ${r.sources.filter((s) => s.used).length}: ${r.sources.map((s) => `${s.source} ${s.price ?? s.error}`).join(", ")}), round ${report.round}`);
  return { report, signature: r.signature as Hex, sources: r.sources };
}

// ------------------------------------------------------------------ deploy

function artifact(name: string): { abi: Abi; bytecode: Hex } {
  const path = resolve(`contracts/artifacts/contracts/defi/${name}.sol/${name}.json`);
  if (!existsSync(path)) throw new Error(`${name} is not compiled: run pnpm contracts:build`);
  return JSON.parse(readFileSync(path, "utf8")) as { abi: Abi; bytecode: Hex };
}

async function deploy(): Promise<void> {
  assertTestnet(net);
  const prev = readRecord(net);
  if (prev.contracts && !args.includes("--force")) throw new Error(`already deployed (${prev.contracts.amm}); --force deploys a new set`);
  const own = await owner();
  const gw = await gateway();
  const reg = registryClient(net);
  const providerId = await reg.identityOf(gw.evm as Address);
  if (!providerId) throw new Error("the gateway has no AgentRegistry identity: run pnpm registry:publish first");
  const maxAge = Number(flag("--max-age") ?? 600);
  const wallet = createWalletClient({ account: privateKeyToAccount(own.privateKey as Hex), chain: evmChain(net), transport: http(net.evmRpc) });
  const balance0 = await pub.getBalance({ address: own.evm as Address });

  await openScopedWindow(net, own, { targets: [], maxTxs: 5, maxQor: "4", label: "deploy window", account: "owner" });
  const txs: Record<string, string> = {};
  let fromBlock: bigint | undefined;
  async function create(label: string, name: string, ctorArgs: unknown[]): Promise<Address> {
    const { abi, bytecode } = artifact(name);
    const data = encodeDeployData({ abi, bytecode, args: ctorArgs });
    const gas = ((await pub.estimateGas({ account: wallet.account, data })) * 13n) / 10n;
    let hash: Hex;
    try {
      hash = await wallet.sendTransaction({ data, gas });
    } catch (e) {
      const w = classifyEvmWindowRejection(e);
      throw new Error(w ? `EVM window refused the deploy of ${label}: ${w}` : e instanceof Error ? e.message : String(e));
    }
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`${label} deploy reverted: ${txUrl(net, hash)}`);
    fromBlock ??= r.blockNumber;
    txs[label] = hash;
    await record(`deploy ${label}`, "owner", { txHash: hash, url: txUrl(net, hash) }, getAddress(r.contractAddress));
    return getAddress(r.contractAddress);
  }

  console.log(`deploying from ${own.evm}; oracle provider = gateway identity #${providerId.agentId} (${gw.cosmos}), maxAge ${maxAge}s`);
  const qusd = await create("qUSD", "QoraxTestToken", ["Qorax Test USD (testnet, no value)", "qUSD", E(1_000), E(10_000)]);
  const qeth = await create("qETH", "QoraxTestToken", ["Qorax Test ETH (testnet, no value)", "qETH", E(1), E(5)]);
  const amm = await create("QoreAMM qETH/qUSD", "QoreAMM", [qeth, qusd, "Qorax AMM LP qETH/qUSD (testnet)", "qLP"]);
  const oracle = await create("QoreOracle", "QoreOracle", [reg.addresses.agentRegistry, providerId.agentId, BigInt(maxAge)]);
  const vaultFactory = await create("AgentVaultFactory", "AgentVaultFactory", [oracle]);

  const r = readRecord(net);
  writeRecord(net, {
    ...r,
    deployer: own.evm as Address,
    deployedAt: new Date().toISOString(),
    compiler: "solc 0.8.28, optimizer 200 runs (hardhat production profile)",
    fromBlock: String(fromBlock),
    pair: DEFI_PAIR,
    oracleProviderAgentId: providerId.agentId.toString(),
    oracleMaxAge: maxAge,
    contracts: { qusd, qeth, amm, oracle, vaultFactory },
    deployTxs: txs,
  });
  const spent = balance0 - (await pub.getBalance({ address: own.evm as Address }));
  console.log(`\nowner spent ${fmtQor(spent)}. Built-in addresses for packages/core/src/defi.ts (DEFI_DEPLOYMENTS.testnet):`);
  console.log(JSON.stringify({ qusd, qeth, amm, oracle, vaultFactory, fromBlock: String(fromBlock), pair: DEFI_PAIR, oracleProviderAgentId: providerId.agentId.toString() }, null, 2));
}

// ------------------------------------------------------------------ seed

async function seed(): Promise<void> {
  assertTestnet(net);
  const a = addresses();
  const dc = client();
  const own = await owner();
  const gw = await gateway();
  const ag = await agent();
  const ownerAddr = own.evm as Address;
  const balance0 = await pub.getBalance({ address: ownerAddr });
  const live = await liveReport(gw, a.oracle);
  const poolEth = E(flag("--qeth") ?? 200);
  const poolUsd = (poolEth * live.report.price) / 100_000_000n;

  // The vault the factory will create next: CREATE address from the factory's nonce.
  const count = (await pub.readContract({ address: a.vaultFactory, abi: [{ type: "function", name: "vaultCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const, functionName: "vaultCount" })) as bigint;
  const predicted = getContractAddress({ from: a.vaultFactory, nonce: count + 1n });
  const existing = (await dc.vaultsOf(ownerAddr))[0];
  const vault = existing ?? predicted;
  await openScopedWindow(net, own, { targets: [a.qeth, a.qusd, a.amm, a.oracle, a.vaultFactory, vault], maxTxs: 13, maxQor: "3", label: "seed window", account: "owner" });

  const [r0] = await pub.readContract({ address: a.amm, abi: [{ type: "function", name: "getReserves", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }, { type: "uint256" }, { type: "uint64" }] }] as const, functionName: "getReserves" });
  const vaultEth = E(flag("--vault-qeth") ?? 5);
  const vaultUsd = E(flag("--vault-qusd") ?? 10_000);
  if (r0 === 0n) {
    await record("mint qETH to owner (test token)", "owner", await dc.mint(own, a.qeth, ownerAddr, poolEth + vaultEth + E(50)));
    await record("mint qUSD to owner (test token)", "owner", await dc.mint(own, a.qusd, ownerAddr, poolUsd + vaultUsd + E(100_000)));
    await record("approve QoreAMM qETH", "owner", await dc.approve(own, a.qeth, a.amm, maxUint256));
    await record("approve QoreAMM qUSD", "owner", await dc.approve(own, a.qusd, a.amm, maxUint256));
    await record("addLiquidity", "owner", await dc.addLiquidity(own, { amount0: poolEth, amount1: poolUsd, to: ownerAddr }), `${poolEth / 10n ** 18n} qETH + ${poolUsd / 10n ** 18n} qUSD at ${formatE8(live.report.price)}`);
  } else console.log("pool already seeded");

  await record("oracle push (live report)", "owner", await dc.pushReport(own, live.report, live.signature), `ETH/USD ${formatE8(live.report.price)} round ${live.report.round}`);

  let vaultAddr = existing;
  if (!vaultAddr) {
    const { vault: v, tx } = await dc.createVault(own);
    if (v !== predicted) throw new Error(`vault at ${v}, predicted ${predicted}`);
    vaultAddr = v;
    await record("createVault", "owner", tx, v);
  }
  for (const [label, token, amount] of [["qETH", a.qeth, vaultEth], ["qUSD", a.qusd, vaultUsd]] as const) {
    const { approve, deposit } = await dc.deposit(own, ownerAddr, vaultAddr, token, amount);
    if (approve) await record(`approve vault ${label}`, "owner", approve);
    await record(`deposit ${label}`, "owner", deposit, `${amount / 10n ** 18n} ${label}`);
  }
  const now = BigInt(Math.floor(Date.now() / 1000));
  const mandate = {
    executor: ag.evm as Address,
    expiresAt: now + BigInt(Number(flag("--days") ?? 7) * 86_400),
    pair: DEFI_PAIR,
    maxTradeQuotePerTx: E(flag("--per-tx") ?? 1_000),
    maxTradeQuotePerDay: E(flag("--per-day") ?? 3_000),
    maxSlippageBps: Number(flag("--slippage-bps") ?? 150),
    cashOutBelowPrice: (live.report.price * 80n) / 100n,
    dataBudgetWei: E(flag("--data-budget") ?? "0.05"),
  };
  await record("setMandate", "owner", await dc.setMandate(own, vaultAddr, mandate, [a.amm]), `executor agent ${ag.evm}, ${mandate.maxTradeQuotePerTx / 10n ** 18n}/tx ${mandate.maxTradeQuotePerDay / 10n ** 18n}/day qUSD, ${mandate.maxSlippageBps} bps, cash out below ${formatE8(mandate.cashOutBelowPrice)}`);
  const r = readRecord(net);
  writeRecord(net, { ...r, ownerVault: vaultAddr });
  console.log(`\nvault ${vaultAddr}; owner spent ${fmtQor(balance0 - (await pub.getBalance({ address: ownerAddr })))}`);
}

// ------------------------------------------------------------------ price, status

async function price(): Promise<void> {
  const a = addresses();
  const gw = await gateway();
  const live = await liveReport(gw, a.oracle);
  const dc = client();
  const check = await dc.verifyReportOnChain(live.report, live.signature);
  console.log(`QoreOracle.verifyReport (eth_call, pqcVerify on chain): ${check.ok ? `OK, price ${formatE8(check.price)}` : `REFUSED ${check.reason}`}`);
  const onChainBytes = await dc.reportMessageOnChain(live.report);
  console.log(`reportMessage bytes match the contract: ${onChainBytes === oracleReportMessage(net.evmChainId, a.oracle, live.report)}`);
  if (!args.includes("--push")) return;
  const own = await owner();
  await openScopedWindow(net, own, { targets: [a.oracle], maxTxs: 1, maxQor: "1", label: "oracle push window", account: "owner" });
  await record("oracle push (live report)", "owner", await dc.pushReport(own, live.report, live.signature), `ETH/USD ${formatE8(live.report.price)} round ${live.report.round}`);
}

/** pool.snapshot as the gateway serves it (same code, the gateway's key, reads through the egress guard). */
async function snapshot(): Promise<void> {
  const gw = await gateway();
  const r = await poolSnapshot({ sizes: ["0.1", "1", "5"], maxEvents: 5 }, { signer: gw, evmChainId: net.evmChainId, net, addresses: addresses() });
  const key = await client().oracleProviderKey();
  const s = r.snapshot;
  console.log(`pool.snapshot block ${s.block}: ${s.reserve0} / ${s.reserve1} wei, spot ${s.spotPrice}, oracle ${s.oracle?.price} (${s.oracle?.poolVsOracleBps} bps), ${s.recentSyncs.length} recent Syncs, ${s.recentSwaps.length} recent Swaps`);
  for (const d of s.depth) console.log(`  ${d.side.padEnd(10)} in ${d.amountIn} -> ${d.amountOut}  exec ${d.executionPrice}  impact ${d.priceImpactBps} bps`);
  console.log(`signed ${r.signatureAlgorithm} by ${r.signer.qor}; verifies under the key the chain holds for ${key.evmAddress}: ${verifyPoolSnapshot(s, r.signature as Hex, key.pubkey)}`);
}

async function status(): Promise<void> {
  const a = addresses();
  const dc = client();
  const pool = await dc.readPool();
  const oracle = await dc.readOracle();
  console.log(`QoreAMM ${a.amm}  (qETH/qUSD, testnet test tokens)`);
  console.log(`  reserves ${pool.reserve0 / 10n ** 18n} qETH / ${pool.reserve1 / 10n ** 18n} qUSD, spot ${formatE8(pool.spotPrice)}, swaps ${pool.swapCount}, block ${pool.block}`);
  for (const d of pool.depthAtImpact) console.log(`  depth ${d.impactBps} bps: sell ${fmt18(d.sellToken0)} qETH or ${fmt18(d.sellToken1)} qUSD`);
  console.log(`QoreOracle ${a.oracle}  provider #${oracle.provider.agentId} ${oracle.provider.qorAddress} (${oracle.provider.active ? "active" : "INACTIVE"})`);
  console.log(`  ${DEFI_PAIR} ${formatE8(oracle.price)} round ${oracle.round} at ${new Date(oracle.timestamp * 1000).toISOString()} (${oracle.fresh ? "fresh" : "stale"}, maxAge ${oracle.maxAge}s)`);
  if (oracle.price > 0n) console.log(`  pool vs oracle: ${deviationBps(pool.spotPrice, oracle.price)} bps`);
  const v = readRecord(net).ownerVault;
  if (!v) return;
  const s = await dc.readVault(v);
  console.log(`AgentVault ${v}  owner ${s.owner}${s.paused ? "  PAUSED" : ""}`);
  console.log(`  holds ${fmt18(s.balances.qeth)} qETH + ${fmt18(s.balances.qusd)} qUSD; trades ${s.tradeCount}; spent today ${fmt18(s.spentToday)} of ${fmt18(s.mandate.maxTradeQuotePerDay)} qUSD`);
  console.log(`  mandate v${s.mandateVersion}: executor ${s.mandate.executor}, ${fmt18(s.mandate.maxTradeQuotePerTx)} qUSD/tx, ${s.mandate.maxSlippageBps} bps, cash out below ${formatE8(s.mandate.cashOutBelowPrice)}, expires ${new Date(Number(s.mandate.expiresAt) * 1000).toISOString()}`);
}

const fmt18 = (v: bigint) => {
  const s = (Number(v / 10n ** 14n) / 10_000).toString();
  return s;
};

// ------------------------------------------------------------------ the agent

/** Pick a trade that moves the pool toward the oracle price, sized within the mandate. */
function plan(poolSpot: bigint, oracleE8: bigint, perTx: bigint): { zeroForOne: boolean; amountIn: bigint } {
  const qusd = flag("--qusd");
  const qeth = flag("--qeth");
  if (qusd) return { zeroForOne: false, amountIn: E(qusd) };
  if (qeth) return { zeroForOne: true, amountIn: E(qeth) };
  // Pool above the oracle: qETH is dear there, sell some; below: buy qETH with qUSD. Half the per-tx cap.
  const half = perTx / 2n;
  return poolSpot > oracleE8 ? { zeroForOne: true, amountIn: (half * 100_000_000n) / oracleE8 } : { zeroForOne: false, amountIn: half };
}

async function rebalance(): Promise<void> {
  assertTestnet(net);
  const a = addresses();
  const vault = readRecord(net).ownerVault;
  if (!vault) throw new Error("no vault: run pnpm defi seed");
  const dc = client();
  const gw = await gateway();
  const ag = await agent();
  const v = await dc.readVault(vault);
  const pool = await dc.readPool({ sizes: [] });
  const live = await liveReport(gw, a.oracle);
  const t = plan(pool.spotPrice, live.report.price, v.mandate.maxTradeQuotePerTx);
  const floor = slippageFloor(t.zeroForOne, t.amountIn, live.report.price, v.mandate.maxSlippageBps);
  const args_ = { pool: a.amm, zeroForOne: t.zeroForOne, amountIn: t.amountIn, minOut: floor, report: live.report, signature: live.signature };
  console.log(`pool ${formatE8(pool.spotPrice)} vs oracle ${formatE8(live.report.price)} (${deviationBps(pool.spotPrice, live.report.price)} bps): ${t.zeroForOne ? `sell ${fmt18(t.amountIn)} qETH` : `sell ${fmt18(t.amountIn)} qUSD for qETH`}, minOut ${fmt18(floor)}`);
  const sim = await dc.simulateRebalance(ag.evm as Address, vault, args_);
  console.log(`simulated as the agent (${ag.evm}): ${sim ?? "would execute"}`);
  if (!args.includes("--send") || sim) return;
  const before = await pub.getBalance({ address: ag.evm as Address });
  await openScopedWindow(net, ag, { targets: [vault], maxTxs: 1, maxQor: "0.5", blocks: 200, label: "agent window (vault only)", account: "agent" });
  // Re-sign right before sending, so the report is as fresh as possible.
  const fresh = await liveReport(gw, a.oracle);
  const tx = await dc.rebalance(ag, vault, { ...args_, report: fresh.report, signature: fresh.signature, minOut: slippageFloor(t.zeroForOne, t.amountIn, fresh.report.price, v.mandate.maxSlippageBps) });
  await record("agent rebalance (mandated)", "agent", tx, `${t.zeroForOne ? "sell qETH" : "buy qETH"} ${fmt18(t.amountIn)}, oracle ${formatE8(fresh.report.price)} round ${fresh.report.round}`);
  const [ev] = parseEventLogs({ abi: agentVaultAbi, logs: tx.logs, eventName: "Rebalanced" });
  if (ev) console.log(`Rebalanced: in ${fmt18(ev.args.amountIn)} out ${fmt18(ev.args.amountOut)}, execution ${formatE8(ev.args.executionPrice)} vs oracle ${formatE8(ev.args.oraclePrice)}, spent today ${fmt18(ev.args.spentToday)} qUSD`);
  console.log(`agent spent ${fmtQor(before - (await pub.getBalance({ address: ag.evm as Address })))}`);
}

/** Live refusals, simulated as eth_call against the current chain state (no gas). */
async function refusals(): Promise<void> {
  const a = addresses();
  const vault = readRecord(net).ownerVault;
  if (!vault) throw new Error("no vault: run pnpm defi seed");
  const dc = client();
  const gw = await gateway();
  const ag = await agent();
  const own = await owner();
  const v = await dc.readVault(vault);
  const live = await liveReport(gw, a.oracle);
  const p = live.report.price;
  const base = { pool: a.amm, zeroForOne: false, amountIn: E(10), minOut: 0n, report: live.report, signature: live.signature };
  const overCap = { ...base, amountIn: v.mandate.maxTradeQuotePerTx + E(1) };
  const forged: Hex = signPriceReport(ag, net.evmChainId, a.oracle, live.report);
  const stale: PriceReport = { ...live.report, timestamp: live.report.timestamp - 3_600n, round: live.report.round - 3_600_000n };
  const oracle = await dc.readOracle();
  const replay: PriceReport = { ...live.report, round: oracle.round > 0n ? oracle.round - 1n : 1n };
  const cases: [string, Address, typeof base][] = [
    ["over the per-tx cap (agent)", ag.evm as Address, overCap],
    ["executor outside the mandate (owner calls)", own.evm as Address, base],
    ["pool outside the mandate", ag.evm as Address, { ...base, pool: a.qusd }],
    ["report signed by the agent's own ML-DSA-87 key", ag.evm as Address, { ...base, signature: forged }],
    ["tampered price (2x) under the provider's signature", ag.evm as Address, { ...base, report: { ...live.report, price: p * 2n } }],
    ["stale report (1 h old)", ag.evm as Address, { ...base, report: stale, signature: signPriceReport(gw, net.evmChainId, a.oracle, stale) }],
    ["replayed older round", ag.evm as Address, { ...base, report: replay, signature: signPriceReport(gw, net.evmChainId, a.oracle, replay) }],
  ];
  for (const [label, from, c] of cases) console.log(`  ${label.padEnd(52)} ${(await dc.simulateRebalance(from, vault, c)) ?? "WOULD EXECUTE"}`);
  if (!args.includes("--send-over-cap")) return;
  // Mine the over-cap refusal from the agent: the vault reverts it on chain (costs at least half the gas limit).
  await openScopedWindow(net, ag, { targets: [vault], maxTxs: 1, maxQor: "0.3", blocks: 200, label: "agent window (vault only)", account: "agent" });
  const tx = await dc.sendExpectingRevert(ag, { address: vault, abi: agentVaultAbi as Abi, functionName: "rebalance", args: [overCap.pool, overCap.zeroForOne, overCap.amountIn, 0n, live.report, live.signature] }, 400_000n);
  await record("agent rebalance over the cap (refused)", "agent", tx, `status ${tx.status}; eth_call before: OverPerTxCap`);
}

// ------------------------------------------------------------------ main

const commands: Record<string, () => Promise<void>> = { deploy, seed, price, snapshot, status, rebalance, refusals };
const cmd = args[0] ?? "status";
const run = commands[cmd];
if (!run) {
  console.error(`Use: ${Object.keys(commands).join(" | ")}`);
  process.exit(1);
}
run().catch((e: unknown) => {
  console.error(defiRevertReason(e) ?? (e instanceof Error ? e.message : e));
  process.exitCode = 1;
});
