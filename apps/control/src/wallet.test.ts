import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addressFromPublicKey, deriveCanonicalPqKey, deriveClassicalKey, signMessage } from "@qorechain/qoresign";
import { getAddress, type Address } from "viem";
import { resolveWalletContracts, type PreparedTx, type QoreNetwork, type RestTx } from "@qorax/core";
import { parseAccount, walletRoutes, type L2Reader, type WalletChain, type WalletDeps } from "./wallet.ts";

const net: QoreNetwork = {
  name: "testnet",
  chainId: "qorechain-diana",
  evmChainId: 9800,
  rest: "https://rest.invalid",
  rpc: "https://rpc.invalid",
  evmRpc: "https://evm-testnet.qore.host",
  explorer: "https://explore.qore.network",
};
const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const USER = { evm: getAddress("0xe60eaaa4240b2eb3a3a9325e813def12f3e632d4") as Address, cosmos: "qor1uc824fpypvht8gafxf0gz000zte7vvk5puphaw" };
const AGENT = { evm: A(0xa9), cosmos: "" };
const ESCROW = A(1);
const PROVIDER = A(0xb1);
const QOR = 10n ** 18n;

function fakeChain(o: { restTxs?: Record<string, RestTx[]> } = {}) {
  const calls: string[] = [];
  const chain: WalletChain = {
    head: async () => 11_000_000n,
    balance: async (a) => (calls.push(`balance ${a}`), a === AGENT.evm ? QOR / 10n : 7n * QOR),
    erc20Balance: async (t) => (t === A(2) ? 1000n * QOR : 2n * QOR),
    vaultsOf: async () => [A(20)],
    vault: async (v) => ({ address: v, owner: USER.evm, paused: false, qUSD: "5", qETH: "1", mandate: null, remainingToday: null }),
    escrowEvents: async () => ({
      complete: true,
      opened: [
        { taskId: "0xaa", owner: USER.evm, agent: AGENT.evm },
        { taskId: "0xbb", owner: A(0xcc), agent: AGENT.evm },
      ],
      charges: [
        { taskId: "0xaa", receiptId: "0x01", provider: PROVIDER, amount: QOR / 2n, block: 10_999_000n, tx: "0xc1" },
        { taskId: "0xbb", receiptId: "0x02", provider: PROVIDER, amount: QOR, block: 10_999_001n, tx: "0xc2" },
      ],
    }),
    vaultTrades: async () => [{ vault: A(20), executor: AGENT.evm, pool: A(5), amountIn: 1n, amountOut: 1n, oraclePrice: 3000_00000000n, executionPrice: 2970_00000000n, tradeQuote: 100n * QOR, sellsBase: true, block: 10_999_500n, tx: "0xv1" }],
    blockTimes: async (bs) => new Map(bs.map((b) => [b, 1_764_600_000 + Number(b - 10_999_000n)])),
    restTxs: async (qor) => (calls.push(`rest ${qor}`), o.restTxs?.[qor] ?? []),
    stats: () => ({ calls: calls.length, rateLimited: 0 }),
  };
  return { chain, calls };
}

