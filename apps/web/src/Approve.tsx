import { useEffect, useState, type FormEvent } from "react";
import { CONTROL_URL, accessCode, type Status } from "./api.ts";
import { ApproveWalletSlot } from "./slots.tsx";
import { Hash, PageHeader, Pill, PqBadge, Seal, Shell } from "./ui/index.ts";

/**
 * The trusted screen for Qore Connect (MCP): an AI assistant proposed a task; the owner
 * reads the permission card here and, only here, approves it. Approving signs the exact
 * proposal with the owner's ML-DSA-87 key; the assistant gets nothing it could forge.
 *
 * Reached through the approval link propose_task returns: <console>/#approve=<proposal token>.
 */

interface CardLine {
  text: string;
  enforcedBy: string;
}

interface Inspected {
  ok: true;
  stateful: boolean;
  taskId: string;
  proposalHash: string;
  approveBy: number;
  expired: boolean;
  alreadyUsed: boolean;
  problem?: string;
  goal: string;
  competitors: string[];
  card: {
    task: string;
    allowed: CardLine[];
    notAllowed: string[];
    budget: { totalQor: string; perCallQor: string; maxCalls: number };
    expiry: { approveBy: string; runsFor: string };
    capabilities: { id: string; version: string; priceQor: string; destinations: string[] }[];
    externalIrreversibleActions: string;
    chain: string;
  };
}

interface Approved {
  authorizationReference: string;
  expiresAt: number;
}

/** The proposal token in "#approve=<token>", if this page was opened from an approval link. */
export function approvalToken(hash: string): string | undefined {
  const m = /^#approve=([A-Za-z0-9._-]+)$/.exec(hash);
  return m?.[1];
}

async function readJson<T>(res: Response): Promise<T & { ok?: boolean; reason?: string }> {
  return (await res.json().catch(() => ({ ok: false, reason: `HTTP ${res.status}` }))) as T & { ok?: boolean; reason?: string };
}

