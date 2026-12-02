import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { short } from "./api.ts";
import type { FactoryStatus, Proposal } from "./studioApi.ts";

/**
 * The Agent Factory as a node graph: every stage a proposal goes through, from your words to
 * a paid capability on chain, and which component enforces it. Nodes carry the proposal's real
 * state (checks, quarantine run, review, publication); clicking one opens its details.
 * Layout is a snake grid that fits the panel's width; edges are measured from the DOM.
 */

export type FlowNodeId = "need" | "registry" | "generator" | "bundle" | "checks" | "quarantine" | "review" | "sign" | "chain" | "market" | "task" | "compiler";
export type NodeStatus = "done" | "active" | "failed" | "pending" | "idle";

export interface FlowNode {
  id: FlowNodeId;
  title: string;
  /** The component or contract that does or enforces this stage. */
  by: string;
  /** One line of live state. */
  summary: string;
  status: NodeStatus;
  /** What happens here, in a sentence or two (shown when the node is opened). */
  explain: string;
}

interface Edge {
  from: FlowNodeId;
  to: FlowNodeId;
  label?: string;
}

const STATUS_TEXT: Record<NodeStatus, string> = { done: "done", active: "your turn", failed: "stopped", pending: "next", idle: "stage" };

export const QUARANTINE_CHECK = "tests";