function setup(over: Partial<WalletDeps> = {}) {
  const f = fakeChain();
  const executed: PreparedTx[][] = [];
  const deps: WalletDeps = {
    net,
    mode: "local",
    escrow: ESCROW,
    provider: PROVIDER,
    owner: USER,
    agent: async () => ({ evm: AGENT.evm, cosmos: "qor1agent" }),
    capabilities: async () => [{ id: "research.competitors", priceUqor: "500000" }],
    contracts: resolveWalletContracts(net, { escrow: ESCROW, env: {}, coreExports: { DEFI_DEPLOYMENTS: { qUSD: A(2), qETH: A(3), vaultFactory: A(7) }, L2_DEPLOYMENTS: { rollup: A(4) } } }),
    chain: f.chain,
    execute: async (steps) => (executed.push(steps), { windowUrl: "w", txs: steps.map((s, i) => ({ hash: `0x${i}`, url: `u${i}`, call: s.call })) }),
    ...over,
  };
  const app = walletRoutes(() => deps);
  const get = (p: string) => app.request(p);
  const post = (p: string, body: unknown) => app.request(p, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  return { app, get, post, calls: f.calls, executed };
}

describe("wallet API: reads", () => {
  it("parses both address spellings and refuses anything else", () => {
    assert.deepEqual(parseAccount(USER.cosmos), USER);
    assert.deepEqual(parseAccount(USER.evm.toLowerCase()), USER);
    assert.equal(parseAccount("qor1nope"), undefined);
    assert.equal(parseAccount("0x12"), undefined);
  });

  it("serves the chain parameters, contracts and who signs what", async () => {
    const { get } = setup();
    const c = (await (await get("/wallet/config")).json()) as Record<string, any>;
    assert.equal(c.addEthereumChain.chainId, "0x2648");
    assert.deepEqual(c.addEthereumChain.rpcUrls, ["https://evm-testnet.qore.host"]);
    assert.equal(c.contracts.rollup, A(4));
    assert.equal(c.demoWallet.label, "Demo wallet (server-signed)");
    assert.equal(c.l2.available, false);
    assert.ok(c.signing.some((s: { action: string; user: string }) => /Withdraw from the L2/.test(s.action) && /your wallet \(QoreX/.test(s.user)));
    assert.ok(c.signing.some((s: { action: string; user: string }) => /Claim a final L2/.test(s.action) && s.user === "your wallet"));
  });

  it("reads balances for a qor1 or 0x address, flags low agent gas and caches briefly", async () => {
    const l2: L2Reader = { balance: async () => ({ pending: 3n * QOR, finalized: 2n * QOR }), receipts: async () => [] };
    const { get, calls } = setup({ l2 });
    const b = (await (await get(`/wallet/balances?address=${USER.cosmos}`)).json()) as Record<string, any>;
    assert.equal(b.l1.qorWei, (7n * QOR).toString());
    assert.deepEqual(b.l2, { pendingWei: (3n * QOR).toString(), finalizedWei: (2n * QOR).toString() });
    assert.equal(b.tokens.qUSD, (1000n * QOR).toString());
    assert.equal(b.vaults.length, 1);
    assert.equal(b.agent.low, true);
    const before = calls.length;
    const again = (await (await get(`/wallet/balances?address=${USER.evm}`)).json()) as Record<string, any>;
    assert.equal(again.cached, true);
    assert.equal(calls.length, before);
    assert.equal((await get("/wallet/balances?address=nope")).status, 400);
  });

  it("says plainly when there is no L2 client", async () => {
    const { get } = setup();
    const b = (await (await get(`/wallet/balances?address=${USER.evm}`)).json()) as Record<string, any>;
    assert.deepEqual(b.l2, { unavailable: true });
  });

  it("builds the ledger from escrow charges, fees, x402 payments, vault trades and L2 receipts", async () => {
    const b64 = (h: string) => Buffer.from(h.slice(2), "hex").toString("base64");
    const restTxs: Record<string, RestTx[]> = {
      [USER.cosmos]: [
        { txhash: "W1", height: "10", timestamp: "2026-12-01T10:00:00Z", tx: { body: { messages: [{ "@type": "/qorechain.pqc.v1.MsgOpenEVMWindow", sender: USER.cosmos }] }, auth_info: { fee: { amount: [{ denom: "uqor", amount: "120000" }] } } } },
      ],
    };
    const f = fakeChain({ restTxs });
    // The agent's qor1 is derived from its 0x address, so key the agent's txs by whatever the backend asks for.
    const chain: WalletChain = {
      ...f.chain,
      restTxs: async (qor) =>
        qor === USER.cosmos
          ? restTxs[USER.cosmos]!
          : [
              {
                txhash: "X1",
                height: "11",
                timestamp: "2026-12-01T10:30:00Z",
                events: [
                  { type: "tx", attributes: [{ key: "fee", value: "2000000000000000uqor" }] },
                  { type: "ethereum_tx", attributes: [{ key: "amount", value: (QOR / 2n).toString() }, { key: "ethereumTxHash", value: "0xx1" }, { key: "recipient", value: PROVIDER }] },
                ],
                tx: { body: { messages: [{ "@type": "/cosmos.evm.vm.v1.MsgEthereumTx", from: b64(AGENT.evm) }] } },
              },
            ],
    };
    const l2: L2Reader = {
      balance: async () => ({ pending: 0n, finalized: 0n }),
      receipts: async () => [{ txId: "l2-1", payer: AGENT.evm, payee: PROVIDER, amountWei: "1000000000000000", memo: "oracle.tick", sequencedAt: 1764600100, status: "sequenced" }],
    };
    const { get } = setup({ chain, l2 });
    const r = (await (await get(`/wallet/ledger?address=${USER.evm}`)).json()) as Record<string, any>;
    const kinds = r.entries.map((e: { kind: string }) => e.kind).sort();
    assert.deepEqual(kinds, ["escrow-charge", "gas-fee", "l2-payment", "vault-trade", "window-fee", "x402-payment"]);
    assert.equal(r.byKind["escrow-charge"].QOR.amountWei, (QOR / 2n).toString());
    assert.equal(r.byCapability["research.competitors"].QOR.count, 2);
    assert.equal(r.byAgent[AGENT.evm].qUSD.amountWei, QOR.toString());
    assert.equal(r.totals.qUSD, QOR.toString());
    assert.ok(r.timeline.length >= 1);
    assert.equal(r.cache.hit, false);
    const again = (await (await get(`/wallet/ledger?address=${USER.cosmos}`)).json()) as Record<string, any>;
    assert.equal(again.cache.hit, true);
  });
});

describe("wallet API: prepared transactions and server-signed fallbacks", () => {
  it("prepares an L2 deposit for the user's wallet and refuses a transfer to a stranger posing as the agent", async () => {
    const { post } = setup();
    const r = (await (await post("/wallet/prepare", { action: "l2Deposit", account: USER.evm, amountWei: QOR.toString(), from: USER.cosmos })).json()) as { ok: boolean; steps: PreparedTx[] };
    assert.ok(r.ok);
    assert.equal(r.steps[0]!.to, A(4));
    assert.equal(r.steps[0]!.from, USER.evm);
    const bad = await post("/wallet/prepare", { action: "fundAgentGas", agent: A(0xdead), amountWei: "1" });
    assert.equal(bad.status, 400);
    const ok = (await (await post("/wallet/prepare", { action: "fundAgentGas", agent: AGENT.evm, amountWei: "1" })).json()) as { steps: PreparedTx[] };
    assert.equal(ok.steps[0]!.to, AGENT.evm);
    assert.equal((await post("/wallet/prepare", { action: "vaultDeposit", vault: "nope", token: "qUSD", amount: "1" })).status, 400);
  });

  it("runs demo actions with the dev wallet, but never funds the agent from the server", async () => {
    const { post, executed } = setup();
    const r = (await (await post("/wallet/demo/execute", { action: "faucet", token: "qETH" })).json()) as { ok: boolean; signedBy: string };
    assert.equal(r.signedBy, "server (dev wallet)");
    assert.equal(executed[0]![0]!.call, "qETH.faucet");
    assert.equal((await post("/wallet/demo/execute", { action: "fundAgentGas", agent: AGENT.evm, amountWei: "1" })).status, 400);
    const none = setup({ execute: undefined });
    assert.equal((await none.post("/wallet/demo/execute", { action: "faucet", token: "qETH" })).status, 501);
    assert.equal((await none.post("/wallet/l2/withdraw", { amountWei: "1" })).status, 501);
  });

  it("verifies a message the user's wallet signed (QoreSign) against the key on chain", async () => {
    const mnemonic = "test test test test test test test test test test test junk";
    const classicalKey = deriveClassicalKey({ mnemonic, type: "eth_secp256k1" });
    const signer = addressFromPublicKey(classicalKey.publicKey, "eth_secp256k1").bech32;
    const pqKey = deriveCanonicalPqKey({ mnemonic, address: signer });
    const text = "Qorax mandate v1\npool 0x...\nmax per trade 100 qUSD";
    const signature = signMessage({ chainId: net.chainId, signer, data: text, classicalKey, pqKey });
    const { post } = setup({ publicKeyOf: async (a) => (a === signer ? pqKey.publicKey : undefined) });
    assert.equal((await post("/wallet/verify-signed", { signer, text, signature })).status, 200);
    assert.equal((await post("/wallet/verify-signed", { signer, text: `${text}!`, signature })).status, 400);
  });
});
