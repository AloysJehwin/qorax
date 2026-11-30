import { useEffect, useState } from "react";

const GATEWAY = import.meta.env.VITE_GATEWAY_URL ?? "http://localhost:8787";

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

const qor = (uqor: string) => `${Number(uqor) / 1e6} QOR`;

/** The limits the owner signs. Each line is enforced by the chain or the gateway, not by the model. */
const PERMISSIONS = {
  allowed: [
    ["Research competitor pricing", "gateway grant"],
    ["Draft a presentation outline", "gateway grant"],
    ["Pay approved tools, max 1 QOR per call, 3 QOR total", "TaskEscrow + ML-DSA-87 receipts"],
    ["Pay from your account, max 1 QOR each, 3 QOR per day", "smart-account spending rules"],
    ["Call only the TaskEscrow contract, 5 transactions", "agent's scoped EVM window"],
  ],
  denied: ["Read raw API keys or your recovery phrase", "Pay unapproved recipients through the escrow", "Act after the task expires", "Grant itself more permissions"],
};

export function App() {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [caps, setCaps] = useState<Capability[]>([]);
  const [online, setOnline] = useState(false);

  useEffect(() => {
    fetch(`${GATEWAY}/v1/capabilities`)
      .then((r) => r.json())
      .then((b: { capabilities: Capability[] }) => setCaps(b.capabilities))
      .catch(() => setCaps([]));
    const source = new EventSource(`${GATEWAY}/v1/events`);
    source.onopen = () => setOnline(true);
    source.onerror = () => setOnline(false);
    source.addEventListener("audit", (e) => {
      const ev = JSON.parse((e as MessageEvent<string>).data) as AuditEvent;
      setEvents((prev) => (prev.some((p) => p.id === ev.id) ? prev : [...prev, ev].slice(-200)));
    });
    return () => source.close();
  }, []);

  const blocked = events.filter((e) => e.kind === "blocked" || e.kind === "redacted").length;

  return (
    <div className="shell">
      <header>
        <h1>Qorax</h1>
        <p className="tag">Agents own permissions, not secrets.</p>
        <span className={`status ${online ? "on" : "off"}`}>{online ? "gateway connected" : "gateway offline"}</span>
      </header>

      <main>
        <section className="card permissions">
          <h2>Permission card</h2>
          <p className="muted">Competitor research and presentation · expires 60 min after approval</p>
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
          <h3>Tools</h3>
          <ul>
            {caps.map((c) => (
              <li key={c.id}>
                <span>{c.title}</span>
                <span className="enforcer">{qor(c.priceUqor)} / call</span>
              </li>
            ))}
            {caps.length === 0 && <li className="muted">Start the gateway to load tools.</li>}
          </ul>
        </section>

        <section className="card activity">
          <div className="row">
            <h2>Live activity</h2>
            <span className="muted">
              {events.length} events · {blocked} blocked or redacted
            </span>
          </div>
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
            {events.length === 0 && <li className="muted">Waiting for the agent…</li>}
          </ol>
        </section>
      </main>
    </div>
  );
}
