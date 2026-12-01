/**
 * Turning a need into a tool bundle (blueprint 12, steps 2-3). Two generators:
 *
 *   - Claude, through the gateway's model.claude capability, when the gateway holds an
 *     Anthropic key. The model writes the code, schemas, tests, docs and skill text.
 *   - The template generator (templates.ts) otherwise: three hand-written pure-compute
 *     tools, labelled "template-generated" wherever they appear.
 *
 * Generated tools are pure compute only for now: no network destination, no secrets, the
 * single permission compute.pure. The checks refuse anything else.
 */
import { BUNDLE_FORMAT, PURE_COMPUTE_PERMISSION, TOOL_ID, type ToolBundle, type ToolTest } from "./types.ts";
import { TOOL_ALLOWED_IMPORTS } from "./checks.ts";
import type { JsonSchema } from "./schema.ts";
import { pickTemplate, type ToolTemplate } from "./templates.ts";

export interface GeneratedTool {
  bundle: ToolBundle;
  priceQor: string;
  notes: string[];
}

export interface ToolGenerator {
  readonly kind: "template" | "claude";
  generate(need: string, o: { version: string; capabilityId?: string }): Promise<GeneratedTool>;
}

export class GenerationError extends Error {
  override name = "GenerationError";
}

const PURE = { requiredPermissions: [PURE_COMPUTE_PERMISSION], allowedDestinations: [] as string[], network: "none" as const, secrets: "none" as const };

export function bundleFromTemplate(t: ToolTemplate, version: string, capabilityId = t.capabilityId): ToolBundle {
  return {
    format: BUNDLE_FORMAT,
    kind: "tool",
    capabilityId,
    version,
    title: t.title,
    description: t.description,
    language: "python",
    entrypoint: "run",
    code: t.code,
    inputSchema: t.inputSchema,
    outputSchema: t.outputSchema,
    tests: t.tests,
    docs: t.docs,
    skill: t.skill,
    permissions: { ...PURE, requiredPermissions: [...PURE.requiredPermissions] },
    generator: { kind: "template", name: t.name },
  };
}

/** The built-in template generator. */
export const templateGenerator: ToolGenerator = {
  kind: "template",
  async generate(need, o) {
    const pick = pickTemplate(need);
    if (!pick) {
      throw new GenerationError(
        "no built-in template fits this need (templates: pricing comparison, unit normalisation, table summary). Set ANTHROPIC_API_KEY on the gateway to generate other tools with Claude.",
      );
    }
    return {
      bundle: bundleFromTemplate(pick.template, o.version, o.capabilityId),
      priceQor: pick.template.priceQor,
      notes: [`Template-generated (template "${pick.template.name}"), not written by a model: the gateway has no Anthropic key.`],
    };
  },
};

/** A model turn, as the gateway's model.claude returns it (sanitized Anthropic message). */
export type ModelTurn = (req: { system: string; messages: { role: "user"; content: string }[]; tools: [] }) => Promise<{ content?: { type: string; text?: string }[] }>;

export const CLAUDE_SYSTEM = [
  "You write one small, pure-compute Python 3.12 tool for the Qorax Agent Factory.",
  "Rules, all enforced by automated checks and a sandbox with no network:",
  "- The module defines run(input: dict) -> dict and nothing runs at import time except definitions.",
  `- Import only these modules: ${TOOL_ALLOWED_IMPORTS.join(", ")}.`,
  "- No file, network, environment, process or interpreter access. Never call eval, exec, compile, open, getattr, setattr, globals, locals or __import__. Never use attributes that start with an underscore.",
  "- No URLs, host names, IP addresses or credentials anywhere in the code.",
  "- Raise ValueError for bad input.",
  "- Schemas use only: type, properties, required, additionalProperties, items, enum, minimum, maximum, minLength, maxLength, minItems, maxItems, description. Top-level type is object.",
  "- Give 3 to 8 tests: at least one with an exact expected output (expect holds the fields that must match) and at least one with expectError true.",
  'Reply with exactly one JSON object and nothing else: {"capabilityId":"gen.<kebab-name>","title":"","description":"","priceQor":"0.05","inputSchema":{},"outputSchema":{},"code":"","tests":[{"name":"","input":{},"expect":{}}],"docs":"markdown for people","skill":"when and how an agent should call it"}',
].join("\n");

/** Pull the first JSON object out of a model's text (tolerates a fenced block). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1]! : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new GenerationError("the model did not return a JSON object");
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new GenerationError("the model's JSON could not be parsed");
  }
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "tool";

/** Claude, through the gateway (model.claude). */
export function claudeGenerator(turn: ModelTurn, model = "claude (gateway model.claude)"): ToolGenerator {
  return {
    kind: "claude",
    async generate(need, o) {
      const msg = await turn({ system: CLAUDE_SYSTEM, messages: [{ role: "user", content: `Need: ${need.slice(0, 2000)}` }], tools: [] });
      const text = (msg.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
      const j = extractJson(text) as Record<string, unknown>;
      const str = (k: string, max: number) => {
        const v = j[k];
        if (typeof v !== "string" || !v.trim()) throw new GenerationError(`the model's answer has no ${k}`);
        return v.slice(0, max);
      };
      const obj = (k: string) => {
        const v = j[k];
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new GenerationError(`the model's answer has no ${k} object`);
        return v as JsonSchema;
      };
      if (!Array.isArray(j.tests)) throw new GenerationError("the model's answer has no tests");
      const title = str("title", 80);
      const proposedId = typeof j.capabilityId === "string" && TOOL_ID.test(j.capabilityId) ? j.capabilityId : `gen.${slug(title)}`;
      const price = typeof j.priceQor === "string" && /^\d+(\.\d{1,6})?$/.test(j.priceQor) && Number(j.priceQor) <= 1 ? j.priceQor : "0.05";
      const bundle: ToolBundle = {
        format: BUNDLE_FORMAT,
        kind: "tool",
        capabilityId: o.capabilityId ?? proposedId,
        version: o.version,
        title,
        description: str("description", 400),
        language: "python",
        entrypoint: "run",
        code: str("code", 40_000),
        inputSchema: obj("inputSchema"),
        outputSchema: obj("outputSchema"),
        tests: (j.tests as ToolTest[]).slice(0, 20).map((t, i) => ({
          name: typeof t?.name === "string" ? t.name.slice(0, 120) : `test ${i + 1}`,
          input: t?.input ?? {},
          ...(t?.expect !== undefined ? { expect: t.expect } : {}),
          ...(t?.expectError ? { expectError: true } : {}),
        })),
        docs: str("docs", 6000),
        skill: str("skill", 2000),
        permissions: { ...PURE, requiredPermissions: [...PURE.requiredPermissions] },
        generator: { kind: "claude", name: "factory-v1", model },
      };
      return { bundle, priceQor: price, notes: [`Written by ${model} through the gateway; reviewed by the automated checks below before any person sees it.`] };
    },
  };
}

/** Try Claude first when available, else the templates. */
export function pickGenerator(claude: ToolGenerator | undefined): ToolGenerator {
  return claude ?? templateGenerator;
}
