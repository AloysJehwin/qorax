import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DIANA, duration, explorerUrl, formatInt, shortHash, useChainHead, type ChainConfig } from "./chain.ts";
import { Icon } from "./icons.tsx";
import { Seal } from "./Seal.tsx";

/* ------------------------------------------------------------------ Blockie */

/**
 * A blockie (the 8x8 mirrored identicon wallets use), seeded the classic way from the
 * lower-cased address, with its colours held to the cellar's warm range so it sits in the theme.
 */
export function Blockie({ seed, size = 16 }: { seed: string; size?: number }) {
  const { cells, color, bg, spot } = useMemo(() => blockie(seed.toLowerCase()), [seed]);
  return (
    <svg className="blockie" viewBox="0 0 8 8" width={size} height={size} shapeRendering="crispEdges" aria-hidden="true">
      <rect width="8" height="8" fill={bg} />
      {cells.map((v, i) =>
        v === 0 ? null : <rect key={i} x={i % 8} y={Math.floor(i / 8)} width="1" height="1" fill={v === 1 ? color : spot} />,
      )}
    </svg>
  );
}

function blockie(seed: string) {
  const s = [0, 0, 0, 0];
  for (let i = 0; i < seed.length; i++) s[i % 4] = ((s[i % 4]! << 5) - s[i % 4]! + seed.charCodeAt(i)) | 0;
  const rand = () => {
    const t = s[0]! ^ (s[0]! << 11);
    s[0] = s[1]!;
    s[1] = s[2]!;
    s[2] = s[3]!;
    s[3] = s[3]! ^ (s[3]! >> 19) ^ t ^ (t >> 8);
    return (s[3]! >>> 0) / 2147483648 / 2;
  };
  // Warm range only: wine through rose to brass (hue 320..400 mod 360).
  const hsl = (l: [number, number]) => {
    const h = (320 + Math.floor(rand() * 80)) % 360;
    const sat = 35 + rand() * 40;
    const light = l[0] + (rand() + rand() + rand() + rand()) * (l[1] / 4);
    return `hsl(${h} ${sat.toFixed(0)}% ${light.toFixed(0)}%)`;
  };
  const color = hsl([34, 22]);
  const bg = hsl([10, 10]);
  const spot = hsl([66, 16]);
  const cells: number[] = [];
  for (let y = 0; y < 8; y++) {
    const half = [0, 1, 2, 3].map(() => Math.floor(rand() * 2.3));
    cells.push(...half, ...half.slice().reverse());
  }
  return { cells, color, bg, spot };
}

/* ------------------------------------------------------------------ copy */

function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const t = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(t.current), []);
  return [
    copied,
    (text: string) =>
      void navigator.clipboard
        ?.writeText(text)
        .then(() => {
          setCopied(true);
          clearTimeout(t.current);
          t.current = setTimeout(() => setCopied(false), 1400);
        })
        .catch(() => undefined),
  ];
}

/* ------------------------------------------------------------------ AddressChip */

export interface AddressChipProps {
  /** 0x… EVM address or qor1… bech32 address. */
  address: string;
  /** Explorer base URL; pass `false` to render without a link. */
  explorer?: string | false;
  /** A role label shown before the address, e.g. "owner". */
  label?: ReactNode;
  /** Characters kept on each side. */
  chars?: number;
  copy?: boolean;
  identicon?: boolean;
  /** What the explorer link opens: an account page (default) or a token collection. */
  kind?: "address" | "token";
  plain?: boolean;
}

export function AddressChip({ address, explorer = DIANA.explorer, label, chars = 4, copy = true, identicon = true, kind = "address", plain = false }: AddressChipProps) {
  const [copied, doCopy] = useCopy();
  if (!address) return <span className="hash">none</span>;
  const text = shortHash(address, chars);
  const href = explorer ? (kind === "token" ? explorerUrl.token(address, explorer) : explorerUrl.address(address, explorer)) : undefined;
  return (
    <span className={`addr${plain ? " plain" : ""}`} title={address}>
      {identicon && <Blockie seed={address} size={16} />}
      {label && <span className="addr-label">{label}</span>}
      {href ? (
        <a className="addr-text" href={href} target="_blank" rel="noreferrer" aria-label={`${label ? `${String(label)} ` : ""}${address} on the explorer`}>
          {text}
        </a>
      ) : (
        <span className="addr-text">{text}</span>
      )}
      {copy && (
        <button type="button" className="addr-btn" onClick={() => doCopy(address)} aria-label={copied ? "Copied" : "Copy address"} title={copied ? "Copied" : "Copy"}>
          <Icon name={copied ? "check" : "copy"} />
        </button>
      )}
    </span>
  );
}

/* ------------------------------------------------------------------ TxLink, Hash, BlockHeight */

