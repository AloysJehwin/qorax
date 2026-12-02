import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bothSpellings, formatUnits18, isQorAddress, parseUnits18, shortAddr, toEvm, toQor } from "./address.ts";
import { QOREX_RDNS, demoAdapter, discoverWallets, eip1193Adapter, explainWalletError, type Eip1193Provider, type WalletAdapter } from "./adapters.ts";

// The owner account of the testnet runs: the same 20 bytes in both spellings (seen on chain).
const EVM = "0xe60eaaa4240b2eb3a3a9325e813def12f3e632d4";
const QOR = "qor1uc824fpypvht8gafxf0gz000zte7vvk5puphaw";

/** A scripted EIP-1193 provider: answers by method, records every request, emits events. */
function mockProvider(answers: Record<string, unknown | ((params: unknown) => unknown)>) {
  const calls: { method: string; params?: unknown }[] = [];
  const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
  const provider: Eip1193Provider = {
    async request({ method, params }) {
      calls.push({ method, params });
      const a = answers[method];
      if (a === undefined) throw Object.assign(new Error(`unsupported ${method}`), { code: 4200 });
      const v = typeof a === "function" ? (a as (p: unknown) => unknown)(params) : a;
      if (v instanceof Error) throw v;
      return v;
    },
    on: (e, l) => void (listeners.get(e) ?? listeners.set(e, new Set()).get(e)!).add(l),
    removeListener: (e, l) => void listeners.get(e)?.delete(l),
  };
  const emit = (e: string, ...args: unknown[]) => listeners.get(e)?.forEach((l) => l(...args));
  return { provider, calls, emit, listeners };
}

describe("address spellings, converted locally", () => {
  it("converts 0x to qor1 and back", () => {
    assert.equal(toQor(EVM), QOR);
    assert.equal(toEvm(QOR), EVM);
    assert.deepEqual(bothSpellings(QOR), { evm: EVM, qor: QOR });
    assert.deepEqual(bothSpellings(EVM.toUpperCase().replace("0X", "0x")), { evm: EVM.toUpperCase().replace("0X", "0x"), qor: QOR });
  });

  it("refuses malformed addresses and bad checksums", () => {
    assert.equal(isQorAddress(QOR.slice(0, -1) + (QOR.endsWith("w") ? "q" : "w")), false);
    assert.equal(isQorAddress("cosmos1uc824fpypvht8gafxf0gz000zte7vvk5puphaw"), false);
    assert.equal(bothSpellings("0x1234"), undefined);
    assert.throws(() => toEvm("qor1nope"));
    assert.equal(shortAddr(QOR), "qor1uc82…phaw");
  });

  it("parses and formats 18-decimal amounts exactly", () => {
    assert.equal(parseUnits18("1.5"), 1_500_000_000_000_000_000n);
    assert.equal(parseUnits18("0.000000000000000001"), 1n);
    assert.equal(parseUnits18("3000", 8), 300_000_000_000n);
    assert.throws(() => parseUnits18("1e3"));
    assert.throws(() => parseUnits18("-1"));
    assert.equal(formatUnits18(1_234_567_800_000_000_000_000n), "1,234.5678");
    assert.equal(formatUnits18(null), "-");
    assert.equal(formatUnits18("500000000000000000"), "0.5");
  });
});

