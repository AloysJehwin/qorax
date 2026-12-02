/**
 * Wallet adapters. Three kinds, each saying plainly who signs:
 *
 *  - QoreX (QoreChain's wallet). Found by its EIP-6963 announcement (rdns network.qore.qorex)
 *    or window.qorex. Its EVM provider signs eth_sendTransaction on chain 9800 from a coin-60
 *    account and opens the per-transaction EVM window itself; its native provider signs
 *    messages with ML-DSA-87 + ADR-36 (signArbitrary). It never sets window.ethereum.
 *  - Any other EIP-1193 wallet (EIP-6963 or window.ethereum), e.g. MetaMask, on chain 9800.
 *    On QoreChain an EVM transaction is admitted only from an account with a registered
 *    ML-DSA-87 key and an open window, which such a wallet cannot create: it works only for an
 *    account QoreX has already set up (same phrase, coin 60) with a window that covers the call.
 *  - Demo wallet (server-signed): the backend's dev wallet. Nothing is signed in the browser.
 *
 * Source: https://docs.qorechain.io/qorex/dapp-integration (checked 2026-12-01).
 */

export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] | Record<string, unknown> }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface Eip6963Info {
  uuid: string;
  name: string;
  icon: string;
  rdns: string;
}

export interface Eip6963Detail {
  info: Eip6963Info;
  provider: Eip1193Provider;
}

/** QoreX's native (QoreChain) provider: only what this console uses. */
export interface QorexNative {
  capabilities?: string[] | (() => Promise<string[]>);
  enable(chainId: string): Promise<void>;
  getKey(chainId: string): Promise<{ bech32Address: string; algo?: string; name?: string }>;
  /** QoreSign message-signing-v1: text, or raw bytes (the L2 withdraw message). */
  signArbitrary?(chainId: string, signer: string, data: string | Uint8Array): Promise<unknown>;
}

export const QOREX_RDNS = "network.qore.qorex";

/** A transaction prepared by the backend (POST /api/wallet/prepare). */
export interface PreparedTx {
  chainId: string;
  from?: string;
  to: string;
  data: string;
  value: string;
  description: string;
  call: string;
}

export type AdapterKind = "qorex" | "eip1193" | "demo";

export interface WalletAdapter {
  id: string;
  name: string;
  icon?: string;
  kind: AdapterKind;
  /** True only for the Demo wallet: the server signs, not the browser. */
  serverSigned: boolean;
  /** Asks the wallet for an account (may open its approval). Returns the 0x address. */
  connect(): Promise<string>;
  /** The account the site is already approved for, without a prompt. */
  accounts(): Promise<string[]>;
  chainId(): Promise<number>;
  /** Ask the wallet to switch to (or add) the chain. QoreX refuses: the user switches inside QoreX. */
  switchChain?(params: AddChainParams): Promise<void>;
  sendTransaction?(tx: PreparedTx, from: string): Promise<string>;
  /** Poll the wallet's node for a receipt. */
  waitForReceipt?(hash: string, timeoutMs?: number): Promise<{ status: "success" | "reverted"; blockNumber: number }>;
  /** ML-DSA-87 + ADR-36 message signature (QoreSign), QoreX only. */
  signPq?(chainId: string, text: string): Promise<{ signer: string; signature: unknown }>;
  /** The same over raw bytes (QoreX only), as `signer`: the rollup's withdraw message. */
  signPqBytes?(chainId: string, signer: string, data: Uint8Array): Promise<unknown>;
  /** Subscribe to account and chain changes; returns an unsubscribe function. */
  subscribe?(on: { accounts?: (a: string[]) => void; chain?: (id: number) => void }): () => void;
}

export interface AddChainParams {
  chainId: string;
  chainName: string;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  rpcUrls: string[];
  blockExplorerUrls: string[];
}

