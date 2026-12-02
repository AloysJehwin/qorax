import { useEffect, useRef, useState } from "react";
import { formatUnits18, shortAddr } from "./address.ts";
import { useWallet } from "./WalletProvider.tsx";
import "./wallet.css";

const QOREX_DOCS = "https://docs.qorechain.io/qorex/browser-extension";

function Copy({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="qw-copy"
      aria-label={`Copy ${label}`}
      onClick={() =>
        void navigator.clipboard
          ?.writeText(text)
          .then(() => (setDone(true), setTimeout(() => setDone(false), 1200)))
          .catch(() => undefined)
      }
    >
      {done ? "copied" : "copy"}
    </button>
  );
}

/** The top-bar wallet pill: connect, the account in both spellings, the network, live QOR. */
export function WalletPill() {
  const w = useWallet();
  const [open, setOpen] = useState(false);
  const [alignLeft, setAlignLeft] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toggle = () => {
    // Open the menu towards the side with room: the pill sits right in a top bar, left when the header wraps.
    const r = root.current?.getBoundingClientRect();
    if (r) setAlignLeft(r.right < Math.min(380, window.innerWidth - 16));
    setOpen((o) => !o);
  };

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  useEffect(() => {
    if (w.status === "connected") setOpen(false);
  }, [w.status]);

  const net = w.config?.network;
  const qorex = w.wallets.find((x) => x.kind === "qorex");
  const others = w.wallets.filter((x) => x.kind === "eip1193");

  return (
    <div className="qw-pill-wrap" ref={root} data-wallet-pill>
      {w.address && w.adapter ? (
        <button type="button" className={`qw-pill${w.wrongNetwork ? " qw-bad" : ""}`} onClick={toggle} aria-expanded={open} aria-haspopup="dialog">
          <span className={`qw-dot${w.wrongNetwork ? " qw-dot-bad" : ""}`} aria-hidden />
          <span className="qw-net">{w.wrongNetwork ? "Wrong network" : net?.name === "testnet" ? "Diana" : (net?.name ?? "QoreChain")}</span>
          <span className="qw-addr qw-mono">{shortAddr(w.address.evm)}</span>
          {w.balances?.l1.qorWei != null && <span className="qw-bal qw-mono">{formatUnits18(w.balances.l1.qorWei, 2)} QOR</span>}
          <span className={`qw-tag${w.adapter.serverSigned ? " qw-tag-server" : ""}`}>{w.adapter.serverSigned ? "server-signed" : w.adapter.name}</span>
        </button>
      ) : (
        <button type="button" className="qw-pill qw-connect" onClick={toggle} aria-expanded={open} aria-haspopup="dialog" disabled={w.status === "connecting"}>
          {w.status === "connecting" ? "Connecting…" : "Connect wallet"}
        </button>
      )}

      {open && (
        <div className={`qw-menu${alignLeft ? " qw-menu-left" : ""}`} role="dialog" aria-label="Wallet">
          {w.address && w.adapter ? (
            <>
              <p className="qw-menu-title">{w.adapter.serverSigned ? "Demo wallet (server-signed)" : `Connected with ${w.adapter.name}`}</p>
              <dl className="qw-kv">
                <dt>EVM</dt>
                <dd className="qw-mono" title={w.address.evm}>
                  {shortAddr(w.address.evm, 8)} <Copy text={w.address.evm} label="0x address" />
                </dd>
                <dt>QoreChain</dt>
                <dd className="qw-mono" title={w.address.qor}>
                  {shortAddr(w.address.qor, 8)} <Copy text={w.address.qor} label="qor1 address" />
                </dd>
                <dt>Network</dt>
                <dd>
                  {net ? `${net.chainId} · EVM ${net.evmChainId}` : "unknown"}
                  {w.chainId !== null && !w.adapter.serverSigned && <span className="qw-dim"> (wallet on {w.chainId})</span>}
                </dd>
              </dl>
              {w.wrongNetwork && (
                <div className="qw-note qw-note-bad">
                  {w.adapter.kind === "qorex" ? (
                    <>QoreX is on another network. In QoreX, turn on Developer mode and choose “Switch to testnet (diana)”. A site cannot switch it for you.</>
                  ) : (
                    <>
                      Your wallet is on chain {w.chainId}.{" "}
                      <button type="button" className="qw-btn qw-btn-small" onClick={() => void w.switchNetwork()}>
                        Switch to QoreChain Diana
                      </button>
                    </>
                  )}
                </div>
              )}
              <p className="qw-dim qw-small">
                {w.adapter.serverSigned
                  ? "The Qorax backend signs for this account with its own dev-wallet key. Nothing is signed in your browser."
                  : w.adapter.kind === "qorex"
                    ? "Transactions are signed in QoreX, which opens a per-transaction EVM window with your post-quantum key. Approvals can be signed with ML-DSA-87."
                    : "Transactions are signed in your wallet. On QoreChain this works only for an account QoreX has registered, inside an open EVM window."}
              </p>
              <div className="qw-row">
                {net && (
                  <a className="qw-link" href={`${net.explorer}/address/${w.address.evm}`} target="_blank" rel="noreferrer">
                    Explorer ↗
                  </a>
                )}
                <button type="button" className="qw-btn qw-btn-ghost" onClick={w.disconnect}>
                  Disconnect
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="qw-menu-title">Connect a wallet</p>
              <ul className="qw-choices">
                <li>
                  {qorex ? (
                    <button type="button" className="qw-choice" onClick={() => void w.connect(qorex.id)}>
                      {qorex.icon ? <img src={qorex.icon} alt="" width={20} height={20} /> : <span className="qw-glyph" aria-hidden>Q</span>}
                      <span>
                        <strong>QoreX</strong>
                        <span className="qw-dim">Signs in your browser; ML-DSA-87 approvals</span>
                      </span>
                    </button>
                  ) : (
                    <a className="qw-choice qw-choice-off" href={QOREX_DOCS} target="_blank" rel="noreferrer">
                      <span className="qw-glyph" aria-hidden>Q</span>
                      <span>
                        <strong>QoreX not found</strong>
                        <span className="qw-dim">Install or enable it for this site ↗</span>
                      </span>
                    </a>
                  )}
                </li>
                {others.map((x) => (
                  <li key={x.id}>
                    <button type="button" className="qw-choice" onClick={() => void w.connect(x.id)}>
                      {x.icon ? <img src={x.icon} alt="" width={20} height={20} /> : <span className="qw-glyph" aria-hidden>{x.name.slice(0, 1)}</span>}
                      <span>
                        <strong>{x.name}</strong>
                        <span className="qw-dim">EVM only; needs a QoreX-registered account</span>
                      </span>
                    </button>
                  </li>
                ))}
                <li>
                  <button type="button" className="qw-choice" onClick={() => void w.connect("demo")} disabled={!w.config}>
                    <span className="qw-glyph qw-glyph-server" aria-hidden>S</span>
                    <span>
                      <strong>Demo wallet (server-signed)</strong>
                      <span className="qw-dim">The backend's dev wallet signs; no extension needed</span>
                    </span>
                  </button>
                </li>
              </ul>
              {w.configError && <p className="qw-note qw-note-bad">The wallet API is unreachable: {w.configError}</p>}
            </>
          )}
          {w.error && (
            <p className="qw-note qw-note-bad" role="alert">
              {w.error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
