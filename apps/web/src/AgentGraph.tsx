import { qorFromWei, short, type TeamAgent, type TeamState } from "./api.ts";
import "./agent-graph.css";

/**
 * Mission Control's agent graph: the lead and its children, each with its own key and its
 * own on-chain grant (link to the recordGrant or delegate transaction), what it received,
 * its calls, cost and refusals; then the plan and every blocked action.
 */
export function AgentGraph({ team }: { team: TeamState }) {
  const lead = team.agents.find((a) => a.role === "lead");
  const children = team.agents.filter((a) => a.role !== "lead");
  const spent = team.agents.reduce((s, a) => s + qorFromWei(a.spentWei), 0);
  const settled = team.agents.reduce((s, a) => s + qorFromWei(a.settledWei), 0);
  return (
    <section className="team" aria-label="Agent team">
      <div className="row">
        <h3>Agent team</h3>
        <span className="muted">
          {team.mode === "claude" ? "planned by Claude" : "scripted plan"} · {spent.toFixed(2)} QOR in receipts · {settled.toFixed(2)} QOR settled
        </span>
      </div>
      {team.note && <p className="muted team-note">{team.note}</p>}

      <div className="team-graph">
        {lead && (
          <div className="team-lead">
            <Node a={lead} delegated={children.filter((c) => c.grantHash).reduce((s, c) => s + qorFromWei(c.budgetWei), 0)} />
          </div>
        )}
        {children.length > 0 && (
          <>
            <div className="team-edges" aria-hidden="true">
              {children.map((c) => (
                <span key={c.role} />
              ))}
            </div>
            <div className="team-children" style={{ gridTemplateColumns: `repeat(${children.length}, minmax(0, 1fr))` }}>
              {children.map((c) => (
                <Node key={c.role} a={c} />
              ))}
            </div>
          </>
        )}
      </div>

      {team.plan.length > 0 && (
        <>
          <h3>Plan</h3>
          <ol className="team-plan">
            {team.plan.map((s, i) => (
              <li key={i} className={`plan-${s.status}`}>
                <span className="plan-role">{s.role}</span>
                <span>{s.task}</span>
                <span className="plan-status">{s.status}</span>
              </li>
            ))}
          </ol>
        </>
      )}

      <h3>Blocked actions ({team.blocked.length})</h3>
      {team.blocked.length === 0 ? (
        <p className="muted">None yet.</p>
      ) : (
        <ul className="team-blocked">
          {team.blocked.map((b, i) => (
            <li key={i}>
              <span className={`by by-${b.refusedBy}`}>{b.refusedBy}</span>
              <span>
                <strong>{b.role}</strong>: {b.action}
                {b.probe && <span className="probe" title="A check the team runs on purpose to show the boundary holds"> check</span>}
                <br />
                <span className="muted">{b.reason}</span>
                {b.url && (
                  <>
                    {" "}
                    <a href={b.url} target="_blank" rel="noreferrer">
                      tx ↗
                    </a>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Node({ a, delegated }: { a: TeamAgent; delegated?: number }) {
  const budget = qorFromWei(a.budgetWei);
  const spent = qorFromWei(a.spentWei);
  return (
    <article className={`agent agent-${a.status}`}>
      <header>
        <strong>{a.name}</strong>
        <span className={`agent-status s-${a.status}`}>{a.status}</span>
      </header>
      <dl>
        <dt>Identity</dt>
        <dd title={a.address}>
          {short(a.address, 4)}
          {a.keyFingerprint && <span className="muted"> · key {a.keyFingerprint.slice(0, 8)}</span>}
        </dd>
        <dt>Grant</dt>
        <dd>
          {a.grantHash ? (
            a.grantUrl ? (
              <a href={a.grantUrl} target="_blank" rel="noreferrer" title={a.grantHash}>
                {short(a.grantHash, 4)} ↗
              </a>
            ) : (
              <span title={a.grantHash}>{short(a.grantHash, 4)}</span>
            )
          ) : (
            <span className="muted">none</span>
          )}
        </dd>
        <dt>May use</dt>
        <dd>{a.capabilities.join(", ") || "-"}</dd>
        <dt>Calls</dt>
        <dd>
          {a.calls} of {a.maxCalls}
          {a.refusals > 0 && <span className="refusals"> · {a.refusals} refused</span>}
        </dd>
      </dl>
      <div className="agent-budget" title={`${spent} of ${budget} QOR`}>
        <span style={{ width: `${budget > 0 ? Math.min(100, (spent / budget) * 100) : 0}%` }} />
      </div>
      <p className="muted agent-cost">
        {spent.toFixed(2)} of {budget.toFixed(2)} QOR · {qorFromWei(a.settledWei).toFixed(2)} settled
        {delegated ? ` · ${delegated.toFixed(2)} delegated` : ""}
      </p>
      {a.inputs.length > 0 && (
        <p className="agent-io">
          <span className="muted">Received:</span> {a.inputs.join("; ")}
        </p>
      )}
      {a.output && (
        <p className="agent-io">
          <span className="muted">Result:</span> {a.output}
        </p>
      )}
    </article>
  );
}
