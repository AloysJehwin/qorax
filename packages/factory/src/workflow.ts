/**
 * Workflow-to-skill compilation (blueprint 12): a completed task's record becomes a reusable
 * skill with parameterized inputs, fixed steps (pinned capability versions), typed outputs
 * and the union of the steps' permissions. Private inputs never go in: the competitor
 * names become a {{competitors}} parameter, and emails, URLs, addresses, amounts, phone
 * numbers and file names are removed from the goal. Only their categories and counts are
 * recorded.
 */
import { BUNDLE_FORMAT, SKILL_ID, WORKFLOW_FORMAT, type WorkflowBundle, type WorkflowStep } from "./types.ts";
import { PRIVATE_PATTERNS } from "./checks.ts";
import type { JsonSchema } from "./schema.ts";

/** The parts of a task record the compiler reads (apps/control TaskRecord, the console's Task). */
export interface TaskRecordLike {
  goal: string;
  capabilities: string[];
  competitors?: string[];
  maxCalls?: number;
  status?: string;
  steps?: { kind: string; message: string }[];
  settlements?: { capability: string; amountWei?: string; reason?: string }[];
}

/** What the compiler knows about a capability. */
export interface StepCatalogItem {
  capabilityId: string;
  version: string;
  priceQor: string;
  requiredPermissions: string[];
  allowedDestinations: string[];
}

export class WorkflowError extends Error {
  override name = "WorkflowError";
}

/** How the agent feeds each known capability, and what it is for. */
const BINDINGS: Record<string, { stepId: string; purpose: string; input: (prev: string | undefined) => unknown }> = {
  "model.claude": { stepId: "plan", purpose: "Plan the task and write the report (Claude through the gateway)", input: () => "{{goal}}" },
  "research.competitors": { stepId: "research", purpose: "Find each competitor's public pricing, with sources", input: () => ({ competitors: "{{competitors}}" }) },
  "gen.pricing-compare": { stepId: "compare", purpose: "Put the prices found on one basis and rank them", input: (prev) => ({ items: prev ? `{{steps.${prev}.output}}` : "{{items}}", seats: "{{seats}}" }) },
  "docs.outline": { stepId: "outline", purpose: "Turn the findings into a slide outline", input: (prev) => ({ findings: prev ? `{{steps.${prev}.output}}` : "{{findings}}" }) },
  "data.analyze": { stepId: "analyze", purpose: "Analyse the uploaded spreadsheet in the sandbox", input: () => ({ file: "{{spreadsheet}}" }) },
};