export function Approve({ token }: { token: string }) {
  const [data, setData] = useState<Inspected | { ok: false; reason: string }>();
  const [accessRequired, setAccessRequired] = useState(false);
  const [code, setCode] = useState(() => accessCode.get());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [approved, setApproved] = useState<Approved>();
  const [declined, setDeclined] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    fetch(`${CONTROL_URL}/api/proposals/inspect?proposal=${encodeURIComponent(token)}`)
      .then((r) => readJson<Inspected>(r))
      .then((b) => setData(b.ok ? (b as Inspected) : { ok: false, reason: b.reason ?? "could not read this proposal" }))
      .catch(() => setData({ ok: false, reason: `The Qorax backend is unreachable at ${CONTROL_URL}.` }));
    fetch(`${CONTROL_URL}/api/status`)
      .then((r) => r.json() as Promise<Status>)
      .then((s) => setAccessRequired(Boolean(s.accessRequired)))
      .catch(() => undefined);
  }, [token]);

  async function approve(e: FormEvent) {
    e.preventDefault();
    setError(undefined);
    setBusy(true);
    try {
      if (code) accessCode.set(code.trim());
      const res = await fetch(`${CONTROL_URL}/api/proposals/approve`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(code ? { "x-qorax-access": code.trim() } : {}) },
        body: JSON.stringify({ proposal: token }),
      });
      const b = await readJson<Approved>(res);
      if (!res.ok || !b.ok) throw new Error(b.reason ?? `HTTP ${res.status}`);
      setApproved(b);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const leave = () => {
    history.replaceState(null, "", window.location.pathname + window.location.search);
    window.location.reload();
  };

  if (!data)
    return (
      <div className="boot" role="status">
        <Seal size={44} />
        <span>Reading the proposal…</span>
      </div>
    );

  return (
    <Shell>
      <PageHeader
        eyebrow="Qore Connect · approval"
        title="Approve a task"
        meta={data.ok ? <Pill tone={data.expired || data.alreadyUsed ? "bad" : "accent"} dot>{data.expired ? "expired" : data.alreadyUsed ? "already used" : "awaiting your signature"}</Pill> : undefined}
      >
        An AI assistant asks to run a task for you. Nothing runs or is paid until you approve here, with your own post-quantum key.
      </PageHeader>

      {!data.ok ? (
        <section className="card">
          <h2>This approval link does not work</h2>
          <p className="banner bad">{data.reason}</p>
          <button className="secondary" onClick={leave}>
            Open the console
          </button>
        </section>
      ) : (
        <div className="board approve-grid">
          <section className="card permissions">
            <h2>Permission card</h2>
            <p className="goaltext">{data.goal}</p>
            {data.competitors.length > 0 && <p className="muted">Competitors: {data.competitors.join(", ")}</p>}
            <h3>Allowed</h3>
            <ul>
              {data.card.allowed.map((l) => (
                <li key={l.text}>
                  <span>{l.text}</span>
                  <span className="enforcer">{l.enforcedBy}</span>
                </li>
              ))}
            </ul>
            <h3>Not allowed</h3>
            <ul className="denied">
              {data.card.notAllowed.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
            <h3>Capabilities and versions</h3>
            <div className="scroll-x">
            <table className="data">
              <thead>
                <tr>
                  <th>Capability</th>
                  <th>Version</th>
                  <th>Per call</th>
                  <th>Reaches</th>
                </tr>
              </thead>
              <tbody>
                {data.card.capabilities.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <code>{c.id}</code>
                    </td>
                    <td>{c.version}</td>
                    <td>{c.priceQor} QOR</td>
                    <td className="muted">{c.destinations.join(", ") || "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </section>

          <section className="card">
            <h2>Approve</h2>
            <ul className="kv">
              <li>
                <span className="muted">Budget</span>
                <span>
                  {data.card.budget.totalQor} QOR, at most {data.card.budget.perCallQor} per call, {data.card.budget.maxCalls} calls
                </span>
              </li>
              <li>
                <span className="muted">Runs for</span>
                <span>{data.card.expiry.runsFor}</span>
              </li>
              <li>
                <span className="muted">Approve by</span>
                <span>{new Date(data.approveBy * 1000).toLocaleString()}</span>
              </li>
              <li>
                <span className="muted">Irreversible actions</span>
                <span>{data.card.externalIrreversibleActions}</span>
              </li>
              <li>
                <span className="muted">Task id</span>
                <Hash value={data.taskId} chars={6} copy />
              </li>
              <li>
                <span className="muted">Proposal hash</span>
                <Hash value={data.proposalHash} chars={6} copy />
              </li>
              <li>
                <span className="muted">Chain</span>
                <span className="muted">{data.card.chain}</span>
              </li>
            </ul>

            {approved ? (
              <div className="approved">
                <PqBadge text="signed with your key" />
                <p className="banner ok">
                  Approved. Your ML-DSA-87 signature covers exactly this card, for this task only, until{" "}
                  {new Date(approved.expiresAt * 1000).toLocaleTimeString()}. Nothing has been paid yet: the assistant's run_task deposits the budget.
                </p>
                <p className="muted">
                  {data.stateful
                    ? "Your assistant picks this up with request_authorization. If it asks, paste the reference below."
                    : "This server keeps no state: copy the authorization reference and paste it into your assistant."}
                </p>
                <label className="field">
                  <span>Authorization reference</span>
                  <textarea readOnly rows={4} value={approved.authorizationReference} onFocus={(e) => e.currentTarget.select()} />
                </label>
                <button
                  className="primary"
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(approved.authorizationReference)
                      .then(() => setCopied(true))
                      .catch(() => setCopied(false))
                  }
                >
                  {copied ? "Copied" : "Copy reference"}
                </button>
              </div>
            ) : declined ? (
              <p className="banner">Declined. Nothing was signed; the proposal expires on its own.</p>
            ) : (
              <form onSubmit={approve}>
                {data.expired && <p className="banner bad">This proposal expired. Ask the assistant to propose it again.</p>}
                {data.alreadyUsed && <p className="banner bad">This task already exists on chain; it cannot be approved again.</p>}
                {data.problem && <p className="banner bad">{data.problem}</p>}
                {accessRequired && (
                  <label className="field">
                    <span>Access code</span>
                    <input type="password" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" required />
                  </label>
                )}
                {error && <p className="banner bad">{error}</p>}
                <div className="downloads">
                  <button className="primary" type="submit" disabled={busy || data.expired || data.alreadyUsed || Boolean(data.problem)}>
                    {busy ? "Signing..." : `Approve, up to ${data.card.budget.totalQor} QOR`}
                  </button>
                  <button className="secondary" type="button" onClick={() => setDeclined(true)} disabled={busy}>
                    Decline
                  </button>
                </div>
                <p className="muted">
                  Approving signs this proposal's hash with your post-quantum key. The assistant cannot change the card, reuse the approval or use it
                  after it expires. This button signs on the server, with the dev wallet's ML-DSA-87 key.
                </p>
                <ApproveWalletSlot token={token} disabled={busy || data.expired || data.alreadyUsed || Boolean(data.problem)} onApproved={setApproved} />
              </form>
            )}
            <p className="muted">
              <button className="secondary small" onClick={leave}>
                Open the console
              </button>
            </p>
          </section>
        </div>
      )}
    </Shell>
  );
}
