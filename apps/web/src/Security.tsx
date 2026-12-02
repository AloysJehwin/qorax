/**
 * Security Center (blueprint 5.3, 8.2): what is authorized right now, who is connected, what
 * the gateway refused, what Qore Sentinel found, the revoke controls, and where your data is.
 */
import { useState } from "react";
import { api, short, type Status } from "./api.ts";
import { AddressChip, Button, PageHeader, Pill, Skeleton, TxLink } from "./ui/index.ts";
import { ago, revokeGrant, useSentinel, weiToQor, type Report } from "./sentinelApi.ts";

const SEVS = ["critical", "high", "medium", "low", "info"] as const;

export function Security({ status, hosted, onChange }: { status: Status; hosted: boolean; onChange: () => void }) {
  const { report, error, loading, refresh } = useSentinel();
  const [msg, setMsg] = useState<{ text: string; url?: string; bad?: boolean }>();
  const [working, setWorking] = useState<string>();
  const [showInfo, setShowInfo] = useState(false);
  const ex = status.network.explorer;

  async function act(label: string, fn: () => Promise<{ url?: string }>) {
    setWorking(label);
    setMsg(undefined);
    try {
      const r = await fn();
      setMsg({ text: `${label}: done on chain`, url: r.url });
      onChange();
      refresh(true);
    } catch (e) {
      setMsg({ text: `${label}: ${e instanceof Error ? e.message : String(e)}`, bad: true });
    } finally {
      setWorking(undefined);
    }
  }

  if (!report) {
    return (
      <>
        <PageHeader eyebrow="Account · Security" title="Security Center">
          What is authorized right now, what the gateway refused, what Qore Sentinel found on chain, and the controls to revoke any of it.
        </PageHeader>
        <div className="board sec">
          <section className="card sec-wide">
            <h2>Qore Sentinel</h2>
            {error ? <p className="banner bad">Sentinel unavailable: {error}</p> : <p className="muted">Qore Sentinel is reading the chain (about 20 s on a cold start)…</p>}
            {error ? (
              <Button onClick={() => refresh(true)} icon="refresh">
                Try again
              </Button>
            ) : (
              <Skeleton lines={4} height={14} />
            )}
          </section>
        </div>
      </>
    );
  }

  const shown = report.findings.filter((f) => showInfo || f.severity !== "info");
  const open = report.escrow.tasks.filter((t) => !t.closed);
  const grants = report.policy.grants.filter((g) => g.active || g.revoked);

  return (
    <>
      <PageHeader
        eyebrow="Account · Security"
        title="Security Center"
        meta={report ? <Pill tone={report.summary.checksPassed === report.summary.checks ? "ok" : "bad"} dot>{report.summary.checksPassed}/{report.summary.checks} invariants held</Pill> : undefined}
      >
        What is authorized right now, what the gateway refused, what Qore Sentinel found on chain, and the controls to revoke any of it.
      </PageHeader>
    <div className="board sec">
      <section className="card sec-wide">
        <div className="row">
          <h2>Qore Sentinel</h2>
          <Button size="sm" icon="refresh" onClick={() => refresh(true)} loading={loading}>
            {loading ? "Scanning…" : "Rescan"}
          </Button>
        </div>
        <p className="muted">
          An independent monitor that trusts only the chain and signed artifacts. Last scan {new Date(report.generatedAt).toLocaleTimeString()}
          {report.cache?.hit ? ` (cached ${Math.round(report.cache.ageMs / 1000)} s)` : ""} · blocks {report.scanned.fromBlock}–{report.scanned.toBlock}
          {report.scanned.complete ? "" : " (partial)"} · {report.scanned.rpcCalls} reads · {report.summary.checksPassed}/{report.summary.checks} checks held
        </p>
        <div className="sev-row" aria-label="Findings by severity">
          {SEVS.map((s) => (
            <span key={s} className={`sev ${s}${report.summary[s] === 0 ? " zero" : ""}`}>
              <strong>{report.summary[s]}</strong> {s}
            </span>
          ))}
        </div>
        {msg && (
          <p className={`banner${msg.bad ? " bad" : ""}`}>
            {msg.text}{" "}
            {msg.url && (
              <a href={msg.url} target="_blank" rel="noreferrer">
                tx ↗
              </a>
            )}
          </p>
        )}
      </section>

      <section className="card">
        <div className="row">
          <h2>Findings</h2>
          <label className="muted">
            <input type="checkbox" checked={showInfo} onChange={(e) => setShowInfo(e.target.checked)} style={{ width: "auto", marginRight: 6 }} />
            show info ({report.summary.info})
          </label>
        </div>
        {shown.length === 0 && <p className="muted">Nothing above info. Every invariant below held on the last scan.</p>}
        <ul>
          {shown.map((f) => (
            <li key={f.id} className="finding">
              <span className={`tagline ${f.severity}`}>{f.severity}</span>
              <div>
                <h4>{f.title}</h4>
                {f.detail && <p>{f.detail}</p>}
                <div className="evidence">
                  {f.evidence.slice(0, 4).map((e, i) =>
                    e.url ? (
                      <a key={i} href={e.url} target="_blank" rel="noreferrer">
                        {e.label} ↗
                      </a>
                    ) : (
                      <span key={i} className="muted">
                        {e.label}
                        {e.value ? `: ${e.value}` : ""}
                      </span>
                    ),
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
        <h3>Invariants checked</h3>
        <ul className="checks">
          {report.checks.map((c) => (
            <li key={c.name}>
              <span className={c.ok ? "ok" : "fail"}>{c.ok ? "✓" : "✗"}</span>
              <span>{c.name}</span>
              <span className="muted">{c.detail}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="card">
        <h2>Active authorizations</h2>
        <p className="muted">
          {report.authorizations.openTasks} open escrow task(s), {report.authorizations.activeGrants} active grant(s), {report.authorizations.activeLinks} spending link(s),{" "}
          {report.authorizations.liveWindows} live EVM window(s).{hosted ? " Revoking needs the access code." : ""}
        </p>

        <h3>Escrow tasks holding your money</h3>
        {open.length === 0 ? (
          <p className="muted">None open: every budget has been refunded.</p>
        ) : (
          <div className="scroll-x">
            <table className="authz">
              <thead>
                <tr>
                  <th>Task</th>
                  <th>Left</th>
                  <th>Expires</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {open.map((t) => (
                  <tr key={t.taskId}>
                    <td>
                      <TxLink href={`${ex}/tx/${t.openedTx}`} label={short(t.taskId, 4)} />
                    </td>
                    <td className="num">{weiToQor(t.remainingWei)} QOR</td>
                    <td className="num">{t.expired ? <span className="pill warn">expired</span> : ago(t.expiresAt)}</td>
                    <td>
                      <button className="secondary small" disabled={Boolean(working)} onClick={() => act("Task closed", () => api.closeTask(t.taskId))}>
                        Close and refund
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3>Agent spending links</h3>
        {report.authorizations.links.length === 0 ? (
          <p className="muted">No key is linked to your account.</p>
        ) : (
          <div className="scroll-x">
            <table className="authz">
              <thead>
                <tr>
                  <th>Key</th>
                  <th>Limits</th>
                  <th>State</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {report.authorizations.links.map((l) => {
                  const mine = status.agent?.spendingKey && l.pubkeyHex.toLowerCase() === status.agent.spendingKey.toLowerCase();
                  return (
                    <tr key={l.pubkeyHex}>
                      <td title={l.pubkeyHex}>
                        {mine ? "Agent" : "Other key"} <span className="muted">{l.pubkeyHex.slice(0, 10)}…</span>
                      </td>
                      <td className="num">{l.perTxUqor ? `${Number(l.perTxUqor) / 1e6} / payment, ${Number(l.dailyUqor) / 1e6} / day` : "no limit"}</td>
                      <td>{l.revoked ? <span className="pill">revoked</span> : l.active ? <span className="pill live">active · {ago(l.expiresAt).replace("in ", "")} left</span> : <span className="pill">expired</span>}</td>
                      <td>
                        {l.active && mine && (
                          <button className="secondary small" disabled={Boolean(working)} onClick={() => act("Agent key revoked", () => api.revokeLimits())}>
                            Revoke
                          </button>
                        )}
                        {l.active && !mine && <code>pnpm task revoke {l.pubkeyHex.slice(0, 8)}…</code>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <h3>PolicyManager grants</h3>
        {grants.length === 0 ? (
          <p className="muted">No grants recorded on chain.</p>
        ) : (
          <div className="scroll-x">
            <table className="authz">
              <thead>
                <tr>
                  <th>Grant</th>
                  <th>Scope</th>
                  <th>State</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {grants.map((g) => (
                  <tr key={g.grantHash}>
                    <td>
                      <TxLink href={`${ex}/tx/${g.recordedTx}`} label={short(g.grantHash, 4)} />
                      {g.depth > 0 && <span className="muted"> · delegated (depth {g.depth})</span>}
                    </td>
                    <td>
                      {g.capabilities.join(", ")} <span className="muted">· {weiToQor(g.budgetWei)} QOR, {g.maxCalls} calls</span>
                    </td>
                    <td>{g.revoked ? <span className="pill">revoked</span> : g.active ? <span className="pill live">active</span> : <span className="pill">inactive</span>}</td>
                    <td>
                      {g.active && (
                        <button className="secondary small" disabled={Boolean(working)} onClick={() => act("Grant revoked", () => revokeGrant(g.grantHash))}>
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3>EVM windows</h3>
        <ul className="kv">
          {report.authorizations.windows.map((w) => (
            <li key={w.address}>
              <span>
                {w.role} <AddressChip address={w.address} explorer={report.network.explorer} />
              </span>
              <span>
                {w.live ? (
                  <>
                    <span className={`pill ${w.allowedTargets.length ? "live" : "warn"}`}>{w.allowedTargets.length ? `${w.allowedTargets.length} target(s)` : "any target"}</span>{" "}
                    <span className="muted">
                      {w.remainingTxs} txs, {w.remainingBlocks} blocks left
                    </span>
                  </>
                ) : (
                  <span className="muted">closed</span>
                )}
              </span>
            </li>
          ))}
        </ul>
        <p className="muted">A window closes on its own after its blocks or transactions run out; only its own account can open one, with a hybrid signature.</p>
      </section>

      <Identities report={report} />
      <Audit report={report} />
      <DataControl hosted={hosted} />
    </div>
    </>
  );
}

function Identities({ report }: { report: Report }) {
  const ex = report.network.explorer;
  const roleOf = (evm: string) => report.accounts.find((a) => a.evm.toLowerCase() === evm.toLowerCase())?.role;
  return (
    <section className="card">
      <h2>Connected accounts and identities</h2>
      <div className="scroll-x">
        <table className="authz">
          <thead>
            <tr>
              <th>Account</th>
              <th>Address</th>
              <th>ML-DSA-87 key</th>
            </tr>
          </thead>
          <tbody>
            {report.accounts.map((a) => (
              <tr key={`${a.role}${a.evm}`}>
                <td>{a.role}</td>
                <td>
                  <AddressChip address={a.qor} explorer={ex} />
                </td>
                <td>{a.pqcRegistered === undefined ? <span className="muted">n/a</span> : a.pqcRegistered ? <span className="pill live">{a.pqcProven ? "registered, proven" : "registered"}</span> : <span className="pill bad">none</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3>AgentRegistry identities</h3>
      <div className="scroll-x">
        <table className="authz">
          <thead>
            <tr>
              <th>#</th>
              <th>Who</th>
              <th>Endpoint</th>
              <th>State</th>
            </tr>
          </thead>
          <tbody>
            {report.registry.identities.map((i) => (
              <tr key={i.agentId}>
                <td className="num">{i.agentId}</td>
                <td>
                  {roleOf(i.evmAddress) ?? "account"}{" "}
                  <AddressChip address={i.qorAddress} explorer={ex} />
                </td>
                <td className="muted">{i.endpoint || "none"}</td>
                <td>
                  {i.revoked ? <span className="pill bad">revoked</span> : i.keyMatches === false ? <span className="pill warn">key rotated</span> : <span className="pill live">active</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Audit({ report }: { report: Report }) {
  const events = report.gateway.events.slice().reverse();
  return (
    <section className="card sec-audit">
      <h2>Audit events</h2>
      <p className="muted">
        {report.gateway.reachable
          ? `From ${report.gateway.source}: ${Object.entries(report.gateway.counts)
              .filter(([, v]) => v > 0)
              .map(([k, v]) => `${v} ${k}`)
              .join(", ") || "no events yet"}.`
          : "No gateway audit stream reachable from the Sentinel (start the gateway locally to include it)."}{" "}
        Provider keys never appear here: the vault records which credential it released, never its value.
      </p>
      <ol className="log">
        {events.map((e) => (
          <li key={e.id} className={`ev ${e.kind}`}>
            <time>{new Date(e.at).toLocaleTimeString()}</time>
            <span className="kind">{e.kind}</span>
            <span className="msg">{e.message}</span>
          </li>
        ))}
      </ol>
      <h3>Rollup watchtower</h3>
      <p className="muted">{report.rollup.note}</p>
      {report.rollup.audits.length > 0 && (
        <ul className="kv">
          {report.rollup.audits.map((a) => (
            <li key={a.rollupId}>
              <span>{a.rollupId}</span>
              <span className="muted">{Object.entries(a.verdicts).map(([k, v]) => `${v} ${k}`).join(", ")}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const DATA: { what: string; where: string; remove: string }[] = [
  { what: "Task history and run logs", where: "apps/control/data/tasks.json on your machine (local). Online: this browser's localStorage only; the hosted API keeps none.", remove: "Delete the file, or use the button below for this browser." },
  { what: "Deliverables (deck, report)", where: "apps/agent/out/<task>/ locally. With sealed delivery: ciphertext sealed to your ML-KEM-1024 key on chain (DeliverableData) and in .deliverables/.", remove: "Delete the folders. On-chain ciphertext cannot be deleted; only your recovery phrase opens it." },
  { what: "Signed usage receipts", where: "apps/agent/.receipts/ (local). Their amounts, ids and result hashes are public on chain once settled.", remove: "Delete the folder. Settled receipts stay on chain (no prompt or result text, only hashes)." },
  { what: "Provider API keys", where: "The gateway's sealed vault (apps/gateway/.vault, ML-KEM-1024 + X25519), or its env file. Never in tasks, receipts or the chain.", remove: "pnpm vault remove <name>; rotate the key at the provider." },
  { what: "Gateway audit stream", where: "Gateway memory only (last 500 events); lost on restart.", remove: "Restart the gateway." },
  { what: "Qore Connect proposals and approvals", where: "apps/control/data/connect/ (local, owner-only files). Online: Vercel Blob, AES-256-GCM encrypted, only if BLOB_READ_WRITE_TOKEN is set.", remove: "Delete the folder or the blob store." },
  { what: "On chain (public, permanent)", where: "TaskEscrow budgets, charges and refunds; registry identities, manifests, grants; receipt commitments; sealed deliverable ciphertext.", remove: "Cannot be deleted. No prompt, credential or plaintext file is ever written there." },
  { what: "Access code", where: "This browser tab's sessionStorage (hosted console).", remove: "Close the tab, or the button below." },
];

function DataControl({ hosted }: { hosted: boolean }) {
  const [cleared, setCleared] = useState(false);
  const clear = () => {
    try {
      for (const k of Object.keys(localStorage)) if (k.startsWith("qorax.")) localStorage.removeItem(k);
      sessionStorage.removeItem("qorax.access");
    } catch {
      // storage blocked: nothing stored
    }
    setCleared(true);
  };
  return (
    <section className="card sec-wide">
      <h2>Your data: what is stored where</h2>
      <p className="muted">Blueprint 8.2: persisted artifacts, their retention and how to delete them.</p>
      <div className="scroll-x">
        <table className="authz datactl">
          <thead>
            <tr>
              <th>Data</th>
              <th>Where</th>
              <th>How to delete</th>
            </tr>
          </thead>
          <tbody>
            {DATA.map((d) => (
              <tr key={d.what}>
                <td>{d.what}</td>
                <td>{d.where}</td>
                <td>{d.remove}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="row actions">
        <span className="muted">{hosted ? "This browser keeps your hosted task history, deliverables and the access code." : "The local console keeps nothing in the browser except per-tab state."}</span>
        <Button variant="danger" onClick={clear} disabled={cleared}>
          {cleared ? "Cleared: reload the page" : "Clear this browser's Qorax data"}
        </Button>
      </div>
    </section>
  );
}
