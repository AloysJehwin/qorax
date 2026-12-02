import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addressFromPublicKey, deriveCanonicalPqKey, deriveClassicalKey, signMessage } from "@qorechain/qoresign";
import { decodeFunctionData, getAddress, keccak256, toHex } from "viem";
import {
  aggregateLedger,
  capabilityByPrice,
  entriesFromEscrow,
  entriesFromL2,
  entriesFromRestTx,
  entriesFromVault,
  normalizeQoreSignSignature,
  prepareWalletAction,
  PrepareError,
  resolveWalletContracts,
  tradeCostQuote,
  verifyQoreSignMessage,
  walletRollupAbi,
  walletVaultAbi,
  type LedgerEntry,
  type QoreNetwork,
  type RestTx,
} from "./index.ts";

const net: QoreNetwork = {
  name: "testnet",
  chainId: "qorechain-diana",
  evmChainId: 9800,
  rest: "https://rest.invalid",
  rpc: "https://rpc.invalid",
  evmRpc: "https://evm.invalid",
  explorer: "https://explore.qore.network",
};
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

describe("QoreSign message verification (QoreX signArbitrary)", () => {
  const classical = deriveClassicalKey({ mnemonic: MNEMONIC, type: "eth_secp256k1" });
  const signer = addressFromPublicKey(classical.publicKey, "eth_secp256k1").bech32;
  const pq = deriveCanonicalPqKey({ mnemonic: MNEMONIC, address: signer });
  const otherClassical = deriveClassicalKey({ mnemonic: MNEMONIC, type: "eth_secp256k1", index: 1 });
  const other = deriveCanonicalPqKey({ mnemonic: MNEMONIC, address: addressFromPublicKey(otherClassical.publicKey, "eth_secp256k1").bech32 });
  const data = "qorax:mcp-auth:v1\n{\"taskId\":\"0x01\"}";
  const sig = signMessage({ chainId: net.chainId, signer, data, classicalKey: classical, pqKey: pq });
  const onChain = async (a: string) => (a === signer ? pq.publicKey : undefined);

  it("accepts a hybrid signature that verifies against the key registered on chain", async () => {
    assert.deepEqual(await verifyQoreSignMessage({ chainId: net.chainId, signer, data, signature: sig, publicKeyOf: onChain }), { ok: true });
  });

  it("accepts QoreX's Keplr-shaped fields (pub_key, signature) plus pq", async () => {
    const keplr = { pub_key: { type: "ethermint/PubKeyEthSecp256k1", value: sig.classical.publicKey }, signature: sig.classical.signature, pq: sig.pq, signatureType: "ml-dsa-87-hybrid" };
    assert.equal(normalizeQoreSignSignature(keplr, signer)?.classical.keyType, "eth_secp256k1");
    assert.deepEqual(await verifyQoreSignMessage({ chainId: net.chainId, signer, data, signature: keplr, publicKeyOf: onChain }), { ok: true });
  });

  it("refuses a changed message, another chain, a classical-only signature, an unregistered or different key", async () => {
    const check = (o: Partial<Parameters<typeof verifyQoreSignMessage>[0]>) =>
      verifyQoreSignMessage({ chainId: net.chainId, signer, data, signature: sig, publicKeyOf: onChain, ...o });
    assert.equal((await check({ data: data.replace("0x01", "0x02") })).ok, false);
    assert.equal((await check({ chainId: "qorechain-vladi" })).ok, false);
    const { pq: _pq, ...classicalOnly } = sig;
    assert.equal((await check({ signature: { ...classicalOnly, signatureType: "secp256k1" } })).ok, false);
    assert.deepEqual(await check({ publicKeyOf: async () => undefined }), { ok: false, reason: "the signer has no ML-DSA-87 key registered on chain" });
    assert.equal((await check({ publicKeyOf: async () => other.publicKey })).ok, false);
    assert.equal((await check({ signature: { junk: true } })).ok, false);
    assert.equal((await check({ data: "x".repeat(4097) })).ok, false);
  });
});

