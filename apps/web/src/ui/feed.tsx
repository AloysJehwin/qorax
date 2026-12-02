import { useEffect, useRef, type ReactNode } from "react";

export interface FeedItem {
  id: string;
  /** ms epoch, ISO string, or omitted. */
  at?: number | string;
  /** Short machine-ish kind shown on the right: "block", "tick", "settled", "refused". */
  kind: string;
  tone?: "ok" | "warn" | "bad" | "accent" | "neutral";
  title: ReactNode;
  /** A line of chain facts: AddressChip, TxLink, BlockHeight, PqBadge. */
  meta?: ReactNode;
  /** Replaces the time column (e.g. "#3" for recorded runs). */
  stamp?: ReactNode;
}

/**
 * A streaming list of chain events. New items slide in (not on first paint); the region is
 * polite for screen readers only when `announce` is set, so busy feeds don't chatter.
 */
export function LiveFeed({
  items,
  empty,
  maxHeight = "fill",
  label,
  announce = false,
}: {
  items: FeedItem[];
  empty?: ReactNode;
  /** "fill": grow to the panel's height and scroll inside it (default); a number caps it in px; "none" lets it run. */
  maxHeight?: number | "none" | "fill";
  label: string;
  announce?: boolean;
}) {
  const seen = useRef<Set<string> | null>(null);
  const first = seen.current === null;
  if (first) seen.current = new Set(items.map((i) => i.id));
  const fresh = new Set(first ? [] : items.filter((i) => !seen.current!.has(i.id)).map((i) => i.id));
  useEffect(() => {
    for (const i of items) seen.current!.add(i.id);
  }, [items]);

  if (items.length === 0) return <>{empty ?? null}</>;
  return (
    <ol
      className={`feed${maxHeight === "fill" ? " fill" : ""}`}
      aria-label={label}
      aria-live={announce ? "polite" : undefined}
      style={typeof maxHeight === "number" ? { maxHeight } : undefined}
    >
      {items.map((i) => (
        <li key={i.id} className={`feed-item${i.tone && i.tone !== "neutral" ? ` tone-${i.tone}` : ""}${fresh.has(i.id) ? " enter" : ""}`}>
          <span className="feed-time">{i.stamp ?? (i.at !== undefined ? clock(i.at) : "")}</span>
          <span className="feed-body">
            <span className="feed-title">{i.title}</span>
            {i.meta && <span className="feed-meta">{i.meta}</span>}
          </span>
          <span className="feed-kind">
            <span className="k">{i.kind}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

const clock = (at: number | string) => {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
};
