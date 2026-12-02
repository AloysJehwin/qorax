import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { bothSpellings } from "./address.ts";
import { demoAdapter, discoverWallets, WalletError, type WalletAdapter } from "./adapters.ts";
import { walletApi, type Balances, type WalletAction, type WalletConfig } from "./walletApi.ts";

/** One thing the wallet did in this session, and who signed it. */
export interface WalletActivity {
  id: number;
  at: string;
  label: string;
  signedBy: "your wallet" | "server (dev wallet)";
  status: "waiting for your wallet" | "sent" | "confirmed" | "reverted" | "failed";
  hash?: string;
  url?: string;
  error?: string;
}

export interface WalletState {
  config: WalletConfig | null;
  configError?: string;
  wallets: WalletAdapter[];
  adapter: WalletAdapter | null;
  address: { evm: string; qor: string } | null;
  chainId: number | null;
  wrongNetwork: boolean;
  status: "disconnected" | "connecting" | "connected";
  error?: string;
  balances: Balances | null;
  balancesError?: string;
  activity: WalletActivity[];
  connect(id: string): Promise<void>;
  disconnect(): void;
  switchNetwork(): Promise<void>;
  refresh(): Promise<void>;
  /** Run an owner action: prepared by the backend, signed in the user's wallet (or by the server for the Demo wallet). */
  run(action: WalletAction, label: string): Promise<{ hashes: string[]; signedBy: WalletActivity["signedBy"] }>;
  /** Sign text with ML-DSA-87 + ADR-36 in QoreX (QoreSign). */
  signPq(text: string): Promise<{ signer: string; signature: unknown }>;
  /** Sign raw bytes in QoreX (QoreSign form) as the connected account: the L2 withdraw message. */
  signPqBytes?: (chainId: string, signer: string, data: Uint8Array) => Promise<unknown>;
  /** Record an action signed outside `run` (an L2 withdrawal signed with signArbitrary) in "This session". */
  note(a: Omit<WalletActivity, "id" | "at">): (patch: Partial<WalletActivity>) => void;
  clearError(): void;
}

const Ctx = createContext<WalletState | null>(null);
const SAVED = "qorax.wallet";
const POLL_MS = 6000;

const store = {
  get(): string | null {
    try {
      return localStorage.getItem(SAVED);
    } catch {
      return null;
    }
  },
  set(v: string | null) {
    try {
      if (v) localStorage.setItem(SAVED, v);
      else localStorage.removeItem(SAVED);
    } catch {
      // storage unavailable: no auto-reconnect
    }
  },
};

