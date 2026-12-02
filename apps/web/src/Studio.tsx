import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { Task } from "./api.ts";
import { short } from "./api.ts";
import { AddressChip, PageHeader, Pill } from "./ui/index.ts";
import { FactoryFlow, QUARANTINE_CHECK, deriveFlow, focusNode, type FlowNodeId } from "./FactoryFlow.tsx";
import {
  FactoryApiError,
  localProposals,
  studioApi,
  type Check,
  type FactoryStatus,
  type Match,
  type Proposal,
  type PublishedCapability,
  type View,
} from "./studioApi.ts";

/**
 * Studio: the Agent Factory (blueprint 12). Describe a need; the factory looks for an
 * existing capability, otherwise generates a pure-compute tool, checks it and tests it in a
 * quarantine sandbox. You review it; on approval the provider signs the manifest with
 * ML-DSA-87 and it is published in CapabilityRegistry, paying you per call. Completed tasks
 * can be compiled into reusable workflow skills the same way.
 */

const EXAMPLE_NEED = "Compare the subscription prices we found per seat and per year, and tell me the cheapest and the spread.";
const EXPLORER = "https://explore.qore.network";

const GENERATOR_LABEL: Record<string, string> = {
  template: "Template-generated",
  claude: "Written by Claude",
  revision: "Revision (edited code)",
  "workflow-compiler": "Compiled from a task",
};