export class WalletError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** Plain words for the EIP-1193 errors QoreX and other wallets return. */
export function explainWalletError(e: unknown): WalletError {
  const err = e as { code?: number; message?: string; data?: { message?: string } };
  const msg = err?.message ?? String(e);
  switch (err?.code) {
    case 4001:
      return new WalletError("You declined in your wallet. Nothing was signed.", 4001);
    case 4100:
      if (/pqc-key-missing/i.test(msg)) return new WalletError("Your account has no post-quantum key on this network yet. Send one transaction from QoreX first; QoreX registers the key itself.", 4100);
      if (/coin 118|coin-118|EVM lane/i.test(msg)) return new WalletError("This QoreX account is a QoreChain (coin 118) account, which cannot send on the EVM lane. In QoreX, add an Ethereum account (coin 60) and select it.", 4100);
      return new WalletError(`Your wallet did not authorise this: ${msg}`, 4100);
    case 4200:
      return new WalletError(`Your wallet does not support this request: ${msg}`, 4200);
    case 4902:
      return new WalletError("Your wallet does not know this chain yet.", 4902);
    default:
      return new WalletError(msg.replace(/^QoreX: /, ""), err?.code);
  }
}

const toNumber = (v: unknown) => (typeof v === "string" ? Number.parseInt(v, v.startsWith("0x") ? 16 : 10) : Number(v));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An adapter over any EIP-1193 provider. With `native`, it is QoreX and can also sign ML-DSA-87 messages. */
export function eip1193Adapter(p: Eip1193Provider, o: { id: string; name: string; icon?: string; kind: "qorex" | "eip1193"; native?: QorexNative }): WalletAdapter {
  const a: WalletAdapter = {
    id: o.id,
    name: o.name,
    ...(o.icon ? { icon: o.icon } : {}),
    kind: o.kind,
    serverSigned: false,
    async connect() {
      try {
        const accts = (await p.request({ method: "eth_requestAccounts" })) as string[];
        if (!accts?.[0]) throw new WalletError("The wallet returned no account.");
        return accts[0];
      } catch (e) {
        throw explainWalletError(e);
      }
    },
    async accounts() {
      try {
        return ((await p.request({ method: "eth_accounts" })) as string[]) ?? [];
      } catch {
        return [];
      }
    },
    async chainId() {
      return toNumber(await p.request({ method: "eth_chainId" }));
    },
    async switchChain(params) {
      try {
        await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: params.chainId }] });
      } catch (e) {
        if ((e as { code?: number }).code === 4902 && o.kind !== "qorex") {
          try {
            await p.request({ method: "wallet_addEthereumChain", params: [params] });
            return;
          } catch (e2) {
            throw explainWalletError(e2);
          }
        }
        if (o.kind === "qorex") throw new WalletError("QoreX does not let a site switch networks. Switch QoreX to testnet (diana) in its Developer mode, then reload.");
        throw explainWalletError(e);
      }
    },
    async sendTransaction(tx, from) {
      try {
        return (await p.request({
          method: "eth_sendTransaction",
          params: [{ from, to: tx.to, data: tx.data, value: tx.value, chainId: tx.chainId }],
        })) as string;
      } catch (e) {
        throw explainWalletError(e);
      }
    },
    async waitForReceipt(hash, timeoutMs = 120_000) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const r = (await p.request({ method: "eth_getTransactionReceipt", params: [hash] }).catch(() => null)) as { status?: string; blockNumber?: string } | null;
        if (r?.blockNumber) return { status: r.status === "0x1" ? "success" : "reverted", blockNumber: toNumber(r.blockNumber) };
        await sleep(2000);
      }
      throw new WalletError(`no receipt for ${hash} after ${Math.round(timeoutMs / 1000)} s; check the explorer`);
    },
    subscribe(on) {
      const acc = (x: unknown) => on.accounts?.((x as string[]) ?? []);
      const ch = (x: unknown) => on.chain?.(toNumber(x));
      p.on?.("accountsChanged", acc);
      p.on?.("chainChanged", ch);
      return () => {
        p.removeListener?.("accountsChanged", acc);
        p.removeListener?.("chainChanged", ch);
      };
    },
  };
  if (o.native) {
    const native = o.native;
    const sign = async (chainId: string, data: string | Uint8Array, signer?: string) => {
      const caps = typeof native.capabilities === "function" ? await native.capabilities() : native.capabilities;
      const can = Array.isArray(caps) ? caps.includes("signArbitrary") : typeof native.signArbitrary === "function";
      if (!can || typeof native.signArbitrary !== "function") throw new WalletError("This QoreX cannot sign messages yet (signArbitrary needs extension 0.4.0 or later).");
      try {
        await native.enable(chainId);
        const key = await native.getKey(chainId);
        if (signer && key.bech32Address !== signer) throw new WalletError(`QoreX's active account is ${key.bech32Address}, not ${signer}. Select the account you connected.`);
        const signature = await native.signArbitrary(chainId, key.bech32Address, data);
        return { signer: key.bech32Address, signature };
      } catch (e) {
        if (e instanceof WalletError) throw e;
        if (/does not match the active network|chain .* does not match/i.test(String((e as Error)?.message))) {
          throw new WalletError("QoreX is on another network. Switch it to testnet (diana) in its Developer mode.");
        }
        throw explainWalletError(e);
      }
    };
    a.signPq = (chainId, text) => sign(chainId, text);
    a.signPqBytes = async (chainId, signer, data) => (await sign(chainId, data, signer)).signature;
  }
  return a;
}