const PARAMS: Record<string, JsonSchema> = {
  goal: { type: "string", description: "The task in your words (filled from the goal template)", maxLength: 2000 },
  competitors: { type: "array", description: "Company names to research", minItems: 1, maxItems: 5, items: { type: "string", minLength: 1, maxLength: 80 } },
  product: { type: "string", description: "Your product, to frame the recommendation", maxLength: 120 },
  seats: { type: "integer", description: "Team size for per-seat prices", minimum: 1 },
  items: { type: "array", description: "Prices to compare", items: { type: "object" } },
  findings: { type: "array", description: "Findings to outline", items: { type: "string" } },
  spreadsheet: { type: "object", description: "The spreadsheet ({ name, base64 }); never stored in the skill" },
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The goal with private values replaced, and what was replaced (counts only). */
export function stripPrivate(goal: string, competitors: string[]): { template: string; stripped: Record<string, number> } {
  const stripped: Record<string, number> = {};
  let t = goal;
  const names = competitors.map((c) => c.trim()).filter(Boolean).sort((a, b) => b.length - a.length);
  if (names.length) {
    const any = names.map(escapeRe).join("|");
    // A list of the names ("Notion, Asana and ClickUp") collapses into one placeholder.
    const list = new RegExp(`\\b(?:${any})\\b(?:\\s*(?:,|and|&|or)\\s*(?:and\\s+)?\\b(?:${any})\\b)*`, "gi");
    const before = t;
    t = t.replace(list, "{{competitors}}");
    if (t !== before) stripped["competitor names"] = names.length;
  }
  for (const [name, re] of PRIVATE_PATTERNS) {
    const n = (t.match(re) ?? []).length;
    if (n) {
      stripped[`${name}${n > 1 ? "s" : ""}`] = n;
      t = t.replace(re, "[removed]");
    }
  }
  const product = /\b(?:my|our) (product|app|service|tool|company)\b/i;
  if (product.test(t)) t = t.replace(product, "{{product}}");
  return { template: t.replace(/\s+/g, " ").trim().slice(0, 600), stripped };
}

/** The capabilities a task actually used, in the order it used them. */
export function capabilitiesUsed(task: TaskRecordLike): string[] {
  const order: string[] = [];
  const add = (id: string) => {
    if (task.capabilities.includes(id) && !order.includes(id)) order.push(id);
  };
  for (const s of task.steps ?? []) for (const id of task.capabilities) if (s.message.includes(id) && /served|called|invoke|answered/i.test(s.message)) add(id);
  for (const s of task.settlements ?? []) if (!s.reason) add(s.capability);
  // The research step happens before the outline even when only receipts are recorded.
  return order.sort((a, b) => rank(a) - rank(b));
}

const ORDER = ["model.claude", "research.competitors", "data.analyze", "gen.pricing-compare", "docs.outline"];
const rank = (id: string) => (ORDER.includes(id) ? ORDER.indexOf(id) : ORDER.length - 1);

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** A default skill id and title for a set of steps. */
export function skillNameFor(capabilities: string[]): { capabilityId: string; title: string } {
  const has = (id: string) => capabilities.includes(id);
  if (has("research.competitors") && has("docs.outline")) return { capabilityId: "skill.competitor-pricing-deck", title: "Competitor pricing research to a deck" };
  if (has("research.competitors")) return { capabilityId: "skill.competitor-pricing-research", title: "Competitor pricing research" };
  if (has("data.analyze")) return { capabilityId: "skill.spreadsheet-analysis", title: "Spreadsheet analysis" };
  const tail = capabilities.map((c) => c.split(".").pop() ?? c).join("-");
  return { capabilityId: `skill.${slug(tail).slice(0, 40) || "workflow"}`, title: `Workflow: ${capabilities.join(" then ")}` };
}

const sumQor = (xs: string[]) => {
  const uqor = xs.reduce((s, x) => {
    const [w = "0", f = ""] = x.split(".");
    return s + BigInt(w) * 1_000_000n + BigInt((f + "000000").slice(0, 6));
  }, 0n);
  const frac = (uqor % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${uqor / 1_000_000n}${frac ? `.${frac}` : ""}`;
};

/** Compile a completed task into a workflow-skill bundle (not yet checked or approved). */
export function compileWorkflow(
  task: TaskRecordLike,
  catalog: StepCatalogItem[],
  o: { version: string; capabilityId?: string; title?: string },
): WorkflowBundle {
  if (task.status && task.status !== "done" && task.status !== "closed") throw new WorkflowError(`only a completed task can become a skill (this one is ${task.status})`);
  if (typeof task.goal !== "string" || !Array.isArray(task.capabilities)) throw new WorkflowError("not a task record");
  const used = capabilitiesUsed(task);
  if (!used.length) throw new WorkflowError("the task did not use any capability, so there is nothing to repeat");

  const steps: WorkflowStep[] = [];
  const params = new Set<string>();
  let prev: string | undefined;
  for (const id of used) {
    const c = catalog.find((x) => x.capabilityId === id);
    if (!c) throw new WorkflowError(`${id} is not in the registry, so its version can't be pinned`);
    const b = BINDINGS[id];
    const stepId = b?.stepId ?? slug(id.split(".").pop() ?? id);
    const input = b ? b.input(prev) : `{{${stepId}_input}}`;
    for (const m of JSON.stringify(input).matchAll(/\{\{\s*([\w-]+)\s*\}\}/g)) params.add(m[1]!);
    if (!b) params.add(`${stepId}_input`);
    steps.push({ id: stepId, capability: id, version: c.version, purpose: b?.purpose ?? `Call ${id}`, input, priceQor: c.priceQor });
    prev = stepId;
  }

  const { template, stripped } = stripPrivate(task.goal, task.competitors ?? []);
  if (template.includes("{{competitors}}")) params.add("competitors");
  if (template.includes("{{product}}")) params.add("product");
  const properties: Record<string, JsonSchema> = {};
  for (const p of params) properties[p] = PARAMS[p] ?? { type: "object", description: `Input for step ${p.replace(/_input$/, "")}` };
  const required = [...params].filter((p) => p === "competitors" || p.endsWith("_input") || p === "spreadsheet");

  const perms = new Set<string>();
  const dests = new Set<string>();
  for (const s of steps) {
    const c = catalog.find((x) => x.capabilityId === s.capability)!;
    c.requiredPermissions.forEach((p) => perms.add(p));
    c.allowedDestinations.forEach((d) => dests.add(d));
  }
  const name = skillNameFor(used);
  const capabilityId = o.capabilityId ?? name.capabilityId;
  if (!SKILL_ID.test(capabilityId)) throw new WorkflowError("a skill id looks like skill.<name> (lowercase letters, digits, dashes)");
  const title = (o.title ?? name.title).slice(0, 80);
  const estimated = sumQor(steps.map((s) => s.priceQor));
  const outputs: JsonSchema = {
    type: "object",
    properties: {
      ...(used.includes("docs.outline") ? { deck: { type: "string", description: "presentation.pptx: a sealed deliverable token, or a file" } } : {}),
      report: { type: "string", description: "report.md with sources" },
      receipts: { type: "array", description: "One ML-DSA-87 usage receipt per paid call, settled on chain", items: { type: "object" } },
    },
    required: ["report", "receipts"],
  };

  const stepList = steps.map((s, i) => `${i + 1}. ${s.capability}@${s.version}: ${s.purpose}`).join("\n");
  return {
    format: BUNDLE_FORMAT,
    kind: "workflow",
    capabilityId,
    version: o.version,
    title,
    description: `${title}: ${steps.map((s) => s.capability).join(" then ")}, compiled from a completed Qorax task with its private inputs removed.`,
    workflow: {
      format: WORKFLOW_FORMAT,
      goalTemplate: template,
      parameters: { type: "object", properties, required, additionalProperties: false },
      steps,
      outputs,
      requiredPermissions: [...perms].sort(),
      allowedDestinations: [...dests].sort(),
      budget: { maxCalls: Math.max(steps.length + 2, Math.min(task.maxCalls ?? 10, 20)), estimatedQor: estimated },
      provenance: { compiledFrom: "task-record", stripped },
    },
    docs: [
      `# ${capabilityId}`,
      "",
      `A reusable workflow skill: ${title.toLowerCase()}.`,
      "",
      "Steps (each pins one capability version):",
      stepList,
      "",
      `Parameters: ${[...params].join(", ") || "none"}. The task it was compiled from is not included; private values were removed.`,
      "Running it is an ordinary Qorax task: the owner approves the budget and permissions first, and each step is paid per call.",
    ].join("\n"),
    skill: [
      `Use ${capabilityId} when the user asks for: ${template}`,
      "Fill the parameters from the user's request, then: propose_task with exactly these capabilities, show the permission card,",
      "wait for the owner's approval, run_task, and report the outputs and receipts.",
      stepList,
    ].join("\n"),
    permissions: { requiredPermissions: [...perms].sort(), allowedDestinations: [...dests].sort(), network: "via-gateway", secrets: "none" },
    generator: { kind: "workflow-compiler", name: "task-record" },
  };
}