/** A transaction hash linking to the explorer. Pass `href` when the backend already gave the exact URL. */
export function TxLink({ hash, href, explorer = DIANA.explorer, label, chars = 4 }: { hash?: string; href?: string; explorer?: string; label?: ReactNode; chars?: number }) {
  const url = href ?? (hash ? explorerUrl.tx(hash, explorer) : undefined);
  if (!url) return null;
  const shown = label ?? (hash ? shortHash(hash, chars) : "tx");
  return (
    <a className="txlink" href={url} target="_blank" rel="noreferrer" title={hash ?? url}>
      {shown}
      <Icon name="external" />
    </a>
  );
}

/** A hash or id in mono, shortened, with the full value on hover and an optional copy button. */
export function Hash({ value, chars = 6, copy = false }: { value: string; chars?: number; copy?: boolean }) {
  const [copied, doCopy] = useCopy();
  return (
    <span className="addr plain" title={value}>
      <span className="hash">{shortHash(value, chars)}</span>
      {copy && (
        <button type="button" className="addr-btn" onClick={() => doCopy(value)} aria-label={copied ? "Copied" : "Copy"}>
          <Icon name={copied ? "check" : "copy"} />
        </button>
      )}
    </span>
  );
}

export function BlockHeight({ value, explorer = DIANA.explorer, label = "block" }: { value: number | string | bigint; explorer?: string | false; label?: ReactNode }) {
  const n = formatInt(value);
  return (
    <span className="blockh">
      {label && <span className="blockh-label">{label}</span>}
      {explorer ? (
        <a href={explorerUrl.block(String(value), explorer)} target="_blank" rel="noreferrer" className="hash">
          #{n}
        </a>
      ) : (
        <span>#{n}</span>
      )}
    </span>
  );
}

/* ------------------------------------------------------------------ PqBadge */

export type PqState = "verified" | "pending" | "failed" | "unknown";
const PQ_TEXT: Record<PqState, string> = {
  verified: "✓ verified on chain",
  pending: "awaiting verification",
  failed: "✗ rejected",
  unknown: "not yet checked",
};

/** "ML-DSA-87 ✓ verified on chain": a post-quantum signature and what checked it. */
export function PqBadge({ state = "verified", algorithm = "ML-DSA-87", text, href, title }: { state?: PqState; algorithm?: string; text?: string; href?: string; title?: string }) {
  const body = (
    <>
      <Seal size={16} />
      <span className="pq-alg">{algorithm}</span>
      <span>{text ?? PQ_TEXT[state]}</span>
    </>
  );
  const cls = `pq${state === "verified" ? "" : ` ${state}`}`;
  return href ? (
    <a className={cls} href={href} target="_blank" rel="noreferrer" title={title}>
      {body}
    </a>
  ) : (
    <span className={cls} title={title}>
      {body}
    </span>
  );
}

/* ------------------------------------------------------------------ ChainBadge */

/** Network, EVM chain id and the live block height, read from the RPC with eth_blockNumber. */
export function ChainBadge({ chain = DIANA }: { chain?: ChainConfig }) {
  const head = useChainHead();
  const [bump, setBump] = useState(false);
  useEffect(() => {
    if (!head.block) return;
    setBump(true);
    const t = setTimeout(() => setBump(false), 450);
    return () => clearTimeout(t);
  }, [head.block]);
  const state = head.status === "live" ? "live" : head.status === "stale" ? "stale" : "idle";
  const label =
    head.status === "live"
      ? `QoreChain ${chain.name} testnet, EVM chain ${chain.evmChainId}, block ${formatInt(head.block ?? 0)}`
      : head.status === "stale"
        ? `QoreChain ${chain.name}: RPC unreachable (${head.error ?? "no answer"})`
        : `Connecting to QoreChain ${chain.name}`;
  return (
    <a className="chain-badge" href={`${chain.explorer}/blocks`} target="_blank" rel="noreferrer" aria-label={label} title={label}>
      <span className={`live-dot ${state}`} aria-hidden="true" />
      <span className="net">{chain.name}</span>
      <span className="sep opt" aria-hidden="true" />
      <span className="chain-id">{chain.evmChainId}</span>
      <span className="sep" aria-hidden="true" />
      <span className={`height tick${bump ? " bump" : ""}`}>{head.block ? `#${formatInt(head.block)}` : head.status === "stale" ? "offline" : "…"}</span>
    </a>
  );
}

/* ------------------------------------------------------------------ Countdown */

/** Seconds left until a unix time, ticking every second; `doneLabel` once it passes. */
export function Countdown({ until, doneLabel = "final" }: { until: number; doneLabel?: ReactNode }) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, []);
  const left = until - now;
  return <span className="hash">{left > 0 ? duration(left) : doneLabel}</span>;
}
