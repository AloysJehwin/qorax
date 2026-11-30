import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEther, toHex, type Hex } from "viem";
import { openEscrowTask, openWindow, qorToUqor, sendGrant, txUrl, windowStatus } from "@qorax/core";
import { writeDeliverables, type PaidCall } from "../../agent/src/deliverable.ts";
import { settleReceipt } from "../../agent/src/escrow.ts";
import { GatewayClient } from "../../agent/src/gateway-client.ts";
import { runPlanner } from "../../agent/src/planner.ts";
import type { NewTaskInput } from "../../control/src/app.ts";
import type { Settlement, TaskRecord, TaskStep } from "../../control/src/store.ts";
import type { HostedContext } from "./context.ts";

/** What the hosted API streams, one JSON object per line. The console applies them in order. */
export type HostedEvent =
  | { type: "task"; task: TaskRecord }
  | { type: "step"; step: TaskStep }
  | { type: "patch"; patch: Partial<TaskRecord> }
  | { type: "files"; pptxBase64: string; report: string }
  | { type: "end" };

/**
 * One task from deposit to deck, inside a single request: the same steps the local control
 * API runs in the background, streamed as they happen.
 */
export async function runHostedTask(ctx: HostedContext, input: NewTaskInput, emit: (e: HostedEvent) => void): Promise<void> {
  const { net, owner, agent, escrow } = ctx;
  const id = toHex(randomBytes(32));
  const expiresAt = Math.floor(Date.now() / 1000) + Math.round(input.hours * 3600);
  const settlements: Settlement[] = [];
  const step = (kind: string, message: string, url?: string) =>
    emit({ type: "step", step: { at: new Date().toISOString(), kind, message, ...(url ? { url } : {}) } });
  const patch = (p: Partial<TaskRecord>) => emit({ type: "patch", patch: p });

  emit({
    type: "task",
    task: {
      id,
      goal: input.goal.trim(),
      capabilities: input.capabilities,
      budgetQor: input.budgetQor,
      perCallQor: input.perCallQor,
      hours: input.hours,
      maxCalls: input.maxCalls,
      ...(input.competitors?.length ? { competitors: input.competitors } : {}),
      createdAt: new Date().toISOString(),
      expiresAt,
      status: "funding",
      steps: [],
      settlements: [],
    },
  });

  try {
    step("funding", "Opening the owner's escrow-only window and depositing the budget");
    const w = await openWindow(net, owner, { blocks: 600, maxTxs: 2, allowedTargets: [escrow], maxValueUqor: qorToUqor(input.budgetQor) + qorToUqor("1.5") });
    if (w.code !== 0) throw new Error(`the chain refused the owner's window: ${w.rawLog}`);
    step("owner-window", "Owner window opened: TaskEscrow only, capped at the budget plus fees", txUrl(net, w.transactionHash));
    const { txHash } = await openEscrowTask(net, owner, {
      escrow,
      agent: agent.evm as Hex,
      gateway: ctx.gatewayAccount.evm as Hex,
      providers: [ctx.provider],
      budgetWei: parseEther(input.budgetQor),
      perCallWei: parseEther(input.perCallQor),
      expiresAt: BigInt(expiresAt),
      taskId: id,
    });
    patch({ fundUrl: txUrl(net, txHash), status: "granting" });
    step("funded", `${input.budgetQor} QOR deposited in TaskEscrow`, txUrl(net, txHash));

    const g = await sendGrant(net, owner, ctx.gatewayUrl, id, { agent: agent.cosmos, capabilities: input.capabilities, maxCalls: input.maxCalls, expiresAt }, ctx.gatewayFetch);
    if (!g.ok) throw new Error(`the gateway refused the grant: ${g.reason}`);
    step("grant", `Signed ML-DSA-87 grant sent to the gateway: ${input.capabilities.join(", ")}, max ${input.maxCalls} calls`);

    patch({ status: "running" });
    step("running", "Agent started with its own keys (hosted: same function, separate signing keys)");
    const aw = await windowStatus(net, agent.cosmos);
    const scoped = aw.allowedTargets.map((t) => t.toLowerCase()).includes(escrow.toLowerCase());
    if (!aw.live || aw.remainingTxs < 6n || !scoped) {
      const r = await openWindow(net, agent, { blocks: 1200, maxTxs: 12, perTxGas: 500_000n, allowedTargets: [escrow] });
      if (r.code !== 0) throw new Error(`could not open the agent's window: ${r.rawLog}`);
      step("agent-window", "Agent opened its own scoped window (TaskEscrow only)", txUrl(net, r.transactionHash));
    }

    const gateway = new GatewayClient(ctx.gatewayUrl, agent, net.chainId, id, ctx.gatewayFetch);
    const result = await runPlanner(input.goal, gateway, {
      competitors: input.competitors,
      onEvent: (e) => e.kind !== "done" && step(e.kind, e.message),
    });

    step("settling", `Settling ${result.receipts.length} receipts on chain (pqcVerify)`);
    const calls: PaidCall[] = [];
    for (const r of result.receipts) {
      const s = await settleReceipt(net, agent, escrow, r);
      calls.push({ capability: r.capability, amountWei: r.amountWei, receiptId: r.receiptId, ...(s.ok ? { txHash: s.txHash } : { error: s.reason }) });
      const entry: Settlement = s.ok
        ? { capability: r.capability, amountWei: r.amountWei, txHash: s.txHash, url: txUrl(net, s.txHash), gasUsed: s.gasUsed.toString() }
        : { capability: r.capability, amountWei: r.amountWei, reason: s.reason };
      settlements.push(entry);
      patch({ settlements: [...settlements] });
      step(
        s.ok ? "settled" : "refused",
        s.ok ? `${r.capability} paid from escrow, receipt verified on chain` : `${r.capability} refused: ${s.reason}`,
        entry.url,
      );
    }

    const dir = mkdtempSync(join(tmpdir(), "qorax-"));
    const files = await writeDeliverables(dir, {
      goal: input.goal,
      deck: result.deck,
      competitors: result.competitors,
      calls,
      net,
      taskId: id,
      escrow,
      mode: result.mode,
      research: result.research,
    });
    emit({ type: "files", pptxBase64: readFileSync(files.pptxPath).toString("base64"), report: readFileSync(files.reportPath, "utf8") });
    patch({ status: "done", deliverables: { dir: "", mode: result.mode, deckTitle: result.deck.title, slides: result.deck.slides.length } });
    step("done", `Deck "${result.deck.title}" ready`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    patch({ status: "failed", error: message });
    step("failed", message);
  } finally {
    emit({ type: "end" });
  }
}