describe("wallet contracts and prepared transactions", () => {
  const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);

  it("resolves addresses from the env JSON, then the deployment tables, then the escrow", () => {
    const c = resolveWalletContracts(net, {
      escrow: A(1),
      env: { QORAX_WALLET_CONTRACTS: JSON.stringify({ qUSD: A(2) }) },
      coreExports: {
        L2_DEPLOYMENTS: { testnet: { rollup: A(3), deployedAt: 5 } },
        DEFI_DEPLOYMENTS: { testnet: { qUSD: A(9), qETH: { address: A(4) }, pool: A(5), oracle: A(6), vaultFactory: A(7) } },
      },
    });
    assert.equal(c.qUSD, A(2));
    assert.equal(c.sources.qUSD, "QORAX_WALLET_CONTRACTS");
    assert.equal(c.qETH, A(4));
    assert.equal(c.rollup, A(3));
    assert.equal(c.vaultFactory, A(7));
    assert.equal(c.escrow, A(1));
    assert.equal(c.vault, undefined);
  });

  it("encodes the L2 deposit for the user's wallet and refuses what is not deployed", () => {
    const c = resolveWalletContracts(net, { escrow: A(1), env: {}, coreExports: { L2_DEPLOYMENTS: { address: A(3) } } });
    const [tx] = prepareWalletAction(net, c, { action: "l2Deposit", account: A(8), amountWei: "1500000000000000000" }, A(8));
    assert.equal(tx!.to, A(3));
    assert.equal(tx!.value, "0x14d1120d7b160000");
    assert.equal(tx!.chainId, "0x2648");
    assert.match(tx!.description, /your L2 account/);
    assert.deepEqual(decodeFunctionData({ abi: walletRollupAbi, data: tx!.data }).args, [A(8)]);
    assert.throws(() => prepareWalletAction(net, c, { action: "faucet", token: "qUSD" }), PrepareError);
    assert.throws(() => prepareWalletAction(net, c, { action: "l2Deposit", account: A(8), amountWei: "0" }), /above 0/);
    assert.throws(() => prepareWalletAction(net, c, { action: "l2Deposit", account: A(8), amountWei: (51n * 10n ** 18n).toString() }), /50 QOR/);
    assert.throws(() => prepareWalletAction(net, c, { action: "l2Deposit", account: "0x12", amountWei: "1" }), /0x address/);
  });

  it("prepares approve then deposit for a vault, a mandate, a gas transfer and a task close", () => {
    const c = resolveWalletContracts(net, { escrow: A(1), env: {}, coreExports: { DEFI_DEPLOYMENTS: { qUSD: A(2), vaultFactory: A(7) } } });
    const steps = prepareWalletAction(net, c, { action: "vaultDeposit", vault: A(10), token: "qUSD", amount: "1000" });
    assert.deepEqual(steps.map((s) => s.call), ["qUSD.approve", "AgentVault.deposit"]);
    assert.equal(steps[0]!.to, A(2));
    assert.equal(steps[1]!.to, A(10));

    const pair = keccak256(toHex("ETH/USD"));
    const [m] = prepareWalletAction(net, c, {
      action: "setMandate",
      vault: A(10),
      pools: [A(5)],
      mandate: { executor: A(11), expiresAt: "1900000000", pair, maxTradeQuotePerTx: "100", maxTradeQuotePerDay: "300", maxSlippageBps: 50, cashOutBelowPrice: "0", dataBudgetWei: "1000" },
    });
    const decoded = decodeFunctionData({ abi: walletVaultAbi, data: m!.data });
    assert.equal(decoded.functionName, "setMandate");
    assert.equal((decoded.args![0] as { maxSlippageBps: number }).maxSlippageBps, 50);
    assert.throws(
      () =>
        prepareWalletAction(net, c, {
          action: "setMandate",
          vault: A(10),
          pools: [A(5)],
          mandate: { executor: A(11), expiresAt: "1900000000", pair, maxTradeQuotePerTx: "300", maxTradeQuotePerDay: "100", maxSlippageBps: 50, cashOutBelowPrice: "0", dataBudgetWei: "0" },
        }),
      /daily cap/,
    );

    const [gas] = prepareWalletAction(net, c, { action: "fundAgentGas", agent: A(11), amountWei: "500000000000000000" });
    assert.equal(gas!.data, "0x");
    assert.equal(gas!.to, A(11));
    const [close] = prepareWalletAction(net, c, { action: "closeTask", taskId: `0x${"ab".repeat(32)}` });
    assert.equal(close!.to, A(1));
    assert.equal(close!.call, "TaskEscrow.close");
  });
});