/** The Demo wallet: the backend's dev wallet, which signs on the server. */
export function demoAdapter(address: string): WalletAdapter {
  return {
    id: "demo",
    name: "Demo wallet (server-signed)",
    kind: "demo",
    serverSigned: true,
    connect: async () => address,
    accounts: async () => [address],
    chainId: async () => 9800,
  };
}

type QorexWindow = { qorex?: { evm?: Eip1193Provider; native?: QorexNative }; ethereum?: Eip1193Provider & { isMetaMask?: boolean; isQoreX?: boolean } };

/**
 * Collect wallets: EIP-6963 announcements (kept listening, so a wallet that announces late
 * still appears), window.qorex, and a bare window.ethereum. Calls `onChange` with the list.
 */
export function discoverWallets(onChange: (list: WalletAdapter[]) => void, w: Window & QorexWindow = window as Window & QorexWindow): () => void {
  const seen = new Map<string, Eip6963Detail>();
  const build = () => {
    const out: WalletAdapter[] = [];
    const qorexNative = w.qorex?.native;
    const qorex6963 = seen.get(QOREX_RDNS);
    if (qorex6963) out.push(eip1193Adapter(qorex6963.provider, { id: "qorex", name: "QoreX", icon: qorex6963.info.icon, kind: "qorex", ...(qorexNative ? { native: qorexNative } : {}) }));
    else if (w.qorex?.evm) out.push(eip1193Adapter(w.qorex.evm, { id: "qorex", name: "QoreX", kind: "qorex", ...(qorexNative ? { native: qorexNative } : {}) }));
    for (const [rdns, d] of seen) {
      if (rdns === QOREX_RDNS || rdns.startsWith(`${QOREX_RDNS}.`)) continue;
      out.push(eip1193Adapter(d.provider, { id: `eip6963:${rdns}`, name: d.info.name, icon: d.info.icon, kind: "eip1193" }));
    }
    // A bare window.ethereum only for wallets too old for EIP-6963. Once any wallet announces,
    // window.ethereum is one of them, often wrapped in a proxy (so not === its announced
    // provider), and listing it again would show the same wallet twice.
    const eth = w.ethereum;
    if (eth && !eth.isQoreX && seen.size === 0) out.push(eip1193Adapter(eth, { id: "injected", name: eth.isMetaMask ? "MetaMask" : "Browser wallet", kind: "eip1193" }));
    onChange(out);
  };
  const onAnnounce = (ev: Event) => {
    const d = (ev as CustomEvent<Eip6963Detail>).detail;
    if (!d?.info?.rdns || !d.provider) return;
    seen.set(d.info.rdns, d);
    build();
  };
  w.addEventListener("eip6963:announceProvider", onAnnounce);
  w.dispatchEvent(new Event("eip6963:requestProvider"));
  build();
  return () => w.removeEventListener("eip6963:announceProvider", onAnnounce);
}
