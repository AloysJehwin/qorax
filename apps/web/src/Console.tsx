import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { accessCode, api, qor, qorFromWei, short, type SpreadsheetUpload as NewTaskSheet, type Status, type Task } from "./api.ts";
import { AgentGraph } from "./AgentGraph.tsx";
import { Deliverables } from "./Deliverable.tsx";
import { Market } from "./Market.tsx";
import { Developers } from "./Developers.tsx";
import { Security } from "./Security.tsx";
import { base64ToBlob, hostedTasks, saveFile } from "./hostedTasks.ts";
import { SpreadsheetField } from "./Spreadsheet.tsx";
import { PROOFS } from "./recorded.ts";
import { Studio } from "./Studio.tsx";

const qorBal = (b: string) => `${Number.parseFloat(b).toFixed(2)} QOR`;

type Tab = "new" | "mission" | "market" | "studio" | "wallet" | "proof" | "security" | "developers";

const EXAMPLE_GOAL =
  "Research the pricing of my competitors Notion, Asana and ClickUp, and prepare a short presentation recommending how to price our product.";

export function Console({ initial }: { initial: Status }) {
  const [status, setStatus] = useState<Status>(initial);
  const hosted = status.mode === "hosted";
  const [tab, setTab] = useState<Tab>("new");
  const [tasks, setTasks] = useState<Task[]>(() => (hosted ? hostedTasks.list() : []));
  const [selected, setSelected] = useState<string | undefined>();

  const refreshStatus = useCallback(() => api.status().then(setStatus).catch(() => {}), []);
  // Locally the control API keeps task history; online the browser does (hostedTasks).
  const refreshTasks = useCallback(
    () => (hosted ? Promise.resolve(setTasks(hostedTasks.list())) : api.tasks().then(setTasks).catch(() => {})),
    [hosted],
  );

  useEffect(() => {
    void refreshTasks();
    const unsubscribe = hosted ? hostedTasks.subscribe(() => setTasks(hostedTasks.list())) : undefined;
    const t = hosted ? undefined : setInterval(() => void refreshTasks(), 2000);
    const s = setInterval(() => void refreshStatus(), 15000);
    return () => {
      unsubscribe?.();
      if (t) clearInterval(t);
      clearInterval(s);
    };
  }, [hosted, refreshTasks, refreshStatus]);

  const active = tasks.find((t) => t.status === "funding" || t.status === "granting" || t.status === "running");
  const open = (id: string) => {
    setSelected(id);
    setTab("mission");
  };

  return (
    <div className="shell">
      <header>
        <h1>Qorax</h1>
        <p className="tag">Agents own permissions, not secrets.</p>
        <span className="status live">
          {status.network.chainId} · owner {qorBal(status.owner.balance)}
        </span>
      </header>

      <nav className="tabs" aria-label="Console sections">
        {(
          [
            ["new", "New task"],
            ["mission", `Mission Control${active ? " ●" : ""}`],
            ["market", "Explore"],
            ["wallet", "Wallet & limits"],
            ["proof", "Proof"],
            ["studio", "Studio"],
            ["security", "Security Center"],
            ["developers", "Developers"],
          ] as const
        ).map(([id, label]) => (
          <button key={id} className={tab === id ? "tab on" : "tab"} onClick={() => setTab(id)} aria-current={tab === id}>
            {label}
          </button>
        ))}
      </nav>

      {!status.gateway.online && (
        <p className="banner bad">The gateway is offline at {status.gateway.url}. Start it with <code>pnpm gateway</code> to run tasks.</p>
      )}
      {hosted && (
        <div className="banner hosted">
          <span>
            Hosted demo on QoreChain testnet. The owner, gateway and agent run in one Vercel function here, each signing with its own keys;
            the local version runs them as separate processes.
          </span>
          {status.accessRequired && <AccessCodeField />}
        </div>
      )}

      {tab === "new" && <NewTask status={status} busy={Boolean(active)} hosted={hosted} onStarted={(id) => (void refreshTasks(), open(id))} />}
      {tab === "mission" && (
        <Mission tasks={tasks} selected={selected ?? tasks[0]?.id} hosted={hosted} onSelect={setSelected} onChange={refreshTasks} />
      )}
      {tab === "market" && <Market />}
      {tab === "wallet" && <Wallet status={status} onChange={refreshStatus} />}
      {tab === "proof" && <ProofView status={status} tasks={tasks} />}
      {tab === "studio" && <Studio hosted={hosted} tasks={tasks} />}
      {tab === "security" && <Security status={status} hosted={hosted} onChange={refreshStatus} />}
      {tab === "developers" && <Developers status={status} hosted={hosted} />}
    </div>
  );
}

