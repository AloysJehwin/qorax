import { useEffect, useState, type ReactNode } from "react";
import { ChainBadge } from "./ChainKit.tsx";
import { DIANA, type ChainConfig } from "./chain.ts";
import { Icon, type IconName } from "./icons.tsx";
import { Button } from "./primitives.tsx";
import { QoraxMark } from "./Seal.tsx";
import { ToastProvider } from "./toast.tsx";

export interface NavItem<R extends string> {
  id: R;
  label: string;
  icon: IconName;
  /** e.g. a live dot when an agent is running. */
  badge?: ReactNode;
}
export interface NavGroup<R extends string> {
  label: string;
  items: NavItem<R>[];
}

/** Hash routing: "#/live" → "live". Keeps deep links and the browser's back button working. */
export function useHashRoute<R extends string>(routes: readonly R[], fallback: R): [R, (r: R) => void] {
  const read = () => {
    const m = /^#\/([a-z0-9-]+)/.exec(window.location.hash);
    return m && (routes as readonly string[]).includes(m[1]!) ? (m[1] as R) : fallback;
  };
  const [route, setRoute] = useState<R>(read);
  useEffect(() => {
    const on = () => setRoute(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
    // routes and fallback are static per mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [route]);
  const go = (r: R) => {
    if (window.location.hash !== `#/${r}`) window.location.hash = `/${r}`;
    else setRoute(r);
  };
  return [route, go];
}

/** The placeholder for the wallet pill until the wallet module (apps/web/src/wallet) mounts its own. */
export function ConnectWalletButton({ onConnect }: { onConnect?: () => void }) {
  return (
    <Button variant="primary" size="sm" icon="wallet" onClick={onConnect} disabled={!onConnect} title={onConnect ? undefined : "Wallet connection arrives with the wallet module"}>
      Connect wallet
    </Button>
  );
}

/**
 * The console frame: top bar (mark, ChainBadge, wallet slot), the navigation rail (a
 * scrolling strip under 900 px), the drifting wine glow and lattice behind everything.
 */
export function Shell<R extends string>({
  groups,
  active,
  wallet,
  onConnect,
  chain = DIANA,
  footer,
  children,
}: {
  groups?: NavGroup<R>[];
  active?: R;
  /** Agent C's wallet pill. Without it, a "Connect wallet" button calls `onConnect`. */
  wallet?: ReactNode;
  onConnect?: () => void;
  chain?: ChainConfig;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const rail = Boolean(groups?.length);
  return (
    <ToastProvider>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <div className={`app${rail ? "" : " no-rail"}`}>
        <header className="topbar">
          <a className="brand" href={rail ? "#/guardian" : "./"} aria-label="Qorax, Liquidity Guardian: home">
            <QoraxMark />
            <span className="brand-word">Qorax</span>
            <span className="brand-sub">Liquidity Guardian</span>
          </a>
          <span className="topbar-spacer" />
          <ChainBadge chain={chain} />
          <div className="topbar-slot" data-slot="wallet-pill">
            {wallet ?? <ConnectWalletButton onConnect={onConnect} />}
          </div>
        </header>
        {rail && (
          <nav className="rail" aria-label="Console">
            {groups!.map((g) => (
              <div className="nav-group" key={g.label} role="group" aria-label={g.label}>
                <span className="nav-label" aria-hidden="true">
                  {g.label}
                </span>
                {g.items.map((it) => (
                  <a key={it.id} className="nav-item" href={`#/${it.id}`} aria-current={it.id === active ? "page" : undefined}>
                    <Icon name={it.icon} />
                    <span>{it.label}</span>
                    {it.badge && <span className="nav-badge">{it.badge}</span>}
                  </a>
                ))}
              </div>
            ))}
            {footer && <div className="rail-foot">{footer}</div>}
          </nav>
        )}
        <main className="content" id="main" tabIndex={-1}>
          {children}
        </main>
      </div>
    </ToastProvider>
  );
}