/** The stages of a tool or a workflow skill, with the proposal's state on each (or the idle pipeline). */
export function deriveFlow(kind: "tool" | "workflow", r?: Proposal, status?: FactoryStatus): { nodes: FlowNode[]; edges: Edge[] } {
  const b = r?.bundle;
  const staticChecks = r?.checks.filter((c) => c.id !== QUARANTINE_CHECK) ?? [];
  const staticOk = staticChecks.filter((c) => c.ok).length;
  const testsCheck = r?.checks.find((c) => c.id === QUARANTINE_CHECK);
  const q = r?.quarantine;
  const published = r?.status === "published" || Boolean(r?.publication);
  const idle = (s: NodeStatus): NodeStatus => (r ? s : "idle");

  const review: FlowNode = {
    id: "review",
    title: "Your review",
    by: "Owner",
    explain: "You read the code, the checks and the sandbox results, then approve or reject. Only a proposal whose every check passed can be approved.",
    ...(!r
      ? { status: "idle" as const, summary: "approve or reject" }
      : r.status === "checked"
        ? { status: "active" as const, summary: "waiting for you" }
        : r.status === "rejected"
          ? { status: "failed" as const, summary: "rejected" }
          : r.status === "failed-checks"
            ? { status: "pending" as const, summary: "blocked: a check failed" }
            : { status: "done" as const, summary: r.review ? `approved by ${short(r.review.by, 4)}` : "approved" }),
  };
  const sign: FlowNode = {
    id: "sign",
    title: "Provider signature",
    by: "ML-DSA-87 · qorax:manifest:v1",
    explain:
      "The gateway reviews and re-tests the bundle itself, then signs the manifest (artifact hash, schema hash, permissions, price, x402 terms) with its ML-DSA-87 key. A forged or edited bundle no longer matches the signature.",
    status: idle(published ? "done" : r?.status === "approved" ? "active" : "pending"),
    summary: r?.publication ? `manifest ${short(r.publication.manifestHash, 4)}` : r?.status === "approved" ? "ready to sign and publish" : "after approval",
  };
  const chain: FlowNode = {
    id: "chain",
    title: "On chain",
    by: "DeliverableData · CapabilityRegistry",
    explain:
      "Your wallet stores the bundle on chain, keyed by its sha-256, and publishes the signed manifest in CapabilityRegistry. The console reads both back and checks every field before calling it verified.",
    status: idle(r?.publication ? (r.publication.verified ? "done" : "failed") : "pending"),
    summary: r?.publication ? (r.publication.verified ? `verified · ${Number(r.publication.gasUsed).toLocaleString()} gas` : "read-back failed") : "not published yet",
  };

  if (kind === "workflow") {
    const w = b?.workflow;
    const stripped = w ? Object.values(w.provenance.stripped).reduce((s, n) => s + n, 0) : 0;
    const allOk = r ? r.checks.every((c) => c.ok) : false;
    const nodes: FlowNode[] = [
      {
        id: "task",
        title: "Completed task",
        by: "TaskEscrow history",
        explain: "A task your agent finished and settled: its goal, the capabilities it called and what it produced.",
        status: idle("done"),
        summary: r?.need ? r.need.slice(0, 60) : (b?.description.slice(0, 60) ?? "a settled task"),
      },
      {
        id: "compiler",
        title: "Workflow compiler",
        by: "Privacy strip",
        explain: "Turns the task into a reusable recipe: your inputs become parameters, and names, emails, links, amounts and file names are taken out before anything is shared.",
        status: idle("done"),
        summary: r ? (stripped ? `${stripped} private value${stripped === 1 ? "" : "s"} removed` : "nothing private found") : "parameters, not your data",
      },
      {
        id: "bundle",
        title: "Workflow",
        by: "Steps pinned to versions",
        explain: "Fixed steps, each pinned to a capability version, with typed parameters and outputs, plus docs and the skill instructions agents read.",
        status: idle("done"),
        summary: w ? `${w.steps.length} step${w.steps.length === 1 ? "" : "s"} · ≤ ${w.budget.maxCalls} calls · ~${w.budget.estimatedQor} QOR` : "steps · parameters · outputs",
      },
      {
        id: "checks",
        title: "Checks",
        by: "Factory",
        explain: "Every step must name a live, pinned capability version, and the parameters, outputs and budget must be well formed.",
        status: idle(allOk ? "done" : "failed"),
        summary: r ? `${r.checks.filter((c) => c.ok).length}/${r.checks.length} passed` : "steps · pins · budget",
      },
      review,
      sign,
      chain,
      {
        id: "market",
        title: "MCP & x402",
        by: "Agents run it, each step paid",
        explain: "Published skills become prompts on /api/mcp. Running one calls each step through x402, paid per call to that step's own provider.",
        status: idle(published ? "done" : "pending"),
        summary: published ? "live as an MCP prompt" : "after publishing",
      },
    ];
    return {
      nodes,
      edges: [
        { from: "task", to: "compiler" },
        { from: "compiler", to: "bundle", label: "recipe" },
        { from: "bundle", to: "checks" },
        { from: "checks", to: "review", label: "results" },
        { from: "review", to: "sign", label: "approved" },
        { from: "sign", to: "chain", label: "manifest" },
        { from: "chain", to: "market" },
      ],
    };
  }

  const matches = r?.matches ?? [];
  const best = matches.reduce((m, x) => Math.max(m, x.score), 0);
  const generator = b?.generator;
  const quarantineOk = Boolean(q?.ran && q.failed === 0 && !q.rejected?.length && (testsCheck?.ok ?? true));
  const nodes: FlowNode[] = [
    {
      id: "need",
      title: "Your need",
      by: "Plain words",
      explain: "What you asked for. The factory turns it into a capability id, a description, a price and a set of tests.",
      status: idle("done"),
      summary: r?.need ? r.need.slice(0, 60) : (b?.description.slice(0, 60) ?? "what you describe on the left"),
    },
    {
      id: "registry",
      title: "Registry search",
      by: "CapabilityRegistry",
      explain: "Before writing any code, the factory searches what is already published on chain. If a capability fits, you use it instead: no new code, nothing new to review.",
      status: idle("done"),
      summary: r ? (matches.length ? `best match ${Math.round(best * 100)}% · built new` : "nothing close · built new") : "reuse before you build",
    },
    {
      id: "generator",
      title: "Generator",
      by: !r ? (status?.generator === "claude" ? "Claude via the gateway" : "Claude or templates") : generator?.kind === "claude" ? "Claude via the gateway" : generator?.kind === "revision" ? "Your edit" : "Built-in template",
      explain:
        "Writes a pure-compute Python tool: no network destination, no secrets, the single permission compute.pure. Claude writes it when the gateway has a model key; otherwise a vetted template does.",
      status: idle("done"),
      summary: generator ? (generator.model ? `${generator.name} (${generator.model})` : generator.name) : "pure-compute tool",
    },
    {
      id: "bundle",
      title: "Bundle",
      by: "sha-256 artifact",
      explain: "Code, input and output schemas, generated tests, docs and the skill instructions agents read, hashed into one artifact. Change one byte and it is a new proposal.",
      status: idle("done"),
      summary: r ? `${r.bundleBytes.toLocaleString()} B · ${b?.tests?.length ?? 0} tests · ${short(r.artifactHash, 4)}` : "code · schemas · tests · docs",
    },
    {
      id: "checks",
      title: "Static checks",
      by: "Factory scanner",
      explain: "Import allowlist, a static scan for exec, eval, sockets and file escapes, network destinations against the manifest, permissions, embedded secrets, schemas and size limits.",
      status: idle(staticChecks.length && staticOk === staticChecks.length ? "done" : "failed"),
      summary: r ? `${staticOk}/${staticChecks.length} passed` : "allowlist · scan · secrets",
    },
    {
      id: "quarantine",
      title: "Quarantine",
      by: q?.backend ? `${q.backend} sandbox` : "Vercel Sandbox or Docker",
      explain:
        "The generated tests run in a fresh microVM or container: network denied, no secrets, inputs read-only, memory and time capped. Nothing can be approved unless every test passes here.",
      status: idle(quarantineOk ? "done" : "failed"),
      summary: !r ? "no network · no secrets" : q?.ran ? `${q.passed}/${q.passed + q.failed} tests · ${q.durationMs ?? "?"} ms` : "did not run: no sandbox",
    },
    review,
    sign,
    chain,
    {
      id: "market",
      title: "x402 market",
      by: "Agents pay per call",
      explain:
        "Any agent finds it in the registry and calls it at /x402/<id>, paying per call on L1 (qorechain-exact) or the QoreAgent L2 (qorechain-l2), to you. On every call the gateway checks the version is pinned and the bundle hash matches, and runs it in the sandbox.",
      status: idle(published ? "done" : "pending"),
      summary: r ? `${r.priceQor} QOR per call → ${published ? "live" : "you"}` : "paid to you per call",
    },
  ];
  return {
    nodes,
    edges: [
      { from: "need", to: "registry" },
      { from: "registry", to: "generator", label: "no fit" },
      { from: "generator", to: "bundle" },
      { from: "bundle", to: "checks" },
      { from: "checks", to: "quarantine", label: "tests" },
      { from: "quarantine", to: "review", label: "results" },
      { from: "review", to: "sign", label: "approved" },
      { from: "sign", to: "chain", label: "manifest" },
      { from: "chain", to: "market", label: "x402 terms" },
    ],
  };
}

