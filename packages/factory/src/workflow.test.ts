import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { staticChecks } from "./checks.ts";
import { skillFromBundle } from "./setup.ts";
import { BUILTINS } from "./testkit.ts";
import { artifactHashOf } from "./bundle.ts";
import { capabilitiesUsed, compileWorkflow, stripPrivate, type TaskRecordLike } from "./workflow.ts";

const task: TaskRecordLike = {
  goal: "Research the pricing of my competitors Notion, Asana and ClickUp, and prepare a short presentation recommending how to price our product. Send it to jane.doe@example.com and see https://intranet.example.com/q3.xlsx; budget $2,500.",
  capabilities: ["research.competitors", "docs.outline", "model.claude"],
  competitors: ["Notion", "Asana", "ClickUp"],
  maxCalls: 10,
  status: "done",
  steps: [
    { kind: "fallback", message: "model not available to this task (no key); using the scripted plan" },
    { kind: "tool", message: "research.competitors served for Notion, Asana, ClickUp (tavily)" },
    { kind: "tool", message: "docs.outline served" },
  ],
  settlements: [
    { capability: "research.competitors", amountWei: "500000000000000000" },
    { capability: "docs.outline", amountWei: "250000000000000000" },
  ],
};

describe("workflow-to-skill", () => {
  it("strips private inputs from the goal and records only categories and counts", () => {
    const { template, stripped } = stripPrivate(task.goal, task.competitors!);
    assert.match(template, /\{\{competitors\}\}/);
    assert.match(template, /\{\{product\}\}/);
    for (const secret of ["Notion", "Asana", "ClickUp", "jane.doe", "intranet", "2,500", "q3.xlsx"]) assert.ok(!template.includes(secret), `${secret} leaked: ${template}`);
    assert.equal(stripped["competitor names"], 3);
    assert.equal(stripped["email address"], 1);
    assert.ok(stripped.URL);
    assert.ok(!JSON.stringify(stripped).includes("Notion"));
  });

  it("finds the steps the task used, in order, and skips the unused model", () => {
    assert.deepEqual(capabilitiesUsed(task), ["research.competitors", "docs.outline"]);
  });

  it("compiles a checked skill: parameters, pinned steps, typed outputs, union of permissions", () => {
    const b = compileWorkflow(task, BUILTINS, { version: "1.0.0" });
    assert.equal(b.capabilityId, "skill.competitor-pricing-deck");
    assert.deepEqual(b.workflow.steps.map((s) => `${s.capability}@${s.version}`), ["research.competitors@1.0.0", "docs.outline@1.0.0"]);
    assert.deepEqual(b.workflow.steps[1]!.input, { findings: "{{steps.research.output}}" });
    assert.deepEqual(b.workflow.parameters.required, ["competitors"]);
    assert.deepEqual(b.workflow.requiredPermissions, ["docs.format", "web.search"]);
    assert.deepEqual(b.workflow.allowedDestinations, ["api.tavily.com", "docs-provider"]);
    assert.equal(b.workflow.budget.estimatedQor, "0.75");
    assert.ok(b.workflow.outputs.properties?.deck);
    const bad = staticChecks(b).filter((c) => !c.ok);
    assert.deepEqual(bad, []);
    const s = skillFromBundle(b, artifactHashOf(b));
    assert.deepEqual(s.parameters.map((p) => p.name).sort(), ["competitors", "product"]);
  });

  it("refuses a task that failed or used nothing, and an unknown capability", () => {
    assert.throws(() => compileWorkflow({ ...task, status: "failed" }, BUILTINS, { version: "1.0.0" }), /completed/);
    assert.throws(() => compileWorkflow({ ...task, steps: [], settlements: [] }, BUILTINS, { version: "1.0.0" }), /did not use/);
    assert.throws(() => compileWorkflow(task, BUILTINS.filter((c) => c.capabilityId !== "docs.outline"), { version: "1.0.0" }), /can't be pinned/);
  });

  it("the privacy check catches a value that slipped through", () => {
    const b = compileWorkflow(task, BUILTINS, { version: "1.0.0" });
    const leaky = { ...b, workflow: { ...b.workflow, goalTemplate: "Email bob@corp.example the deck" } };
    assert.ok(staticChecks(leaky).some((c) => c.id === "privacy" && !c.ok));
  });
});
