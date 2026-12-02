import { useEffect, useState } from "react";
import { PROOFS, RECORDED_EVENTS, TASK, ESCROW } from "./recorded.ts";
import { AddressChip, GlassPanel, Hash, LiveFeed, PageHeader, Pill, PqBadge, Shell, TxLink, type FeedItem } from "./ui/index.ts";

/** ?gateway=https://... overrides the build-time default, so a hosted page can reach any gateway. */
const GATEWAY =
  new URLSearchParams(window.location.search).get("gateway") ?? import.meta.env.VITE_GATEWAY_URL ?? "http://localhost:8787";
const REPO = "https://github.com/AloysJehwin/qorax";

interface AuditEvent {
  id: number;
  at: string;
  kind: "grant" | "invoke" | "blocked" | "redacted" | "receipt" | "error";
  taskId?: string;
  actor?: string;
  message: string;
}

interface Capability {
  id: string;
  title: string;
  priceUqor: string;
}

type Mode = "connecting" | "live" | "recorded";

const qor = (uqor: string) => `${Number(uqor) / 1e6} QOR`;

const FALLBACK_TOOLS: Capability[] = [
  { id: "research.competitors", title: "Competitor pricing research", priceUqor: "500000" },
  { id: "docs.outline", title: "Presentation outline", priceUqor: "250000" },
  { id: "model.claude", title: "Claude reasoning (Opus 5.5)", priceUqor: "100000" },
];

/** The limits the owner signs. Each line is enforced by the chain or the gateway, not by the model. */
const PERMISSIONS = {
  allowed: [
    ["Research competitor pricing", "gateway grant"],
    ["Draft a presentation outline", "gateway grant"],
    ["Pay approved tools, max 1 QOR per call, 3 QOR total", "TaskEscrow + ML-DSA-87 receipts"],
    ["Pay from your account, max 1 QOR each, 3 QOR per day", "smart-account spending rules"],
    ["Call only the TaskEscrow contract, 12 transactions", "agent's scoped EVM window"],
  ],
  denied: ["Read raw API keys or your recovery phrase", "Pay unapproved recipients through the escrow", "Act after the task expires", "Grant itself more permissions"],
};

const TONE: Record<string, FeedItem["tone"]> = { grant: "ok", invoke: "ok", settled: "ok", receipt: "accent", redacted: "warn", blocked: "bad", refused: "bad", error: "bad" };

/** Shown when no control API answers: a recorded testnet run, or a live gateway's audit stream. */
export function Recorded() {
  const [mode, setMode] = useState<Mode>("connecting");
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [caps, setCaps] = useState<Capability[]>(FALLBACK_TOOLS);

  useEffect(() => {
    let source: EventSource | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    fetch(`${GATEWAY}/v1/capabilities`, { signal: controller.signal })
      .then((r) => r.json())
      .then((b: { capabilities: Capability[] }) => {
        setCaps(b.capabilities);
        setMode("live");
        source = new EventSource(`${GATEWAY}/v1/events`);
        source.addEventListener("audit", (e) => {
          const ev = JSON.parse((e as MessageEvent<string>).data) as AuditEvent;
          setEvents((prev) => (prev.some((p) => p.id === ev.id) ? prev : [...prev, ev].slice(-200)));
        });
      })
      .catch(() => setMode("recorded"))
      .finally(() => clearTimeout(timer));
    return () => {
      controller.abort();
      source?.close();
    };
  }, []);

  const items: FeedItem[] =
    mode === "live"
      ? events
          .slice()
          .reverse()
          .map((e) => ({ id: String(e.id), at: e.at, kind: e.kind, tone: TONE[e.kind], title: e.message }))
      : RECORDED_EVENTS.map((e, i) => ({
          id: String(i),
          stamp: <span className="hash">#{String(i + 1).padStart(2, "0")}</span>,
          kind: e.kind,
          tone: TONE[e.kind],
          title: e.message,
          meta: (
            <>
              {(e.kind === "receipt" || e.kind === "settled") && <PqBadge text={e.kind === "settled" ? "✓ verified on chain by pqcVerify" : "signed by the gateway"} state={e.kind === "settled" ? "verified" : "pending"} />}
              {e.link && <TxLink href={e.link} label="transaction" />}
            </>
          ),
        }));

  return (
    <Shell footer={null}>
      <PageHeader
        eyebrow="Qorax · Build Before Q-Day"
        title="Agents own permissions, not secrets"
        meta={
          <Pill tone={mode === "live" ? "ok" : mode === "recorded" ? "warn" : "neutral"} dot pulse={mode === "live"}>
            {mode === "live" ? "live gateway" : mode === "recorded" ? "recorded testnet run" : "connecting…"}
          </Pill>
        }
      >
        An AI agent does paid work on QoreChain without holding your keys, a provider's API key or unbounded spending power. Every limit below is enforced by the
        chain or the gateway, and every payment is checked on chain against an ML-DSA-87 post-quantum signature.
      </PageHeader>

      <div className="board recorded-grid">
        <GlassPanel eyebrow="Competitor research and presentation" title="Permission card" className="permissions">
          <h3>Allowed</h3>
          <ul>
            {PERMISSIONS.allowed.map(([what, how]) => (
              <li key={what}>
                <span>{what}</span>
                <span className="enforcer">{how}</span>
              </li>
            ))}
          </ul>
          <h3>Not allowed</h3>
          <ul className="denied">
            {PERMISSIONS.denied.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
          <h3>Tools, paid per call</h3>
          <ul>
            {caps.map((c) => (
              <li key={c.id}>
                <span>{c.title}</span>
                <span className="enforcer">{qor(c.priceUqor)}</span>
              </li>
            ))}
          </ul>
        </GlassPanel>

        <GlassPanel
          eyebrow={mode === "live" ? `${events.length} events from ${GATEWAY}` : "qorechain-diana"}
          title={mode === "live" ? "Live activity" : "Activity"}
          description={
            mode === "live" ? undefined : (
              <>
                No backend is reachable from this browser, so this is a recorded run of task <Hash value={TASK} chars={4} /> on the QoreChain testnet. Linked entries open
                the transaction in the explorer.
              </>
            )
          }
        >
          <LiveFeed items={items} label="Agent activity" announce={mode === "live"} empty={<p className="muted">Waiting for the agent…</p>} />
        </GlassPanel>
      </div>

      <GlassPanel eyebrow="Proof on QoreChain testnet" title="Keys and contracts" actions={<AddressChip address={ESCROW} label="TaskEscrow" />}>
        <ul className="proof-list">
          {PROOFS.map((p) => (
            <li key={p.label}>
              <div>
                <strong>{p.label}</strong>
                <span className="muted">{p.detail}</span>
              </div>
              <TxLink href={p.link} label="open" />
            </li>
          ))}
        </ul>
      </GlassPanel>

      <p className="foot-note">
        Built for QoreChain Build Before Q-Day ·{" "}
        <a href={REPO} target="_blank" rel="noreferrer">
          Source on GitHub
        </a>{" "}
        · To run tasks yourself, start the local stack with <code>pnpm dev</code> and open <code>http://localhost:5173</code>.
      </p>
    </Shell>
  );
}