export function Studio({ hosted, tasks }: { hosted: boolean; tasks: Task[] }) {
  const [status, setStatus] = useState<FactoryStatus>();
  const [statusError, setStatusError] = useState<string>();
  const [views, setViews] = useState<View[]>(() => (hosted ? localProposals.list() : []));
  const [selected, setSelected] = useState<string>();
  const [published, setPublished] = useState<PublishedCapability[]>();
  const [publishedError, setPublishedError] = useState<string>();

  const refreshProposals = useCallback(async () => {
    if (hosted) return setViews(localProposals.list());
    const r = await studioApi.proposals().catch(() => undefined);
    if (r) setViews((old) => r.proposals.map((p) => ({ record: p, token: old.find((v) => v.record.id === p.id)?.token ?? "" })));
  }, [hosted]);

  const refreshPublished = useCallback(async () => {
    try {
      setPublished((await studioApi.published()).capabilities);
      setPublishedError(undefined);
    } catch (e) {
      setPublishedError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    studioApi
      .status()
      .then((s) => (setStatus(s), setStatusError(undefined)))
      .catch((e: unknown) => setStatusError(e instanceof Error ? e.message : String(e)));
    void refreshProposals();
    void refreshPublished();
  }, [refreshProposals, refreshPublished]);

  const upsert = (v: View) => {
    setViews((old) => (hosted ? localProposals.save(v) : [v, ...old.filter((x) => x.record.id !== v.record.id)]));
    setSelected(v.record.id);
  };

  const current = views.find((v) => v.record.id === (selected ?? views[0]?.record.id));

  return (
    <div className="studio">
      <PageHeader eyebrow="Guard · Agent Studio" title="Agent Studio" meta={status ? <Pill tone={status.sandbox ? "ok" : "bad"} dot>{status.sandbox ? "sandbox ready" : "no sandbox"}</Pill> : undefined}>
        Ask for a tool your agents need, in plain words. Studio first looks for one that already exists. If none fits, it builds one and tests it in a sealed
        sandbox with no internet and no secrets, and you can follow every step below. Once you approve, it is signed and published on chain, and every agent that
        uses it pays you.
      </PageHeader>
      <section className="studio-head">
        {statusError && <p className="banner bad">{statusError}</p>}
        {status && (
          <ul className="chips" aria-label="Factory status">
            <li className={status.generator === "claude" ? "chip ok" : "chip warn"} title="Who writes the code">
              {status.generator === "claude" ? "Generator: Claude via the gateway" : "Generator: built-in templates (no model key on the gateway)"}
            </li>
            <li className={status.sandbox ? "chip ok" : "chip bad"} title="Where tests run">
              {status.sandbox ? "Quarantine sandbox ready" : "No isolated sandbox: nothing can be tested or approved here"}
            </li>
            <li className="chip">{status.stateless ? "Proposals kept in this browser (sealed tokens)" : "Proposals kept by the control API"}</li>
            <li>
              <AddressChip address={status.provider} label="provider" />
            </li>
            <li>
              <AddressChip address={status.creator} label="paid to you" />
            </li>
          </ul>
        )}
      </section>

      <div className="studio-grid">
        <div className="studio-left">
          <NewTool onProposed={upsert} />
          <TaskToSkill tasks={tasks} hosted={hosted} onProposed={upsert} />
          <section className="card">
            <div className="row">
              <h2>Review queue</h2>
              {!hosted && (
                <button className="secondary small" onClick={() => void refreshProposals()}>
                  Refresh
                </button>
              )}
            </div>
            {views.length === 0 ? (
              <p className="muted">Nothing proposed yet.</p>
            ) : (
              <ul className="queue">
                {views.map((v) => (
                  <li key={v.record.id}>
                    <button
                      className={v.record.id === current?.record.id ? "task on" : "task"}
                      onClick={() => setSelected(v.record.id)}
                      aria-label={`${v.record.bundle.capabilityId}@${v.record.bundle.version}, ${v.record.status.replace("-", " ")}`}
                      aria-current={v.record.id === current?.record.id}
                    >
                      <span className={`badge ${v.record.status}`}>{v.record.status.replace("-", " ")}</span>
                      <span className="goal">
                        <strong>
                          {v.record.bundle.capabilityId}@{v.record.bundle.version}
                        </strong>
                      </span>
                      <span className="muted">{GENERATOR_LABEL[v.record.bundle.generator.kind] ?? v.record.bundle.generator.kind}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <div className="studio-right">
          {current ? (
            <ProposalDetail key={current.record.id + current.record.status} view={current} status={status} onChange={upsert} onPublished={() => void refreshPublished()} />
          ) : (
            <IdlePipeline status={status} />
          )}
        </div>
      </div>

      <Published caps={published} error={publishedError} status={status} onChange={() => void refreshPublished()} />
    </div>
  );
}

/* --------------------------------- new tool --------------------------------- */

function NewTool({ onProposed }: { onProposed: (v: View) => void }) {
  const [need, setNeed] = useState(EXAMPLE_NEED);
  const [matches, setMatches] = useState<{ list: Match[]; fits?: Match }>();
  const [busy, setBusy] = useState<"search" | "generate">();
  const [error, setError] = useState<string>();

  async function search() {
    setBusy("search");
    setError(undefined);
    try {
      const r = await studioApi.search(need);
      setMatches({ list: r.matches, ...(r.fits ? { fits: r.fits } : {}) });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(undefined);
    }
  }

  async function generate(e?: FormEvent, force = false) {
    e?.preventDefault();
    setBusy("generate");
    setError(undefined);
    try {
      onProposed(await studioApi.propose(need, force));
      setMatches(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      if (err instanceof FactoryApiError && /already fits/.test(err.message)) void search();
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <form className="card form" onSubmit={(e) => void generate(e)}>
      <h2>New tool</h2>
      <label className="field">
        <span>What do you need?</span>
        <textarea rows={3} value={need} onChange={(e) => setNeed(e.target.value)} minLength={8} maxLength={2000} required />
      </label>
      <p className="muted">For now Studio builds tools that only compute: no internet access, no secrets, nothing outside their own inputs.</p>
      <div className="row actions">
        <button type="button" className="secondary" onClick={() => void search()} disabled={Boolean(busy)}>
          {busy === "search" ? "Searching..." : "Search the registry"}
        </button>
        <button className="primary" type="submit" disabled={Boolean(busy)}>
          {busy === "generate" ? "Generating and testing..." : "Generate and test"}
        </button>
      </div>
      {error && <p className="banner bad">{error}</p>}
      {matches && (
        <div className="matches">
          <h3>Already in the registry</h3>
          {matches.list.length === 0 ? (
            <p className="muted">Nothing close. Generate a new tool.</p>
          ) : (
            <ul className="kv">
              {matches.list.map((m) => (
                <li key={m.capabilityId}>
                  <span>
                    <strong>{m.capabilityId}</strong>@{m.version} <span className="muted">{m.title !== m.capabilityId ? m.title : ""}</span>
                  </span>
                  <span className={m.score >= 0.6 ? "okmark" : "muted"}>{Math.round(m.score * 100)}% match</span>
                </li>
              ))}
            </ul>
          )}
          {matches.fits && (
            <p className="muted note">
              {matches.fits.capabilityId} already fits. Use it, or{" "}
              <button type="button" className="secondary small" onClick={() => void generate(undefined, true)}>
                generate a new tool anyway
              </button>
            </p>
          )}
        </div>
      )}
    </form>
  );
}

/* ------------------------------- task to skill ------------------------------ */

function TaskToSkill({ tasks, hosted, onProposed }: { tasks: Task[]; hosted: boolean; onProposed: (v: View) => void }) {
  const done = tasks.filter((t) => t.status === "done" || (t.status === "closed" && t.settlements.length > 0));
  const [taskId, setTaskId] = useState(done[0]?.id ?? "");
  const [skillId, setSkillId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const chosen = done.find((t) => t.id === taskId) ?? done[0];

  async function compile(e: FormEvent) {
    e.preventDefault();
    if (!chosen) return;
    setBusy(true);
    setError(undefined);
    try {
      const { id, goal, capabilities, competitors, maxCalls, status, steps, settlements } = chosen;
      // Locally the control API reads its own record; online the browser holds the task.
      const body = hosted ? { task: { goal, capabilities, competitors, maxCalls, status, steps, settlements } } : { taskId: id };
      onProposed(await studioApi.skill({ ...body, ...(skillId.trim() ? { capabilityId: skillId.trim() } : {}) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card form" onSubmit={(e) => void compile(e)}>
      <h2>Turn a task into a skill</h2>
      <p className="muted">
        A completed task becomes a reusable workflow: parameters instead of your inputs, fixed steps pinned to capability versions, typed outputs. Names, emails, links,
        amounts and file names are taken out before anything is shared.
      </p>
      {done.length === 0 ? (
        <p className="muted">No completed task yet. Approve a data budget on New mandate first.</p>
      ) : (
        <>
          <label className="field">
            <span>Completed task</span>
            <select value={chosen?.id} onChange={(e) => setTaskId(e.target.value)}>
              {done.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.goal.slice(0, 80)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Skill id (optional)</span>
            <input value={skillId} onChange={(e) => setSkillId(e.target.value)} placeholder="skill.competitor-pricing-deck" pattern="skill\.[a-z0-9][a-z0-9-]{2,46}" />
          </label>
          <button className="primary" type="submit" disabled={busy}>
            {busy ? "Compiling..." : "Compile skill"}
          </button>
        </>
      )}
      {error && <p className="banner bad">{error}</p>}
    </form>
  );
}

/* ------------------------------ proposal detail ----------------------------- */

type BundleTab = "code" | "schemas" | "docs";

/** The pipeline before anything is proposed: every stage, what it does and who enforces it. */
function IdlePipeline({ status }: { status?: FactoryStatus }) {
  const flow = deriveFlow("tool", undefined, status);
  const [node, setNode] = useState<FlowNodeId>("quarantine");
  const n = flow.nodes.find((x) => x.id === node) ?? flow.nodes[0]!;
  return (
    <section className="card detail">
      <div className="row">
        <h2>How Studio builds a tool</h2>
        <span className="muted">nothing proposed yet</span>
      </div>
      <p className="goaltext">Every tool goes through these stages, left to right and back. Generate one on the left and each node fills in with its real result. Click a stage to read it.</p>
      <FactoryFlow nodes={flow.nodes} edges={flow.edges} selected={node} onSelect={setNode} label="Agent Studio pipeline" />
      <div className="node-detail">
        <NodeHead title={n.title} by={n.by} explain={n.explain} />
      </div>
    </section>
  );
}

function NodeHead({ title, by, explain }: { title: string; by: string; explain: string }) {
  return (
    <header className="node-head">
      <div className="row">
        <h3>{title}</h3>
        <span className="muted">{by}</span>
      </div>
      <p className="muted">{explain}</p>
    </header>
  );
}

function ProposalDetail({ view, status, onChange, onPublished }: { view: View; status?: FactoryStatus; onChange: (v: View) => void; onPublished: () => void }) {
  const r = view.record;
  const b = r.bundle;
  const flow = deriveFlow(r.kind, r, status);
  const [node, setNode] = useState<FlowNodeId>(() => focusNode(flow.nodes));
  const [bundleTab, setBundleTab] = useState<BundleTab>("code");
  const [note, setNote] = useState("");
  const [code, setCode] = useState(b.code ?? "");
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<{ message: string; checks?: Check[] }>();
  const [steps, setSteps] = useState<string[]>();

  async function act(name: string, fn: () => Promise<View & { steps?: string[] }>) {
    setBusy(name);
    setError(undefined);
    try {
      const v = await fn();
      if (v.steps) setSteps(v.steps);
      onChange({ record: v.record, token: v.token });
      if (name === "publish") onPublished();
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), ...(e instanceof FactoryApiError && e.checks ? { checks: e.checks } : {}) });
    } finally {
      setBusy(undefined);
    }
  }

  const passed = r.checks.filter((c) => c.ok).length;
  const label = GENERATOR_LABEL[b.generator.kind] ?? b.generator.kind;
  const manifestPreview = r.publication?.manifest ?? {
    capabilityId: b.capabilityId,
    version: b.version,
    providerId: status?.provider ?? "(the gateway)",
    artifactHash: r.artifactHash,
    inputSchemaHash: "(sha-256 of the input schema, computed at signing)",
    requiredPermissions: b.permissions.requiredPermissions,
    allowedDestinations: b.kind === "tool" ? [] : b.permissions.allowedDestinations,
    pricing: { asset: "QOR", unit: "call", amount: r.priceQor },
    runtimeProfile: b.kind === "tool" ? "qorax-factory/python-sandbox-no-network" : "workflow",
    signatureAlgorithm: "ML-DSA-87",
    x402: { scheme: "qorechain-exact", network: "qorechain-diana", resource: `/x402/${b.capabilityId}`, payTo: status?.creator ?? "(you)", asset: "native" },
  };
  const n = flow.nodes.find((x) => x.id === node) ?? flow.nodes[0]!;

  return (
    <section className="card detail">
      <div className="row">
        <h2>
          {b.capabilityId}@{b.version}
        </h2>
        <span className={`badge ${r.status}`}>{r.status.replace("-", " ")}</span>
      </div>
      <p className="goaltext">{b.description}</p>
      <ul className="chips">
        <li className={b.generator.kind === "claude" ? "chip ok" : "chip warn"}>
          {label}
          {b.generator.model ? ` (${b.generator.model})` : ""}
        </li>
        <li className="chip">{r.kind === "tool" ? `${r.priceQor} QOR per call` : "Recipe: price 0, each step paid per call"}</li>
        <li className="chip">
          {passed}/{r.checks.length} checks passed
        </li>
        <li className="chip" title={r.artifactHash}>
          artifact {short(r.artifactHash, 6)} · {r.bundleBytes} B
        </li>
      </ul>

      <FactoryFlow nodes={flow.nodes} edges={flow.edges} selected={node} onSelect={setNode} label={`Pipeline for ${b.capabilityId}@${b.version}`} />

      <div className="node-detail">
        <NodeHead title={n.title} by={n.by} explain={n.explain} />

        {(node === "need" || node === "task") && (
          <>
            <p className="goaltext">{r.need ?? b.description}</p>
            {r.notes.map((x) => (
              <p key={x} className="muted note">
                {x}
              </p>
            ))}
          </>
        )}

        {node === "registry" && (
          <>
            {(r.matches ?? []).length === 0 ? (
              <p className="muted">Nothing in CapabilityRegistry came close, so the factory built a new tool.</p>
            ) : (
              <ul className="kv">
                {(r.matches ?? []).map((m) => (
                  <li key={`${m.capabilityId}@${m.version}`}>
                    <span>
                      <strong>{m.capabilityId}</strong>@{m.version} <span className="muted">{m.title !== m.capabilityId ? m.title : ""}</span>
                    </span>
                    <span className={m.score >= 0.6 ? "okmark" : "muted"}>{Math.round(m.score * 100)}% match</span>
                  </li>
                ))}
              </ul>
            )}
            {r.notes.map((x) => (
              <p key={x} className="muted note">
                {x}
              </p>
            ))}
          </>
        )}

        {(node === "generator" || node === "compiler") && (
          <ul className="kv">
            <li>
              <span>Written by</span>
              <span>
                {label}
                {b.generator.model ? ` (${b.generator.model})` : ""}
              </span>
            </li>
            <li>
              <span>Generator</span>
              <code>{b.generator.name}</code>
            </li>
            <li>
              <span>Permissions</span>
              <span>{b.permissions.requiredPermissions.join(", ") || "none"}</span>
            </li>
            <li>
              <span>Network</span>
              <span>{b.permissions.network}</span>
            </li>
            <li>
              <span>Secrets</span>
              <span>{b.permissions.secrets}</span>
            </li>
            {r.kind === "workflow" && b.workflow && (
              <li>
                <span>Taken out of the task</span>
                <span>
                  {Object.entries(b.workflow.provenance.stripped)
                    .map(([k, v]) => `${v} ${k}`)
                    .join(", ") || "nothing private found"}
                </span>
              </li>
            )}
          </ul>
        )}

        {node === "bundle" && (
          <>
            <nav className="tabs subtabs" aria-label="Bundle contents">
              {(
                [
                  ["code", r.kind === "tool" ? "Code" : "Steps"],
                  ["schemas", r.kind === "tool" ? "Schemas & tests" : "Parameters & outputs"],
                  ["docs", "Docs & skill"],
                ] as const
              ).map(([id, text]) => (
                <button key={id} className={bundleTab === id ? "tab on" : "tab"} onClick={() => setBundleTab(id)} aria-current={bundleTab === id}>
                  {text}
                </button>
              ))}
            </nav>
            {bundleTab === "code" && r.kind === "tool" && (
              <>
                <textarea className="code" rows={20} value={code} onChange={(e) => setCode(e.target.value)} spellCheck={false} aria-label="Tool code" />
                <div className="row actions">
                  <span className="muted">Edits become a new proposal, checked and tested again from scratch.</span>
                  <button className="secondary" disabled={busy !== undefined || code === b.code} onClick={() => void act("revise", () => studioApi.revise(view, code))}>
                    {busy === "revise" ? "Checking..." : "Check as a revision"}
                  </button>
                </div>
              </>
            )}
            {bundleTab === "code" && r.kind === "workflow" && b.workflow && (
              <>
                <h3>Goal template</h3>
                <p className="goaltext">{b.workflow.goalTemplate}</p>
                <h3>Fixed steps</h3>
                <ol className="how">
                  {b.workflow.steps.map((st) => (
                    <li key={st.id}>
                      <strong>
                        {st.capability}@{st.version}
                      </strong>{" "}
                      {st.purpose} <code>{JSON.stringify(st.input)}</code>
                    </li>
                  ))}
                </ol>
              </>
            )}
            {bundleTab === "schemas" && (
              <div className="cols">
                <div>
                  <h3>{r.kind === "tool" ? "Input schema" : "Parameters"}</h3>
                  <pre>{JSON.stringify(r.kind === "tool" ? b.inputSchema : b.workflow?.parameters, null, 2)}</pre>
                </div>
                <div>
                  <h3>{r.kind === "tool" ? "Output schema" : "Outputs"}</h3>
                  <pre>{JSON.stringify(r.kind === "tool" ? b.outputSchema : b.workflow?.outputs, null, 2)}</pre>
                </div>
                {r.kind === "tool" && (
                  <div className="span">
                    <h3>Generated tests</h3>
                    <pre>{JSON.stringify(b.tests, null, 2)}</pre>
                  </div>
                )}
              </div>
            )}
            {bundleTab === "docs" && (
              <div className="cols">
                <div>
                  <h3>Docs</h3>
                  <pre className="prose">{b.docs}</pre>
                </div>
                <div>
                  <h3>Skill instructions for agents</h3>
                  <pre className="prose">{b.skill}</pre>
                </div>
              </div>
            )}
          </>
        )}

        {node === "checks" && <ChecksList checks={r.kind === "tool" ? r.checks.filter((c) => c.id !== QUARANTINE_CHECK) : r.checks} />}

        {node === "quarantine" && (
          <>
            <ChecksList checks={r.checks.filter((c) => c.id === QUARANTINE_CHECK)} />
            <QuarantineView q={r.quarantine} />
            {!r.quarantine?.ran && status && !status.sandbox && <p className="muted">This backend has no isolated sandbox right now, so the tests could not run and the proposal cannot be approved.</p>}
          </>
        )}

        {node === "review" && (
          <>
            {r.review ? (
              <p className="muted">
                {r.review.decision === "approved" ? "Approved" : "Rejected"} by {short(r.review.by, 6)} at {new Date(r.review.at).toLocaleString()}
                {r.review.note ? `: ${r.review.note}` : ""}
              </p>
            ) : (
              <p className="muted">{r.status === "failed-checks" ? "A proposal can be approved only when every check passed. Open the stopped stage to see why." : "Read the bundle and the sandbox results, then decide below."}</p>
            )}
          </>
        )}

        {node === "sign" && (
          <>
            <p className="muted">
              {r.publication ? "The manifest as signed, published and stored on chain." : "What the provider will sign (ML-DSA-87, domain qorax:manifest:v1). It reviews and re-tests the bundle itself first."}
            </p>
            <pre>{JSON.stringify(manifestPreview, null, 2)}</pre>
          </>
        )}

        {node === "chain" && (r.publication ? <PublicationView p={r.publication} /> : <p className="muted">Not published yet. Publishing stores the bundle in DeliverableData (keyed by its sha-256) and the signed manifest in CapabilityRegistry, from your wallet.</p>)}

        {node === "market" && (
          <ul className="kv">
            <li>
              <span>Resource</span>
              <code>/x402/{b.capabilityId}</code>
            </li>
            <li>
              <span>Price</span>
              <span>{r.kind === "tool" ? `${r.priceQor} QOR per call` : "0: each step is paid to its own provider"}</span>
            </li>
            <li>
              <span>Schemes</span>
              <span>qorechain-exact (L1) · qorechain-l2 (QoreAgent L2)</span>
            </li>
            <li>
              <span>Paid to</span>
              <span>{status?.creator ? <AddressChip address={status.creator} label="you" /> : "you"}</span>
            </li>
            <li>
              <span>State</span>
              <span>{r.publication ? "live: agents can discover and pay for it now" : "not live until it is published"}</span>
            </li>
          </ul>
        )}
      </div>

      <div className="review-bar">
        <h3>Review</h3>
        {(r.status === "checked" || r.status === "failed-checks") && (
          <div className="review">
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" maxLength={500} aria-label="Review note" />
            <button className="primary" disabled={r.status !== "checked" || busy !== undefined} onClick={() => void act("approve", () => studioApi.approve(view, note))}>
              {busy === "approve" ? "Approving..." : "Approve"}
            </button>
            <button className="secondary" disabled={busy !== undefined} onClick={() => void act("reject", () => studioApi.reject(view, note))}>
              Reject
            </button>
          </div>
        )}
        {r.status === "failed-checks" && <p className="muted">A proposal can be approved only when every check passed.</p>}
        {r.status === "approved" && (
          <div className="review">
            <button className="primary" disabled={busy !== undefined} onClick={() => void act("publish", () => studioApi.publish(view))}>
              {busy === "publish" ? "Signing and publishing on chain..." : "Publish to CapabilityRegistry"}
            </button>
            <span className="muted">The gateway reviews and signs as the provider; your wallet stores the bundle and sends the publish transaction.</span>
          </div>
        )}
        {(r.status === "published" || r.status === "rejected") && r.review && (
          <p className="muted">
            {r.review.decision === "approved" ? "Approved" : "Rejected"} by {short(r.review.by, 6)} at {new Date(r.review.at).toLocaleString()}
            {r.review.note ? `: ${r.review.note}` : ""}
          </p>
        )}
      </div>
      {steps && (
        <ol className="how">
          {steps.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ol>
      )}
      {error && (
        <div className="banner bad">
          {error.message}
          {error.checks && <ChecksList checks={error.checks.filter((c) => !c.ok)} />}
        </div>
      )}
    </section>
  );
}

function ChecksList({ checks }: { checks: Check[] }) {
  return (
    <ul className="checks">
      {checks.map((c) => (
        <li key={c.id} className={c.ok ? "ok" : "bad"}>
          <span className="mark" aria-label={c.ok ? "passed" : "failed"}>
            {c.ok ? "✓" : "✗"}
          </span>
          <span>
            <strong>{c.label}</strong>
            <span className="muted"> {c.detail}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function QuarantineView({ q }: { q?: Proposal["quarantine"] }) {
  if (!q) return null;
  return (
    <>
      <h3>Quarantine run</h3>
      {q.ran ? (
        <p className="muted">
          {q.passed} passed, {q.failed} failed · {q.backend} · {q.isolation} · {q.durationMs} ms
        </p>
      ) : (
        <p className="banner bad">{q.error}</p>
      )}
      {q.rejected && <p className="banner bad">Refused inside the sandbox: {q.rejected.join("; ")}</p>}
      <ul className="checks">
        {q.results.map((t) => (
          <li key={t.name} className={t.ok ? "ok" : "bad"}>
            <span className="mark">{t.ok ? "✓" : "✗"}</span>
            <span>
              <strong>{t.name}</strong>
              <span className="muted"> {t.detail}</span>
              {t.output !== undefined && <code className="out">{JSON.stringify(t.output).slice(0, 240)}</code>}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

function PublicationView({ p }: { p: NonNullable<Proposal["publication"]> }) {
  return (
    <div className="proofs">
      <h3>On chain</h3>
      <ul>
        <li>
          <span>Published in CapabilityRegistry ({p.gasUsed} gas)</span>
          <a href={p.publishTx} target="_blank" rel="noreferrer">
            {short(p.publishTx.split("/").pop() ?? "", 8)}
          </a>
        </li>
        {p.bundleTx && (
          <li>
            <span>Bundle stored on chain (DeliverableData, keyed by its sha-256)</span>
            <a href={p.bundleTx} target="_blank" rel="noreferrer">
              {short(p.bundleTx.split("/").pop() ?? "", 8)}
            </a>
          </li>
        )}
        {!p.bundleTx && <li><span>Bundle stored: {p.bundleStorage === "chain" ? "already on chain" : "content-addressed store"}</span></li>}
        {p.windowTx && (
          <li>
            <span>Owner window (CapabilityRegistry and DeliverableData only)</span>
            <a href={p.windowTx} target="_blank" rel="noreferrer">
              {short(p.windowTx.split("/").pop() ?? "", 8)}
            </a>
          </li>
        )}
        <li>
          <span>Read back from the chain and verified</span>
          <span className={p.verified ? "okmark" : "muted"}>{p.verified ? `all ${p.verifyChecks.length} checks passed` : p.verifyChecks.filter((c) => !c.ok).map((c) => c.name).join(", ")}</span>
        </li>
        <li>
          <span>Manifest hash</span>
          <code title={p.manifestHash}>{short(p.manifestHash, 8)}</code>
        </li>
      </ul>
    </div>
  );
}

/* --------------------------------- published -------------------------------- */

function Published({ caps, error, status, onChange }: { caps?: PublishedCapability[]; error?: string; status?: FactoryStatus; onChange: () => void }) {
  const [busy, setBusy] = useState<string>();
  const [result, setResult] = useState<{ text: string; url?: string; bad?: boolean }>();
  const [reason, setReason] = useState("found a problem in this version");
  const [tryRef, setTryRef] = useState("gen.pricing-compare");
  const [tryInput, setTryInput] = useState('{"items":[{"name":"Notion","price":10},{"name":"Asana","price":120,"period":"year"},{"name":"ClickUp","price":7}],"seats":5}');

  async function run(key: string, fn: () => Promise<{ url: string }>, text: string) {
    setBusy(key);
    setResult(undefined);
    try {
      const r = await fn();
      setResult({ text, url: r.url });
      onChange();
    } catch (e) {
      setResult({ text: e instanceof Error ? e.message : String(e), bad: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function tryIt(e: FormEvent) {
    e.preventDefault();
    setBusy("try");
    setResult(undefined);
    try {
      const r = await studioApi.tryIt(tryRef.trim(), JSON.parse(tryInput));
      setResult({ text: `${JSON.stringify(r.result.result)} · ${r.result.note}` });
    } catch (err) {
      setResult({ text: err instanceof Error ? err.message : String(err), bad: true });
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <section className="card published">
      <div className="row">
        <h2>Published versions</h2>
        <button className="secondary small" onClick={onChange}>
          Refresh
        </button>
      </div>
      <p className="muted">
        Read from CapabilityRegistry on chain. A revoked version can't start a new call: the gateway checks isPinned and the bundle's hash on every call. Roll back by
        making an earlier active version the latest.
      </p>
      {error && <p className="banner bad">{error}</p>}
      {caps && caps.length === 0 && <p className="muted">No factory capability published yet.</p>}
      {caps && caps.length > 0 && (
        <div className="tablewrap">
          <table className="accounts">
            <thead>
              <tr>
                <th>Capability</th>
                <th>Version</th>
                <th>Status</th>
                <th>Price</th>
                <th>Paid to</th>
                <th>Artifact</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {caps.flatMap((c) =>
                c.versions.map((v) => (
                  <tr key={`${c.capabilityId}@${v.version}`}>
                    <td>
                      <strong>{c.capabilityId}</strong> <span className="muted">{c.kind}</span>
                    </td>
                    <td>
                      {v.version} {v.latest && <span className="badge done">latest</span>}
                    </td>
                    <td>
                      <span className={`badge ${v.status === "revoked" ? "failed" : "closed"}`}>{v.status}</span>
                    </td>
                    <td>{v.priceQor} QOR</td>
                    <td title={v.payTo}>
                      <a href={`${EXPLORER}/address/${v.payTo}`} target="_blank" rel="noreferrer">
                        {short(v.payTo, 4)}
                      </a>
                    </td>
                    <td>
                      <code title={v.artifactHash}>{short(v.artifactHash, 5)}</code>
                    </td>
                    <td className="rowactions">
                      {v.status !== "revoked" && (
                        <button
                          className="secondary small"
                          disabled={busy !== undefined}
                          onClick={() => void run(`revoke ${c.capabilityId}@${v.version}`, () => studioApi.revoke(c.capabilityId, v.version, reason), `${c.capabilityId}@${v.version} revoked`)}
                        >
                          {busy === `revoke ${c.capabilityId}@${v.version}` ? "Revoking..." : "Revoke"}
                        </button>
                      )}
                      {v.status !== "revoked" && !v.latest && (
                        <button
                          className="secondary small"
                          disabled={busy !== undefined}
                          onClick={() => void run(`latest ${c.capabilityId}@${v.version}`, () => studioApi.rollback(c.capabilityId, v.version), `${c.capabilityId} now points at ${v.version}`)}
                        >
                          {busy === `latest ${c.capabilityId}@${v.version}` ? "Rolling back..." : "Make latest"}
                        </button>
                      )}
                    </td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </div>
      )}
      <label className="field reason">
        <span>Reason recorded on chain when you revoke</span>
        <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
      </label>
      {status?.trial && (
        <form className="tryit" onSubmit={(e) => void tryIt(e)}>
          <h3>Try a published tool</h3>
          <div className="grid-try">
            <label className="field">
              <span>Capability (gen.name or gen.name@version)</span>
              <input value={tryRef} onChange={(e) => setTryRef(e.target.value)} />
            </label>
            <label className="field">
              <span>Input (JSON)</span>
              <textarea rows={2} value={tryInput} onChange={(e) => setTryInput(e.target.value)} spellCheck={false} />
            </label>
          </div>
          <button className="secondary" type="submit" disabled={busy !== undefined}>
            {busy === "try" ? "Running in the sandbox..." : "Run through the gateway"}
          </button>
        </form>
      )}
      {result && (
        <p className={result.bad ? "banner bad" : "banner"}>
          {result.text}{" "}
          {result.url && (
            <a href={result.url} target="_blank" rel="noreferrer">
              transaction
            </a>
          )}
        </p>
      )}
    </section>
  );
}