export function WalletProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<WalletConfig | null>(null);
  const [configError, setConfigError] = useState<string>();
  const [wallets, setWallets] = useState<WalletAdapter[]>([]);
  const [adapter, setAdapter] = useState<WalletAdapter | null>(null);
  const [address, setAddress] = useState<{ evm: string; qor: string } | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [status, setStatus] = useState<WalletState["status"]>("disconnected");
  const [error, setError] = useState<string>();
  const [balances, setBalances] = useState<Balances | null>(null);
  const [balancesError, setBalancesError] = useState<string>();
  const [activity, setActivity] = useState<WalletActivity[]>([]);
  const seq = useRef(0);

  useEffect(() => discoverWallets(setWallets), []);

  // The backend's wallet config; retried every 5 s until the API answers.
  useEffect(() => {
    if (config) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      walletApi.config().then(
        (c) => {
          if (stop) return;
          setConfig(c);
          setConfigError(undefined);
        },
        (e: unknown) => {
          if (stop) return;
          setConfigError(e instanceof Error ? e.message : String(e));
          timer = setTimeout(load, 5000);
        },
      );
    void load();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [config]);

  const attach = useCallback((a: WalletAdapter, evm: string, chain: number | null) => {
    const both = bothSpellings(evm);
    if (!both) throw new WalletError(`the wallet returned an address this console cannot read: ${evm}`);
    setAdapter(a);
    setAddress(both);
    setChainId(chain);
    setStatus("connected");
    store.set(a.id);
  }, []);

  const connect = useCallback(
    async (id: string) => {
      setError(undefined);
      setStatus("connecting");
      try {
        if (id === "demo") {
          if (!config) throw new WalletError("The Qorax backend is not reachable, so the demo wallet is unavailable.");
          const a = demoAdapter(config.demoWallet.evm);
          attach(a, config.demoWallet.evm, config.network.evmChainId);
          return;
        }
        const a = wallets.find((w) => w.id === id);
        if (!a) throw new WalletError("That wallet is not available in this browser.");
        const evm = await a.connect();
        attach(a, evm, await a.chainId().catch(() => null));
      } catch (e) {
        setStatus("disconnected");
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [attach, config, wallets],
  );

  // Reconnect silently to the wallet used last time (eth_accounts never opens a prompt).
  useEffect(() => {
    if (status !== "disconnected" || adapter) return;
    const saved = store.get();
    if (!saved) return;
    if (saved === "demo") {
      if (config) attach(demoAdapter(config.demoWallet.evm), config.demoWallet.evm, config.network.evmChainId);
      return;
    }
    const a = wallets.find((w) => w.id === saved);
    if (!a) return;
    void a.accounts().then(async (accts) => {
      if (accts[0]) attach(a, accts[0], await a.chainId().catch(() => null));
    });
  }, [adapter, attach, config, status, wallets]);

  // Follow the wallet's account and network.
  useEffect(() => {
    if (!adapter?.subscribe) return;
    return adapter.subscribe({
      accounts: (accts) => {
        const both = accts[0] ? bothSpellings(accts[0]) : undefined;
        if (both) setAddress(both);
        else {
          setAdapter(null);
          setAddress(null);
          setStatus("disconnected");
          store.set(null);
        }
      },
      chain: (id) => setChainId(id),
    });
  }, [adapter]);

  const disconnect = useCallback(() => {
    setAdapter(null);
    setAddress(null);
    setChainId(null);
    setBalances(null);
    setStatus("disconnected");
    store.set(null);
  }, []);

  const wrongNetwork = Boolean(config && adapter && !adapter.serverSigned && chainId !== null && chainId !== config.network.evmChainId);

  const refresh = useCallback(async () => {
    if (!address) return;
    try {
      setBalances(await walletApi.balances(address.evm));
      setBalancesError(undefined);
    } catch (e) {
      setBalancesError(e instanceof Error ? e.message : String(e));
    }
  }, [address]);

  // Live balances: poll while connected and the tab is visible (about one QoreChain block or two).
  useEffect(() => {
    if (!address) return;
    void refresh();
    const t = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void refresh();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [address, refresh]);

  const switchNetwork = useCallback(async () => {
    if (!adapter?.switchChain || !config) return;
    setError(undefined);
    try {
      await adapter.switchChain(config.addEthereumChain);
      setChainId(await adapter.chainId());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [adapter, config]);

  const log = useCallback((a: Omit<WalletActivity, "id" | "at">) => {
    const id = ++seq.current;
    setActivity((xs) => [{ ...a, id, at: new Date().toISOString() }, ...xs].slice(0, 30));
    return (patch: Partial<WalletActivity>) => setActivity((xs) => xs.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  }, []);

  const run = useCallback<WalletState["run"]>(
    async (action, label) => {
      if (!adapter || !address) throw new WalletError("Connect a wallet first.");
      if (adapter.serverSigned) {
        const update = log({ label, signedBy: "server (dev wallet)", status: "sent" });
        try {
          const r = await walletApi.demoExecute(action);
          const last = r.txs[r.txs.length - 1];
          update({ status: "confirmed", ...(last ? { hash: last.hash, url: last.url } : {}) });
          void refresh();
          return { hashes: r.txs.map((t) => t.hash), signedBy: "server (dev wallet)" };
        } catch (e) {
          update({ status: "failed", error: e instanceof Error ? e.message : String(e) });
          throw e;
        }
      }
      if (wrongNetwork) throw new WalletError("Your wallet is on another network. Switch to QoreChain Diana (chain 9800) first.");
      if (!adapter.sendTransaction) throw new WalletError("This wallet cannot send transactions.");
      const { steps } = await walletApi.prepare(action, address.evm);
      const hashes: string[] = [];
      for (const step of steps) {
        const update = log({ label: step.description, signedBy: "your wallet", status: "waiting for your wallet" });
        try {
          const hash = await adapter.sendTransaction(step, address.evm);
          const url = config ? `${config.network.explorer}/tx/${hash}` : undefined;
          update({ status: "sent", hash, ...(url ? { url } : {}) });
          hashes.push(hash);
          const r = await adapter.waitForReceipt?.(hash);
          update({ status: r?.status === "reverted" ? "reverted" : "confirmed" });
          if (r?.status === "reverted") throw new WalletError(`${step.call} reverted on chain`);
        } catch (e) {
          update({ status: "failed", error: e instanceof Error ? e.message : String(e) });
          throw e;
        }
      }
      void refresh();
      return { hashes, signedBy: "your wallet" };
    },
    [adapter, address, config, log, refresh, wrongNetwork],
  );

  const signPq = useCallback<WalletState["signPq"]>(
    async (text) => {
      if (!adapter?.signPq || !config) throw new WalletError("Only QoreX can sign with ML-DSA-87 in the browser.");
      return adapter.signPq(config.network.chainId, text);
    },
    [adapter, config],
  );

  const value = useMemo<WalletState>(
    () => ({
      config,
      ...(configError ? { configError } : {}),
      wallets,
      adapter,
      address,
      chainId,
      wrongNetwork,
      status,
      ...(error ? { error } : {}),
      balances,
      ...(balancesError ? { balancesError } : {}),
      activity,
      connect,
      disconnect,
      switchNetwork,
      refresh,
      run,
      signPq,
      ...(adapter?.signPqBytes ? { signPqBytes: adapter.signPqBytes } : {}),
      note: log,
      clearError: () => setError(undefined),
    }),
    [activity, adapter, address, balances, balancesError, chainId, config, configError, connect, disconnect, error, log, refresh, run, signPq, status, switchNetwork, wallets, wrongNetwork],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** The connected wallet. Outside a WalletProvider it throws, so a missing provider is caught early. */
export function useWallet(): WalletState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useWallet must be used inside <WalletProvider>");
  return v;
}

/** useWallet, or null outside a provider (for screens that also render without one). */
export const useOptionalWallet = (): WalletState | null => useContext(Ctx);
