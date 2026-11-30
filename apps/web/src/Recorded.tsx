import { useEffect, useState } from "react";
import { PROOFS, RECORDED_EVENTS, TASK, address, ESCROW, type RecordedEvent } from "./recorded.ts";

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

  const statusText = mode === "live" ? "live gateway" : mode === "recorded" ? "recorded testnet run" : "connecting...";

  return (
    <div className="shell">
      <header>
        <h1>Qorax</h1>
        <p className="tag">Agents own permissions, not secrets.</p>
        <span className={`status ${mode}`}>{statusText}</span>
      </header>

      <p className="lede">
        An AI agent does paid work on QoreChain without holding your keys, a provider's API key or unbounded spending power. Every
        limit below is enforced by the chain or by the gateway, and every payment is checked on chain with an ML-DSA-87
        post-quantum signature.
      </p>

      <main>
        <section className="card permissions">
          <h2>Permission card</h2>
          <p className="muted">Competitor research and presentation</p>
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
          <h3>Tools (paid per call)</h3>
          <ul>
            {caps.map((c) => (
              <li key={c.id}>
                <span>{c.title}</span>
                <span className="enforcer">{qor(c.priceUqor)}</span>
              </li>
            ))}
          </ul>
        </section>

        <section className="card activity">
          <div className="row">
            <h2>{mode === "live" ? "Live activity" : "Activity"}</h2>
            <span className="muted">
              {mode === "live"
                ? `${events.length} events from ${GATEWAY}`
                : `task ${TASK.slice(0, 10)}... on qorechain-diana`}
            </span>
          </div>
          {mode === "live" ? (
            <ol>
              {events
                .slice()
                .reverse()
                .map((e) => (
                  <li key={e.id} className={`ev ${e.kind}`}>
                    <time>{new Date(e.at).toLocaleTimeString()}</time>
                    <span className="kind">{e.kind}</span>
                    <span className="msg">{e.message}</span>
                  </li>
                ))}
              {events.length === 0 && <li className="muted">Waiting for the agent...</li>}
            </ol>
          ) : (
            <>
              <p className="muted note">
                No gateway is reachable from this browser, so this is a recorded run on the QoreChain testnet. Linked entries open
                the transaction in the explorer.
              </p>
              <ol>
                {RECORDED_EVENTS.map((e: RecordedEvent, i) => (
                  <li key={i} className={`ev ${e.kind}`}>
                    <time>#{i + 1}</time>
                    <span className="kind">{e.kind}</span>
                    <span className="msg">
                      {e.link ? (
                        <a href={e.link} target="_blank" rel="noreferrer">
                          {e.message}
                        </a>
                      ) : (
                        e.message
                      )}
                    </span>
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
      </main>

      <section className="card proofs">
        <div className="row">
          <h2>Proof on QoreChain testnet</h2>
          <a className="muted" href={address(ESCROW)} target="_blank" rel="noreferrer">
            TaskEscrow {ESCROW.slice(0, 10)}...
          </a>
        </div>
        <ul>
          {PROOFS.map((p) => (
            <li key={p.label}>
              <a href={p.link} target="_blank" rel="noreferrer">
                {p.label}
              </a>
              <span className="muted">{p.detail}</span>
            </li>
          ))}
        </ul>
      </section>

      <footer className="muted">
        Built for QoreChain Build Before Q-Day · <a href={REPO}>Source on GitHub</a> · To run tasks yourself, start the local stack with{" "}
        <code>pnpm dev</code> and open <code>http://localhost:5173</code> (the interactive console).
      </footer>
    </div>
  );
}