describe("charges ledger", () => {
  const owner = { evm: "0xe60eaaa4240b2eb3a3a9325e813def12f3e632d4", cosmos: "qor1uc824fpypvht8gafxf0gz000zte7vvk5puphaw" };
  const agent = "0x00000000000000000000000000000000000000a9";
  const provider = "0x00000000000000000000000000000000000000b1";
  const b64 = (hex: string) => Buffer.from(hex.slice(2), "hex").toString("base64");

  const windowTx: RestTx = {
    txhash: "522EFF",
    height: "100",
    timestamp: "2026-12-01T18:51:55Z",
    tx: { body: { messages: [{ "@type": "/qorechain.pqc.v1.MsgOpenEVMWindow", sender: owner.cosmos }] }, auth_info: { fee: { amount: [{ denom: "uqor", amount: "120000" }] } } },
  };
  const evmTx = (from: string, to: string, amount: string, fee: string, hash: string): RestTx => ({
    txhash: hash.slice(2).toUpperCase(),
    height: "101",
    timestamp: "2026-12-01T18:52:10Z",
    events: [
      { type: "tx", attributes: [{ key: "fee", value: `${fee}uqor` }] },
      { type: "ethereum_tx", attributes: [{ key: "amount", value: amount }, { key: "ethereumTxHash", value: hash }, { key: "recipient", value: to }, { key: "txGasUsed", value: "21000" }] },
    ],
    tx: { body: { messages: [{ "@type": "/cosmos.evm.vm.v1.MsgEthereumTx", from: b64(from) }] }, auth_info: { fee: { amount: [{ denom: "aqor", amount: "9" }], gas_limit: "21000" } } },
  });

  it("reads window fees, gas fees and x402 payments from indexed transactions the payer signed", () => {
    const ctx = { payer: owner, payTo: new Map([[provider, "Qorax gateway"]]), capabilityOf: capabilityByPrice([{ id: "research.competitors", priceUqor: "500000" }]), explorer: net.explorer };
    const w = entriesFromRestTx(windowTx, ctx);
    assert.equal(w.length, 1);
    assert.equal(w[0]!.kind, "window-fee");
    assert.equal(w[0]!.amountWei, "120000000000000000");

    const pay = entriesFromRestTx(evmTx(owner.evm, provider, "500000000000000000", "3000000000000000", `0x${"11".repeat(32)}`), ctx);
    assert.deepEqual(pay.map((e) => e.kind), ["gas-fee", "x402-payment"]);
    assert.equal(pay[1]!.capability, "research.competitors");
    assert.equal(pay[1]!.provider, getAddress(provider));
    assert.equal(pay[0]!.amountWei, "3000000000000000");

    // Signed by someone else: the REST query also matches internal senders.
    assert.deepEqual(entriesFromRestTx(evmTx(agent, provider, "1", "1", `0x${"22".repeat(32)}`), ctx), []);
    // A failed tx still paid its fee, and paid no one.
    const failed = entriesFromRestTx({ ...evmTx(owner.evm, provider, "500000000000000000", "7", `0x${"33".repeat(32)}`), code: 5 }, ctx);
    assert.deepEqual(failed.map((e) => e.kind), ["gas-fee"]);
    assert.match(failed[0]!.note ?? "", /failed/);
  });

  it("keeps only escrow charges on the user's own tasks, with the agent and the capability", () => {
    const opened = [
      { taskId: "0xaa", owner: owner.evm, agent },
      { taskId: "0xbb", owner: "0x00000000000000000000000000000000000000cc", agent },
    ];
    const charges = [
      { taskId: "0xaa", receiptId: "0x01", provider, amount: 500000000000000000n, block: 10n, tx: "0xt1" },
      { taskId: "0xbb", receiptId: "0x02", provider, amount: 1n, block: 11n, tx: "0xt2" },
    ];
    const e = entriesFromEscrow(owner.evm, opened, charges, { capabilityOf: capabilityByPrice([{ id: "research.competitors", priceUqor: "500000" }]), explorer: net.explorer });
    assert.equal(e.length, 1);
    assert.equal(e[0]!.agent, getAddress(agent));
    assert.equal(e[0]!.capability, "research.competitors");
  });

  it("prices vault trades against the oracle and attributes L2 ticks to the agent", () => {
    assert.equal(tradeCostQuote({ oraclePrice: 3000_00000000n, executionPrice: 2985_00000000n, tradeQuote: 1000n * 10n ** 18n, sellsBase: true }), 5n * 10n ** 18n);
    assert.equal(tradeCostQuote({ oraclePrice: 3000_00000000n, executionPrice: 3010_00000000n, tradeQuote: 10n ** 18n, sellsBase: true }), 0n);
    const v = entriesFromVault(owner.evm, [{ vault: "0x1", executor: agent, pool: provider, amountIn: 1n, amountOut: 1n, oraclePrice: 100n, executionPrice: 99n, tradeQuote: 1000n, block: 5n, tx: "0xv" }], { quoteAsset: "qUSD", explorer: net.explorer });
    assert.equal(v[0]!.amountWei, "10");
    assert.equal(v[0]!.asset, "qUSD");

    const l2 = entriesFromL2(new Map([[agent, { agent }]]), [
      { txId: "t1", payer: agent, payee: provider, amountWei: "1000000000000000", memo: "oracle.tick ETH/USD", sequencedAt: 1764615000, batchIndex: 3, status: "batched" },
      { txId: "t1", payer: agent, payee: provider, amountWei: "1000000000000000" },
      { txId: "t2", payer: provider, payee: agent, amountWei: "5" },
    ]);
    assert.equal(l2.length, 1);
    assert.equal(l2[0]!.capability, "oracle.tick");
    assert.match(l2[0]!.note ?? "", /batch 3/);
  });

  it("aggregates by kind, agent, capability and provider, with a timeline", () => {
    const base = { asset: "QOR", payer: getAddress(owner.evm), source: "test" } as const;
    const entries: LedgerEntry[] = [
      { ...base, id: "1", kind: "l2-payment", amountWei: "10", at: "2026-12-01T10:05:00Z", agent, capability: "oracle.tick", provider },
      { ...base, id: "2", kind: "l2-payment", amountWei: "15", at: "2026-12-01T10:45:00Z", agent, capability: "oracle.tick", provider },
      { ...base, id: "3", kind: "gas-fee", amountWei: "7", at: "2026-12-01T12:00:00Z", provider: "network" },
      { ...base, id: "4", kind: "vault-trade", amountWei: "3", asset: "qUSD", at: "2026-12-01T12:30:00Z", agent, capability: "vault.rebalance", provider },
    ];
    const s = aggregateLedger(entries);
    assert.deepEqual(s.entries.map((e) => e.id), ["4", "3", "2", "1"]);
    assert.deepEqual(s.totals, { qUSD: "3", QOR: "32" });
    assert.deepEqual(s.byKind["l2-payment"], { QOR: { amountWei: "25", count: 2 } });
    assert.equal(s.byAgent[agent]!.QOR!.amountWei, "25");
    assert.equal(s.byAgent["you (no agent)"]!.QOR!.amountWei, "7");
    assert.equal(s.byCapability["network fees"]!.QOR!.amountWei, "7");
    assert.equal(s.timelineUnit, "hour");
    assert.deepEqual(s.timeline, [
      { t: "2026-12-01T10:00:00Z", byKind: { "l2-payment": "25" } },
      { t: "2026-12-01T12:00:00Z", byKind: { "gas-fee": "7" } },
    ]);
  });
});