/** The hosted console's access code: asked once, kept for this browser session. */
function AccessCodeField() {
  const [saved, setSaved] = useState(() => Boolean(accessCode.get()));
  const [value, setValue] = useState("");
  if (saved) {
    return (
      <button className="secondary small" onClick={() => setSaved(false)}>
        Access code set · change
      </button>
    );
  }
  return (
    <form
      className="access"
      onSubmit={(e) => {
        e.preventDefault();
        accessCode.set(value.trim());
        setSaved(Boolean(value.trim()));
      }}
    >
      <label>
        <span className="sr-only">Access code</span>
        <input type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Access code to run tasks" autoComplete="off" />
      </label>
      <button className="primary small" type="submit">
        Save
      </button>
    </form>
  );
}

/* ---------------------------------- New task ---------------------------------- */

function NewTask({ status, busy, hosted, onStarted }: { status: Status; busy: boolean; hosted: boolean; onStarted: (id: string) => void }) {
  const caps = status.gateway.capabilities;
  const [goal, setGoal] = useState(EXAMPLE_GOAL);
  const [competitors, setCompetitors] = useState("");
  const [sheet, setSheet] = useState<NewTaskSheet>();
  const [chosen, setChosen] = useState<string[]>(() => caps.filter((c) => c.id !== "model.claude" || status.gateway.model).map((c) => c.id));
  const [budget, setBudget] = useState("3");
  const [perCall, setPerCall] = useState("1");
  const [hours, setHours] = useState(1);
  const [maxCalls, setMaxCalls] = useState(10);
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);

  const oneEach = caps.filter((c) => chosen.includes(c.id)).reduce((s, c) => s + Number(c.priceUqor) / 1e6, 0);
  const ownerReady = status.owner.pqcKey === "registered";
  const canStart = status.gateway.online && ownerReady && !busy && !sending && chosen.length > 0;

  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(undefined);
    setSending(true);
    let startedId = "";
    try {
      const names = competitors.split(",").map((s) => s.trim()).filter(Boolean);
      const input = {
        goal,
        capabilities: chosen,
        budgetQor: budget,
        perCallQor: perCall,
        hours,
        maxCalls,
        ...(names.length ? { competitors: names } : {}),
        ...(sheet ? { spreadsheet: { name: sheet.name, base64: sheet.base64 } } : {}),
      };
      if (hosted) {
        // The run happens inside this request; follow it as it streams.
        await api.streamTask(input, (ev) => {
          if (ev.type === "task") {
            startedId = ev.task.id;
            hostedTasks.apply(startedId, ev);
            onStarted(startedId);
          } else if (startedId) {
            hostedTasks.apply(startedId, ev);
          }
        });
      } else {
        const { id } = await api.createTask(input);
        onStarted(id);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Once a hosted run has started, its errors belong on the task, not on this form.
      if (startedId) hostedTasks.apply(startedId, { type: "patch", patch: { status: "failed", error: `connection lost: ${message}` } });
      else setError(message);
    } finally {
      setSending(false);
    }
  }

  return (
    <main>
      <form className="card form" onSubmit={submit}>
        <h2>What should the agent do?</h2>
        <label className="field">
          <span>Goal</span>
          <textarea value={goal} onChange={(e) => setGoal(e.target.value)} rows={4} required minLength={10} maxLength={2000} />
        </label>
        <label className="field">
          <span>Competitors (optional, comma separated)</span>
          <input value={competitors} onChange={(e) => setCompetitors(e.target.value)} placeholder="Notion, Asana, ClickUp" />
        </label>
        <SpreadsheetField value={sheet} onChange={(s) => (setSheet(s), s && caps.some((c) => c.id === "data.analyze") && setChosen((c) => (c.includes("data.analyze") ? c : [...c, "data.analyze"])))} />

        <fieldset className="field">
          <legend>Services the agent may use</legend>
          {caps.map((c) => {
            const off = c.id === "model.claude" && !status.gateway.model;
            return (
              <label key={c.id} className={`service${off ? " off" : ""}`}>
                <input type="checkbox" aria-label={c.title} checked={chosen.includes(c.id)} onChange={() => toggle(c.id)} disabled={off} />
                <span className="svc">
                  <strong>{c.title}</strong>
                  <span className="muted">{off ? "Add ANTHROPIC_API_KEY to the gateway to enable; the agent uses its scripted plan" : c.description}</span>
                </span>
                <span className="price">{qor(c.priceUqor)}</span>
              </label>
            );
          })}
        </fieldset>

        <div className="grid4">
          <label className="field">
            <span>Budget (QOR)</span>
            <input type="number" min="0.1" max="25" step="0.1" value={budget} onChange={(e) => setBudget(e.target.value)} required />
          </label>
          <label className="field">
            <span>Max per call</span>
            <input type="number" min="0.05" step="0.05" value={perCall} onChange={(e) => setPerCall(e.target.value)} required />
          </label>
          <label className="field">
            <span>Expires after</span>
            <select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
              {[0.5, 1, 2, 6, 24].map((h) => (
                <option key={h} value={h}>
                  {h < 1 ? "30 minutes" : `${h} hour${h > 1 ? "s" : ""}`}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Max calls</span>
            <input type="number" min="1" max="50" value={maxCalls} onChange={(e) => setMaxCalls(Number(e.target.value))} required />
          </label>
        </div>
        <p className="muted">
          One call to each chosen service costs {oneEach.toFixed(2)} QOR. Whatever the agent does not spend comes back to you when you close the task.
        </p>

        {!ownerReady && <p className="banner bad">Register your post-quantum key first (Wallet & limits).</p>}
        {busy && <p className="banner">A task is running. You can start the next one when it finishes.</p>}
        {error && <p className="banner bad">{error}</p>}
        <button className="primary" type="submit" disabled={!canStart}>
          {sending ? "Starting..." : `Approve and deposit ${budget} QOR`}
        </button>
      </form>

      <section className="card permissions">
        <h2>Permission card</h2>
        <p className="muted">What you are approving. Each line is enforced outside the model.</p>
        <h3>Allowed</h3>
        <ul>
          {caps
            .filter((c) => chosen.includes(c.id))
            .map((c) => (
              <li key={c.id}>
                <span>{c.title}</span>
                <span className="enforcer">gateway grant</span>
              </li>
            ))}
          <li>
            <span>
              Spend up to {budget} QOR, at most {perCall} QOR per call
            </span>
            <span className="enforcer">TaskEscrow + ML-DSA-87 receipts</span>
          </li>
          <li>
            <span>At most {maxCalls} tool calls</span>
            <span className="enforcer">gateway grant</span>
          </li>
          <li>
            <span>Pay only the approved provider {short(status.provider)}</span>
            <span className="enforcer">TaskEscrow allowlist</span>
          </li>
          <li>
            <span>Reach only TaskEscrow and PolicyManager on chain</span>
            <span className="enforcer">agent's scoped EVM window</span>
          </li>
        </ul>
        <h3>Not allowed</h3>
        <ul className="denied">
          <li>Read raw API keys or your recovery phrase</li>
          <li>Use any service you did not tick</li>
          <li>Act after {hours < 1 ? "30 minutes" : `${hours} hour${hours > 1 ? "s" : ""}`}</li>
          <li>Give itself or its sub-agents more than you granted</li>
        </ul>
        <h3>When you approve</h3>
        <ol className="how">
          <li>Your wallet opens a window that can only reach TaskEscrow and PolicyManager, capped at the budget plus fees.</li>
          <li>The budget is deposited in TaskEscrow on chain.</li>
          <li>Your grant is recorded in PolicyManager on chain and sent to the gateway, signed with your ML-DSA-87 key.</li>
          <li>The agent runs as its own process, with only its own keys.</li>
          <li>Each paid call settles on chain only if pqcVerify accepts the gateway's receipt.</li>
        </ol>
      </section>
    </main>
  );
}

/* -------------------------------- Mission Control ------------------------------ */

const STAGES: { label: string; done: (t: Task) => boolean }[] = [
  { label: "Funded", done: (t) => Boolean(t.fundUrl) },
  { label: "Granted", done: (t) => t.steps.some((s) => s.kind === "grant") },
  { label: "Agent working", done: (t) => t.steps.some((s) => s.kind === "tool" || s.kind === "model" || s.kind === "settling") },
  { label: "Paid on chain", done: (t) => t.settlements.some((s) => s.txHash) },
  { label: "Delivered", done: (t) => Boolean(t.deliverables) },
];

function Mission({
  tasks,
  selected,
  hosted,
  onSelect,
  onChange,
}: {
  tasks: Task[];
  selected?: string;
  hosted: boolean;
  onSelect: (id: string) => void;
  onChange: () => void;
}) {
  const task = tasks.find((t) => t.id === selected);
  if (tasks.length === 0) return <section className="card empty">No tasks yet. Start one from New task.</section>;
  return (
    <main className="mission">
      <section className="card list">
        <h2>Tasks</h2>
        <ul>
          {tasks.map((t) => (
            <li key={t.id}>
              <button className={t.id === selected ? "task on" : "task"} onClick={() => onSelect(t.id)}>
                <span className={`badge ${t.status}`}>{t.status}</span>
                <span className="goal">{t.goal}</span>
                <span className="muted">{new Date(t.createdAt).toLocaleString()}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
      {task ? <TaskDetail task={task} hosted={hosted} onChange={onChange} /> : <section className="card">Select a task.</section>}
    </main>
  );
}

function TaskDetail({ task, hosted, onChange }: { task: Task; hosted: boolean; onChange: () => void }) {
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string>();
  const spent = task.settlements.filter((s) => s.txHash).reduce((sum, s) => sum + qorFromWei(s.amountWei), 0);
  const budget = Number(task.budgetQor);
  const canClose = Boolean(task.fundUrl) && (task.status === "done" || task.status === "failed");
  // Online, the deck and report arrived in the task's stream and live in this browser.
  const files = hosted ? hostedTasks.files(task.id) : undefined;
  const name = (f: string) => `qorax-${task.id.slice(2, 10)}-${f}`;

  async function close() {
    setClosing(true);
    setError(undefined);
    try {
      const r = await api.closeTask(task.id);
      if (hosted) hostedTasks.closed(task.id, r.url);
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setClosing(false);
    }
  }

  return (
    <section className="card detail">
      <div className="row">
        <h2>{task.deliverables?.deckTitle ?? "Task"}</h2>
        <span className={`badge ${task.status}`}>{task.status}</span>
      </div>
      <p className="goaltext">{task.goal}</p>

      <ol className="stages">
        {STAGES.map((s) => (
          <li key={s.label} className={s.done(task) ? "done" : ""}>
            {s.label}
          </li>
        ))}
      </ol>

      <div className="budget">
        <div className="row">
          <span>
            Spent {spent.toFixed(2)} of {budget} QOR
          </span>
          <span className="muted">max {task.perCallQor} QOR per call</span>
        </div>
        <div className="bar">
          <span style={{ width: `${Math.min(100, (spent / budget) * 100)}%` }} />
        </div>
      </div>

      {task.deliverables && (
        <div className="downloads">
          {hosted ? (
            files ? (
              <>
                <button
                  className="primary"
                  onClick={() =>
                    saveFile(name("presentation.pptx"), base64ToBlob(files.pptxBase64, "application/vnd.openxmlformats-officedocument.presentationml.presentation"))
                  }
                >
                  Download presentation
                </button>
                <button className="secondary" onClick={() => saveFile(name("report.md"), new Blob([files.report], { type: "text/markdown" }))}>
                  Download report
                </button>
              </>
            ) : task.anchored?.length ? null : (
              <span className="muted">The files were delivered to the browser that ran this task.</span>
            )
          ) : (
            <>
              <a className="primary" href={api.fileUrl(task.id, "presentation.pptx")}>
                Download presentation
              </a>
              <a className="secondary" href={api.fileUrl(task.id, "report.md")}>
                Download report
              </a>
            </>
          )}
          <span className="muted">
            {task.deliverables.slides} content slides · {task.deliverables.mode === "claude" ? "planned by Claude" : "scripted plan"}
          </span>
        </div>
      )}

      {task.anchored?.length ? <Deliverables tokens={task.anchored} hosted={hosted} /> : null}
      {task.team ? <AgentGraph team={task.team} /> : null}

      {task.error && <p className="banner bad">{task.error}</p>}
      {error && <p className="banner bad">{error}</p>}

      <h3>Activity</h3>
      <ol className="log">
        {task.steps
          .slice()
          .reverse()
          .map((s, i) => (
            <li key={i} className={`ev ${s.kind}`}>
              <time>{new Date(s.at).toLocaleTimeString()}</time>
              <span className="kind">{s.kind}</span>
              <span className="msg">
                {s.message}
                {s.url && (
                  <>
                    {" "}
                    <a href={s.url} target="_blank" rel="noreferrer">
                      tx ↗
                    </a>
                  </>
                )}
              </span>
            </li>
          ))}
      </ol>

      <div className="row actions">
        <span className="muted">Task {short(task.id, 8)}</span>
        {task.status === "closed" ? (
          <a href={task.closeUrl} target="_blank" rel="noreferrer">
            Refunded ↗
          </a>
        ) : (
          <button className="secondary" onClick={close} disabled={!canClose || closing}>
            {closing ? "Refunding..." : "Close and refund the rest"}
          </button>
        )}
      </div>
    </section>
  );
}

/* --------------------------------- Wallet & limits ------------------------------ */

function Wallet({ status, onChange }: { status: Status; onChange: () => void }) {
  const explorer = status.network.explorer;
  const [msg, setMsg] = useState<{ text: string; url?: string; bad?: boolean }>();
  const [working, setWorking] = useState<string>();
  const [perTx, setPerTx] = useState("1");
  const [daily, setDaily] = useState("3");
  const [hours, setHours] = useState(24);

  async function act(label: string, fn: () => Promise<{ message?: string; url?: string }>) {
    setWorking(label);
    setMsg(undefined);
    try {
      const r = await fn();
      setMsg({ text: r.message ?? `${label}: done`, url: r.url });
      onChange();
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), bad: true });
    } finally {
      setWorking(undefined);
    }
  }

  const rows = [
    { who: "owner" as const, name: "You (owner)", a: status.owner, key: status.owner.pqcKey, note: `window ${status.owner.window.live ? "live" : "closed"}` },
    status.agent && {
      who: "agent" as const,
      name: "Agent",
      a: status.agent,
      key: status.agent.pqcKey,
      note: status.agent.window.live ? `window live, ${status.agent.window.remainingTxs} txs, escrow only` : "window opens per run",
    },
    status.gateway.cosmos && {
      who: "gateway" as const,
      name: "Gateway",
      a: { cosmos: status.gateway.cosmos, balance: status.gateway.balance, evm: "" },
      key: "",
      note: status.gateway.model ? "Claude enabled" : "Claude off (no API key)",
    },
  ].filter(Boolean) as { who: "owner" | "agent" | "gateway"; name: string; a: { cosmos: string; balance: string }; key: string; note: string }[];

  return (
    <main className="wallet">
      <section className="card">
        <h2>Accounts</h2>
        <table className="accounts">
          <thead>
            <tr>
              <th>Account</th>
              <th>Address</th>
              <th>Balance</th>
              <th>ML-DSA-87 key</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.who}>
                <td>{r.name}</td>
                <td>
                  <a href={`${explorer}/address/${r.a.cosmos}`} target="_blank" rel="noreferrer">
                    {short(r.a.cosmos, 8)}
                  </a>
                </td>
                <td>{qorBal(r.a.balance)}</td>
                <td>
                  {r.key === "registered" || r.who === "gateway" ? (
                    <span className="okmark">{r.who === "gateway" ? "signs receipts" : "registered"}</span>
                  ) : (
                    <button className="secondary small" disabled={Boolean(working)} onClick={() => act(`Register ${r.who}`, () => api.register(r.who))}>
                      Register
                    </button>
                  )}
                </td>
                <td className="muted">{r.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <h3>Contracts</h3>
        <ul className="kv">
          <li>
            <span>TaskEscrow</span>
            <a href={`${explorer}/address/${status.escrow}`} target="_blank" rel="noreferrer">
              {short(status.escrow, 8)}
            </a>
          </li>
          <li>
            <span>Approved provider</span>
            <span>{short(status.provider, 8)}</span>
          </li>
          <li>
            <span>Gateway</span>
            <span>{status.gateway.online ? `online at ${status.gateway.url}` : "offline"}</span>
          </li>
        </ul>
      </section>

      <section className="card">
        <h2>Agent spending limits</h2>
        <p className="muted">
          The agent can pay from your account only inside these limits. The chain enforces them on every payment, not the agent.
        </p>
        {status.limits && !status.limits.revoked ? (
          <ul className="kv">
            <li>
              <span>Per payment</span>
              <span>{status.limits.perTx}</span>
            </li>
            <li>
              <span>Per day</span>
              <span>{status.limits.daily}</span>
            </li>
            <li>
              <span>May</span>
              <span>{status.limits.permissions.join(", ")}</span>
            </li>
            <li>
              <span>Expires</span>
              <span>{new Date(status.limits.expires).toLocaleString()}</span>
            </li>
            <li>
              <span>Payments made</span>
              <span>{status.limits.paymentsMade}</span>
            </li>
          </ul>
        ) : (
          <p className="banner">{status.limits?.revoked ? "The agent's key is revoked." : "No spending limits set: the agent cannot pay from your account."}</p>
        )}
        <form
          className="grid3"
          onSubmit={(e) => {
            e.preventDefault();
            void act("Limits saved", () => api.setLimits({ perTxQor: perTx, dailyQor: daily, hours }).then((r) => ({ ...r, message: "Limits saved on chain" })));
          }}
        >
          <label className="field">
            <span>Per payment (QOR)</span>
            <input type="number" min="0.01" step="0.01" value={perTx} onChange={(e) => setPerTx(e.target.value)} />
          </label>
          <label className="field">
            <span>Per day (QOR)</span>
            <input type="number" min="0.01" step="0.01" value={daily} onChange={(e) => setDaily(e.target.value)} />
          </label>
          <label className="field">
            <span>Valid for (hours)</span>
            <input type="number" min="1" max="720" value={hours} onChange={(e) => setHours(Number(e.target.value))} />
          </label>
          <div className="row actions">
            <button className="primary" type="submit" disabled={Boolean(working)}>
              {working === "Limits saved" ? "Saving..." : "Save limits on chain"}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={Boolean(working) || !status.limits || status.limits.revoked}
              onClick={() => act("Revoked", () => api.revokeLimits().then((r) => ({ ...r, message: "Agent key revoked" })))}
            >
              Revoke now
            </button>
          </div>
        </form>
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
    </main>
  );
}

/* ------------------------------------- Proof ------------------------------------ */

function ProofView({ status, tasks }: { status: Status; tasks: Task[] }) {
  const links = useMemo(
    () =>
      tasks.flatMap((t) =>
        [
          t.fundUrl && { label: "Budget deposited", url: t.fundUrl, task: t },
          ...t.settlements.filter((s) => s.url).map((s) => ({ label: `${s.capability} settled (pqcVerify)`, url: s.url!, task: t })),
          t.closeUrl && { label: "Refunded", url: t.closeUrl, task: t },
        ].filter(Boolean),
      ) as { label: string; url: string; task: Task }[],
    [tasks],
  );
  return (
    <main>
      <section className="card">
        <h2>Your tasks on chain</h2>
        {links.length === 0 && <p className="muted">Run a task to see its transactions here.</p>}
        <ul className="kv">
          {links.map((l, i) => (
            <li key={i}>
              <span>
                {l.label} <span className="muted">· task {short(l.task.id, 4)}</span>
              </span>
              <a href={l.url} target="_blank" rel="noreferrer">
                open ↗
              </a>
            </li>
          ))}
        </ul>
      </section>
      <section className="card">
        <h2>Setup on {status.network.chainId}</h2>
        <ul className="kv">
          {PROOFS.map((p) => (
            <li key={p.label}>
              <span>
                {p.label} <span className="muted">· {p.detail}</span>
              </span>
              <a href={p.link} target="_blank" rel="noreferrer">
                open ↗
              </a>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