describe("EIP-1193 adapter (mocked provider)", () => {
  it("connects, reads the chain, sends a prepared transaction and waits for its receipt", async () => {
    const m = mockProvider({
      eth_requestAccounts: [EVM],
      eth_accounts: [EVM],
      eth_chainId: "0x2648",
      eth_sendTransaction: "0xhash",
      eth_getTransactionReceipt: { status: "0x1", blockNumber: "0x10" },
    });
    const a = eip1193Adapter(m.provider, { id: "x", name: "Mock", kind: "eip1193" });
    assert.equal(await a.connect(), EVM);
    assert.equal(await a.chainId(), 9800);
    const hash = await a.sendTransaction!({ chainId: "0x2648", to: "0xabc", data: "0x", value: "0x1", description: "d", call: "transfer" }, EVM);
    assert.equal(hash, "0xhash");
    const sent = m.calls.find((c) => c.method === "eth_sendTransaction")!.params as Record<string, string>[];
    assert.deepEqual(sent[0], { from: EVM, to: "0xabc", data: "0x", value: "0x1", chainId: "0x2648" });
    assert.deepEqual(await a.waitForReceipt!("0xhash"), { status: "success", blockNumber: 16 });
  });

  it("switches to Diana, adding the chain when the wallet does not know it", async () => {
    const params = { chainId: "0x2648", chainName: "QoreChain Diana (testnet)", nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 }, rpcUrls: ["https://evm-testnet.qore.host"], blockExplorerUrls: ["https://explore.qore.network"] };
    const m = mockProvider({
      wallet_switchEthereumChain: Object.assign(new Error("Unrecognized chain"), { code: 4902 }),
      wallet_addEthereumChain: null,
    });
    await eip1193Adapter(m.provider, { id: "x", name: "Mock", kind: "eip1193" }).switchChain!(params);
    assert.deepEqual(m.calls.map((c) => c.method), ["wallet_switchEthereumChain", "wallet_addEthereumChain"]);
    assert.deepEqual((m.calls[1]!.params as unknown[])[0], params);
  });

  it("tells the user to switch inside QoreX, which refuses site-driven network switches", async () => {
    const m = mockProvider({ wallet_switchEthereumChain: Object.assign(new Error("switch the network in QoreX itself"), { code: 4100 }) });
    const a = eip1193Adapter(m.provider, { id: "qorex", name: "QoreX", kind: "qorex" });
    await assert.rejects(a.switchChain!({ chainId: "0x2648" } as never), /Switch QoreX to testnet/);
  });

  it("explains QoreX's refusals in plain words", () => {
    assert.match(explainWalletError({ code: 4001, message: "QoreX: signature rejected" }).message, /declined/);
    assert.match(explainWalletError({ code: 4100, message: "pqc-key-missing" }).message, /post-quantum key/);
    assert.match(explainWalletError({ code: 4100, message: "this account uses the QoreChain (coin 118) key and cannot send on QoreChain's EVM lane" }).message, /coin 60/);
  });

  it("follows account and chain changes, and unsubscribes", () => {
    const m = mockProvider({});
    const a = eip1193Adapter(m.provider, { id: "x", name: "Mock", kind: "eip1193" });
    const seen: unknown[] = [];
    const off = a.subscribe!({ accounts: (x) => seen.push(x), chain: (id) => seen.push(id) });
    m.emit("accountsChanged", [EVM]);
    m.emit("chainChanged", "0x1");
    off();
    m.emit("chainChanged", "0x2648");
    assert.deepEqual(seen, [[EVM], 1]);
  });

  it("signs ML-DSA-87 messages through QoreX's native provider (signArbitrary)", async () => {
    const m = mockProvider({});
    const calls: unknown[] = [];
    const native = {
      capabilities: ["signAndBroadcast", "signArbitrary"],
      enable: async (c: string) => void calls.push(["enable", c]),
      getKey: async () => ({ bech32Address: QOR }),
      signArbitrary: async (c: string, s: string, d: string) => (calls.push(["sign", c, s, d]), { signatureType: "ml-dsa-87-hybrid", pq: { algorithmId: 1, signature: "AA==" } }),
    };
    const a = eip1193Adapter(m.provider, { id: "qorex", name: "QoreX", kind: "qorex", native });
    const r = await a.signPq!("qorechain-diana", "hello");
    assert.equal(r.signer, QOR);
    assert.deepEqual(calls, [["enable", "qorechain-diana"], ["sign", "qorechain-diana", QOR, "hello"]]);
    const old = eip1193Adapter(m.provider, { id: "qorex", name: "QoreX", kind: "qorex", native: { ...native, capabilities: ["signAndBroadcast"] } });
    await assert.rejects(old.signPq!("qorechain-diana", "hello"), /0\.4\.0/);
  });

  it("the Demo wallet is labelled server-signed and cannot sign in the browser", () => {
    const d = demoAdapter(EVM);
    assert.equal(d.serverSigned, true);
    assert.equal(d.name, "Demo wallet (server-signed)");
    assert.equal(d.sendTransaction, undefined);
    assert.equal(d.signPq, undefined);
  });
});

describe("wallet discovery (EIP-6963 and window.qorex)", () => {
  function fakeWindow(extra: Record<string, unknown> = {}) {
    return Object.assign(new EventTarget(), extra) as unknown as Window;
  }

  it("finds QoreX by its EIP-6963 rdns, other wallets, and late announcements", () => {
    const w = fakeWindow({ qorex: { native: { enable: async () => {}, getKey: async () => ({ bech32Address: QOR }), signArbitrary: async () => ({}) } } });
    const qorex = mockProvider({}).provider;
    const meta = mockProvider({}).provider;
    w.addEventListener("eip6963:requestProvider", () => {
      w.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "1", name: "QoreX", icon: "data:,", rdns: QOREX_RDNS }, provider: qorex } }));
    });
    let list: WalletAdapter[] = [];
    const stop = discoverWallets((l) => (list = l), w as never);
    assert.deepEqual(list.map((a) => [a.id, a.kind, Boolean(a.signPq)]), [["qorex", "qorex", true]]);
    w.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "2", name: "MetaMask", icon: "data:,", rdns: "io.metamask" }, provider: meta } }));
    assert.deepEqual(list.map((a) => a.id), ["qorex", "eip6963:io.metamask"]);
    stop();
    w.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "3", name: "Late", icon: "", rdns: "late.wallet" }, provider: meta } }));
    assert.equal(list.length, 2);
  });

  it("falls back to window.qorex.evm and a bare window.ethereum", () => {
    const evm = mockProvider({}).provider;
    const eth = Object.assign(mockProvider({}).provider, { isMetaMask: true });
    let list: WalletAdapter[] = [];
    discoverWallets((l) => (list = l), fakeWindow({ qorex: { evm }, ethereum: eth }) as never);
    assert.deepEqual(list.map((a) => [a.id, a.name]), [["qorex", "QoreX"], ["injected", "MetaMask"]]);
  });

  it("lists a wallet once when window.ethereum is a proxy of one that announced itself", () => {
    const meta = mockProvider({}).provider;
    const proxied = new Proxy(Object.assign(meta, { isMetaMask: true }), {});
    const w = fakeWindow({ ethereum: proxied });
    w.addEventListener("eip6963:requestProvider", () => {
      w.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "2", name: "MetaMask", icon: "data:,", rdns: "io.metamask" }, provider: meta } }));
    });
    let list: WalletAdapter[] = [];
    discoverWallets((l) => (list = l), w as never);
    assert.deepEqual(list.map((a) => a.name), ["MetaMask"]);
  });
});