/** The node to open first: where the proposal stopped, or where it waits for you. */
export function focusNode(nodes: FlowNode[]): FlowNodeId {
  return (nodes.find((n) => n.status === "failed") ?? nodes.find((n) => n.status === "active") ?? [...nodes].reverse().find((n) => n.status === "done") ?? nodes[0]!).id;
}

type EdgeTone = "done" | "active" | "failed" | "pending";

function edgeTone(a: FlowNode, b: FlowNode): EdgeTone {
  if (a.status === "idle") return "pending";
  if (b.status === "failed") return "failed";
  if (b.status === "active") return "active";
  if (b.status === "done") return "done";
  return "pending";
}

interface DrawnEdge {
  key: string;
  d: string;
  tone: EdgeTone;
  from: { x: number; y: number };
  to: { x: number; y: number };
  label?: string;
  mid: { x: number; y: number };
}

/** Columns for the panel width: a snake of rows, so the flow never needs to scroll sideways. */
function columnsFor(width: number, count: number): number {
  const c = width >= 940 ? 5 : width >= 600 ? 4 : width >= 450 ? 3 : width >= 320 ? 2 : 1;
  return Math.min(c, count);
}

export function FactoryFlow({ nodes, edges, selected, onSelect, label }: { nodes: FlowNode[]; edges: Edge[]; selected?: FlowNodeId; onSelect: (id: FlowNodeId) => void; label: string }) {
  const wrap = useRef<HTMLDivElement>(null);
  const refs = useRef(new Map<FlowNodeId, HTMLElement>());
  const [cols, setCols] = useState(4);
  const [drawn, setDrawn] = useState<DrawnEdge[]>([]);
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const signature = nodes.map((n) => `${n.id}:${n.status}`).join(",") + "|" + edges.map((e) => `${e.from}>${e.to}`).join(",");

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    let last = "";
    const compute = () => {
      const nextCols = columnsFor(el.clientWidth, nodes.length);
      setCols((c) => (c === nextCols ? c : nextCols));
      const base = el.getBoundingClientRect();
      const out: DrawnEdge[] = [];
      for (const e of edges) {
        const a = refs.current.get(e.from)?.getBoundingClientRect();
        const b = refs.current.get(e.to)?.getBoundingClientRect();
        const na = byId.get(e.from);
        const nb = byId.get(e.to);
        if (!a || !b || !na || !nb) continue;
        const ax = a.left - base.left;
        const ay = a.top - base.top;
        const bx = b.left - base.left;
        const by = b.top - base.top;
        const dx = bx + b.width / 2 - (ax + a.width / 2);
        const dy = by + b.height / 2 - (ay + a.height / 2);
        let p1: { x: number; y: number };
        let p2: { x: number; y: number };
        let c1: { x: number; y: number };
        let c2: { x: number; y: number };
        if (Math.abs(dx) >= Math.abs(dy)) {
          const s = Math.sign(dx) || 1;
          p1 = { x: s > 0 ? ax + a.width : ax, y: ay + a.height / 2 };
          p2 = { x: s > 0 ? bx : bx + b.width, y: by + b.height / 2 };
          const k = Math.max(18, Math.abs(p2.x - p1.x) / 2);
          c1 = { x: p1.x + s * k, y: p1.y };
          c2 = { x: p2.x - s * k, y: p2.y };
        } else {
          const s = Math.sign(dy) || 1;
          p1 = { x: ax + a.width / 2, y: s > 0 ? ay + a.height : ay };
          p2 = { x: bx + b.width / 2, y: s > 0 ? by : by + b.height };
          const k = Math.max(18, Math.abs(p2.y - p1.y) / 2);
          c1 = { x: p1.x, y: p1.y + s * k };
          c2 = { x: p2.x, y: p2.y - s * k };
        }
        const r = (n: number) => Math.round(n * 10) / 10;
        // A label sits in the gap between the two nodes; drop it where it would cover one.
        const horizontal = Math.abs(dx) >= Math.abs(dy);
        const room = horizontal ? Math.abs(p2.x - p1.x) - 8 : Math.abs(p2.y - p1.y) - 6;
        const need = horizontal ? (e.label?.length ?? 0) * 6.2 + 16 : 18;
        const showLabel = Boolean(e.label) && room >= need;
        out.push({
          key: `${e.from}>${e.to}`,
          d: `M${r(p1.x)},${r(p1.y)} C${r(c1.x)},${r(c1.y)} ${r(c2.x)},${r(c2.y)} ${r(p2.x)},${r(p2.y)}`,
          tone: edgeTone(na, nb),
          from: p1,
          to: p2,
          ...(showLabel ? { label: e.label } : {}),
          mid: { x: r((p1.x + 3 * c1.x + 3 * c2.x + p2.x) / 8), y: r((p1.y + 3 * c1.y + 3 * c2.y + p2.y) / 8) },
        });
      }
      const key = JSON.stringify(out.map((o) => [o.d, o.tone]));
      if (key !== last) {
        last = key;
        setDrawn(out);
      }
    };
    compute();
    const ro = new ResizeObserver(() => compute());
    ro.observe(el);
    for (const n of refs.current.values()) ro.observe(n);
    return () => ro.disconnect();
    // The signature stands for nodes and edges: their arrays are rebuilt on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, cols]);

  const place = (i: number) => {
    const row = Math.floor(i / cols);
    const k = i % cols;
    return { gridRow: row + 1, gridColumn: (row % 2 === 0 ? k : cols - 1 - k) + 1 };
  };

  return (
    <div className="flow" ref={wrap} role="group" aria-label={label} style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      <svg className="flow-edges" aria-hidden="true">
        {drawn.map((e) => (
          <g key={e.key} className={`edge ${e.tone}`}>
            <path className="edge-line" d={e.d} />
            {e.tone === "active" && <path className="edge-flow" d={e.d} />}
            <circle className="port" cx={e.from.x} cy={e.from.y} r={3.5} />
            <circle className="port in" cx={e.to.x} cy={e.to.y} r={3.5} />
          </g>
        ))}
      </svg>
      {drawn
        .filter((e) => e.label)
        .map((e) => (
          <span key={`l-${e.key}`} className={`edge-label ${e.tone}`} style={{ left: e.mid.x, top: e.mid.y }} aria-hidden="true">
            {e.label}
          </span>
        ))}
      {nodes.map((n, i) => (
        <button
          key={n.id}
          ref={(el) => {
            if (el) refs.current.set(n.id, el);
            else refs.current.delete(n.id);
          }}
          type="button"
          className={`flow-node s-${n.status}${selected === n.id ? " on" : ""}`}
          style={place(i)}
          onClick={() => onSelect(n.id)}
          aria-pressed={selected === n.id}
          aria-label={`${i + 1}. ${n.title}: ${n.summary} (${STATUS_TEXT[n.status]})`}
        >
          <span className="fn-head">
            <span className="fn-step">{String(i + 1).padStart(2, "0")}</span>
            <span className="fn-state">
              <span className="fn-dot" />
              {STATUS_TEXT[n.status]}
            </span>
          </span>
          <strong className="fn-title">{n.title}</strong>
          <span className="fn-by">{n.by}</span>
          <span className="fn-summary">{n.summary}</span>
        </button>
      ))}
    </div>
  );
}
