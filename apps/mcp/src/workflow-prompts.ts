/**
 * Published workflow skills as MCP prompts (Agent Factory, docs/agent-factory.md). A skill
 * is a capability with runtimeProfile "workflow" in CapabilityRegistry; its bundle holds a
 * goal template, typed parameters and fixed steps that pin capability versions. Each one
 * becomes a prompt named after its capability id, whose arguments are its parameters.
 *
 * The backend that mounts Qore Connect sets the source (setWorkflowSkillSource); without
 * one, the server has only its built-in prompt.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/** A published skill, as @qorax/factory's publishedSkillsSource returns it. */
export interface WorkflowPromptSkill {
  capabilityId: string;
  version: string;
  title: string;
  description: string;
  goalTemplate: string;
  parameters: { name: string; description: string; required: boolean; list: boolean }[];
  steps: { capability: string; version: string; purpose: string }[];
  estimatedQor: string;
  maxCalls: number;
}

let source: (() => Promise<WorkflowPromptSkill[]>) | undefined;

/** Where published skills come from (the factory reads them from the chain). */
export function setWorkflowSkillSource(fn: (() => Promise<WorkflowPromptSkill[]>) | undefined): void {
  source = fn;
}

const NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/;

/** The prompt text for one skill and the caller's arguments. */
export function workflowPromptText(s: WorkflowPromptSkill, args: Record<string, string | undefined>): string {
  const values: Record<string, string> = {};
  for (const p of s.parameters) {
    const v = args[p.name]?.trim();
    if (v) values[p.name] = p.list ? v.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 20).join(", ") : v.slice(0, 500);
  }
  const goal = s.goalTemplate.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (_, k: string) => values[k] ?? (k === "product" ? "our product" : `<${k}>`));
  const inputs = Object.fromEntries(s.parameters.filter((p) => values[p.name]).map((p) => [p.name, p.list ? values[p.name]!.split(", ") : values[p.name]]));
  return [
    goal,
    "",
    `Use the published Qorax workflow skill ${s.capabilityId}@${s.version} (${s.title}). Its fixed steps, each pinned to a version:`,
    ...s.steps.map((st, i) => `${i + 1}. ${st.capability}@${st.version}: ${st.purpose}`),
    "",
    "Run it as an ordinary Qorax task:",
    `1. inspect_capability on each step's capability and check its version matches the one above.`,
    `2. propose_task with goal, inputs = ${JSON.stringify(inputs)} and a budget of at least ${s.estimatedQor} testnet QOR (the steps' list prices), at most ${s.maxCalls} calls.`,
    "3. Show me the permission card and the approval link. Wait: I approve in the Qorax console, not in this chat.",
    "4. request_authorization until it is approved (or I paste the authorization reference), then run_task.",
    "5. get_task_result: report the outputs and the on-chain receipts; then cancel_task to refund what was not spent.",
  ].join("\n");
}

/** Register one prompt per published skill. Errors and slow sources leave the server as it is. */
export async function registerWorkflowPrompts(server: McpServer, skills?: WorkflowPromptSkill[], timeoutMs = 4000): Promise<number> {
  let list = skills;
  if (!list && source) {
    list = await Promise.race([source().catch(() => [] as WorkflowPromptSkill[]), new Promise<WorkflowPromptSkill[]>((r) => setTimeout(() => r([]), timeoutMs))]);
  }
  let n = 0;
  for (const s of list ?? []) {
    if (!NAME.test(s.capabilityId)) continue;
    const argsSchema: Record<string, z.ZodType<string | undefined>> = {};
    for (const p of s.parameters.slice(0, 10)) {
      if (!/^[A-Za-z_][\w-]{0,40}$/.test(p.name)) continue;
      const d = `${p.description}${p.list ? " (comma-separated)" : ""}`;
      argsSchema[p.name] = p.required ? z.string().describe(d) : z.string().optional().describe(d);
    }
    try {
      server.registerPrompt(
        s.capabilityId,
        { title: s.title, description: `${s.description} Published workflow skill ${s.capabilityId}@${s.version}.`, argsSchema },
        (args: Record<string, string | undefined>) => ({ messages: [{ role: "user", content: { type: "text", text: workflowPromptText(s, args) } }] }),
      );
      n++;
    } catch {
      // a duplicate name: keep the first
    }
  }
  return n;
}
