import {
  Children,
  cloneElement,
  isValidElement,
  useId,
  useRef,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { Icon, type IconName } from "./icons.tsx";
import { Seal } from "./Seal.tsx";

const cx = (...c: (string | false | undefined | null)[]) => c.filter(Boolean).join(" ");

/* ------------------------------------------------------------------ GlassPanel */

export interface GlassPanelProps {
  title?: ReactNode;
  eyebrow?: ReactNode;
  /** One line under the title. */
  description?: ReactNode;
  actions?: ReactNode;
  /** raised: one glass step up. accent: wax-tinted, for the one panel that matters most. flush: no padding. */
  tone?: "default" | "raised" | "accent";
  flush?: boolean;
  as?: "section" | "article" | "div" | "aside" | "form";
  className?: string;
  style?: CSSProperties;
  id?: string;
  children?: ReactNode;
  "aria-label"?: string;
}

export function GlassPanel({ title, eyebrow, description, actions, tone = "default", flush, as = "section", className, style, id, children, ...rest }: GlassPanelProps) {
  const Tag = as;
  const headingId = useId();
  const labelled = title ? { "aria-labelledby": headingId } : {};
  return (
    <Tag className={cx("glass", tone !== "default" && tone, flush && "flush", className)} style={style} id={id} aria-label={rest["aria-label"]} {...(rest["aria-label"] ? {} : labelled)}>
      {(title || eyebrow || actions) && (
        <header className="panel-head">
          <div>
            {eyebrow && <div className="eyebrow">{eyebrow}</div>}
            {title && <h2 id={headingId}>{title}</h2>}
            {description && <p>{description}</p>}
          </div>
          {actions && <div className="panel-actions">{actions}</div>}
        </header>
      )}
      {children}
    </Tag>
  );
}

/** Serif page title with an eyebrow, a line of context and chain facts on the right. */
export function PageHeader({ eyebrow, title, children, meta }: { eyebrow?: ReactNode; title: ReactNode; children?: ReactNode; meta?: ReactNode }) {
  return (
    <header className="page-head">
      <div>
        {eyebrow && <div className="eyebrow">{eyebrow}</div>}
        <h1>{title}</h1>
        {children && <p>{children}</p>}
      </div>
      {meta && <div className="page-meta">{meta}</div>}
    </header>
  );
}

/* ------------------------------------------------------------------ Pill */

export type Tone = "neutral" | "ok" | "warn" | "bad" | "accent" | "awaiting";

export function Pill({ tone = "neutral", dot, pulse, children, title }: { tone?: Tone; dot?: boolean; pulse?: boolean; children: ReactNode; title?: string }) {
  return (
    <span className={cx("pill", tone !== "neutral" && tone, pulse && "pulse")} title={title}>
      {(dot || pulse) && <span className="pill-dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

/** "Awaiting data": the label every placeholder carries until its adapter is wired. */
export function AwaitingPill({ children = "awaiting data" }: { children?: ReactNode }) {
  return <Pill tone="awaiting">{children}</Pill>;
}

/* ------------------------------------------------------------------ Button */

type Variant = "primary" | "secondary" | "ghost" | "danger";
interface ButtonOwnProps {
  variant?: Variant;
  size?: "sm" | "md";
  icon?: IconName;
  loading?: boolean;
  iconOnly?: boolean;
}

export function Button({ variant = "secondary", size = "md", icon, loading, iconOnly, className, children, disabled, type = "button", ...rest }: ButtonOwnProps & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type={type}
      className={cx("btn", `btn-${variant}`, size === "sm" && "btn-sm", iconOnly && "btn-icon", className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <span className="btn-spinner" aria-hidden="true" /> : icon ? <Icon name={icon} /> : null}
      {children}
    </button>
  );
}

/** A link styled as a button (downloads, explorer pages). */
export function ButtonLink({ variant = "secondary", size = "md", icon, className, children, ...rest }: ButtonOwnProps & AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a className={cx("btn", `btn-${variant}`, size === "sm" && "btn-sm", className)} {...rest}>
      {icon && <Icon name={icon} />}
      {children}
    </a>
  );
}

/* ------------------------------------------------------------------ Field */

/**
 * A labelled control. The child input gets an id, aria-describedby for the hint and
 * aria-invalid for the error. `unit` renders a suffix (QOR, bps, %) inside the input.
 */
export function Field({ label, hint, error, unit, children, className }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; unit?: string; children: ReactElement; className?: string }) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errId = error ? `${id}-err` : undefined;
  const only = Children.only(children);
  const control = isValidElement<Record<string, unknown>>(only)
    ? cloneElement(only, {
        id: (only.props.id as string | undefined) ?? id,
        "aria-describedby": [hintId, errId].filter(Boolean).join(" ") || undefined,
        "aria-invalid": error ? true : undefined,
      })
    : only;
  return (
    <div className={cx("field", className)}>
      <label className="field-label" htmlFor={(isValidElement<Record<string, unknown>>(only) && (only.props.id as string | undefined)) || id}>
        {label}
      </label>
      {unit ? (
        <div className="input-unit">
          {control}
          <span aria-hidden="true">{unit}</span>
        </div>
      ) : (
        control
      )}
      {hint && (
        <span className="field-hint" id={hintId}>
          {hint}
        </span>
      )}
      {error && (
        <span className="field-error" id={errId}>
          {error}
        </span>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ Toggle */

export function Toggle({ checked, onChange, label, description, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; description?: ReactNode; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} className="toggle" onClick={() => onChange(!checked)} disabled={disabled}>
      <span className="toggle-track" aria-hidden="true" />
      <span className="toggle-text">
        {label}
        {description && <small>{description}</small>}
      </span>
    </button>
  );
}

/* ------------------------------------------------------------------ Tabs */

export interface TabItem<T extends string> {
  id: T;
  label: ReactNode;
}

/** Keyboard tabs (arrow keys, Home, End). `segmented` is a glass switch; `underline` sits on a hairline. */
export function Tabs<T extends string>({ items, value, onChange, label, variant = "segmented", idPrefix }: { items: TabItem<T>[]; value: T; onChange: (v: T) => void; label: string; variant?: "segmented" | "underline"; idPrefix?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = items.findIndex((t) => t.id === value);
    const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    const t = items[(next + items.length) % items.length]!;
    onChange(t.id);
    ref.current?.querySelector<HTMLButtonElement>(`[data-tab="${t.id}"]`)?.focus();
  };
  return (
    <div ref={ref} className={variant === "segmented" ? "seg" : "underline-tabs"} role="tablist" aria-label={label} onKeyDown={onKey}>
      {items.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          data-tab={t.id}
          id={idPrefix ? `${idPrefix}-tab-${t.id}` : undefined}
          aria-controls={idPrefix ? `${idPrefix}-panel` : undefined}
          aria-selected={t.id === value}
          tabIndex={t.id === value ? 0 : -1}
          onClick={() => onChange(t.id)}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ Stat */

export interface StatProps {
  label: ReactNode;
  /** The figure. `undefined` renders the awaiting state, never a made-up number. */
  value?: ReactNode;
  unit?: ReactNode;
  delta?: { value: ReactNode; direction: "up" | "down" | "flat"; good?: boolean };
  /** Small line under the value: source, block, link. */
  foot?: ReactNode;
  hero?: boolean;
  awaitingText?: ReactNode;
}

export function Stat({ label, value, unit, delta, foot, hero, awaitingText = "awaiting" }: StatProps) {
  const deltaTone = delta ? (delta.direction === "flat" ? "flat" : (delta.good ?? delta.direction === "up") ? "good" : "bad") : undefined;
  return (
    <div className={cx("stat", hero && "hero")}>
      <span className="stat-label">{label}</span>
      {value === undefined ? (
        <span className="stat-value awaiting">— <span className="unit">{awaitingText}</span></span>
      ) : (
        <span className="stat-value">
          {value}
          {unit && <span className="unit">{unit}</span>}
        </span>
      )}
      {(delta || foot) && (
        <span className="stat-foot">
          {delta && (
            <span className={`delta ${deltaTone}`}>
              {delta.direction === "up" ? "▲" : delta.direction === "down" ? "▼" : "•"} {delta.value}
            </span>
          )}
          {foot}
        </span>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ EmptyState, Skeleton */

export function EmptyState({ title, children, action, compact, icon = "seal" }: { title: ReactNode; children?: ReactNode; action?: ReactNode; compact?: boolean; icon?: "seal" | IconName }) {
  return (
    <div className={cx("empty-state", compact && "compact")}>
      {icon === "seal" ? <Seal size={34} /> : <Icon name={icon} width={28} height={28} style={{ color: "var(--dust)" }} />}
      <h4>{title}</h4>
      {children && <p>{children}</p>}
      {action && <div className="empty-actions">{action}</div>}
    </div>
  );
}

export function Skeleton({ width = "100%", height = 12, lines }: { width?: number | string; height?: number; lines?: number }) {
  if (lines && lines > 1) {
    return (
      <span className="skeleton-stack" aria-hidden="true">
        {Array.from({ length: lines }, (_, i) => (
          <span key={i} className="skeleton" style={{ width: i === lines - 1 ? "62%" : width, height }} />
        ))}
      </span>
    );
  }
  return <span className="skeleton" aria-hidden="true" style={{ width, height }} />;
}
