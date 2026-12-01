import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEther, toHex, type Hex } from "viem";
import { openEscrowTask, openWindow, policyManagerAddress, qorToUqor, recordTaskGrant, sendGrant, txUrl } from "@qorax/core";
import { deliveryTxs, fileFromPath, sealAndAnchor, windowTargets, type AnchoredDeliverable } from "../../agent/src/anchor.ts";
import { writeDeliverables, type PaidCall } from "../../agent/src/deliverable.ts";
import { settleReceipt } from "../../agent/src/escrow.ts";
import { GatewayClient } from "../../agent/src/gateway-client.ts";
import { runPlanner } from "../../agent/src/planner.ts";
import { TEAM_TXS, runTeamTask, teamWindowTargets, windowReady } from "../../agent/src/run-team.ts";
import type { TeamResult } from "../../agent/src/team.ts";
import { CAPABILITIES } from "../../gateway/src/capabilities.ts";
import { spreadsheetMeta, spreadsheetOf, type NewTaskInput } from "../../control/src/app.ts";
import type { Settlement, TaskRecord, TaskStep } from "../../control/src/store.ts";
import type { HostedContext } from "./context.ts";
import { hostedDeliverConfig } from "./deliverables.ts";

/** What the hosted API streams, one JSON object per line. The console applies them in order. */
export type HostedEvent =
  | { type: "task"; task: TaskRecord }
  | { type: "step"; step: TaskStep }
  | { type: "patch"; patch: Partial<TaskRecord> }
  | { type: "files"; pptxBase64: string; report: string }
  /** Sealed delivery (DELIVERABLE_REGISTRY_ADDRESS set): one token per file, minted to the owner. */
  | { type: "deliverable"; deliverable: AnchoredDeliverable }
  | { type: "end" };

/**
 * One task from deposit to deck, inside a single request: the same steps the local control
 * API runs in the background, streamed as they happen.
 */
export async function runHostedTask(ctx: HostedContext, input: NewTaskInput, emit: (e: HostedEvent) => void, opts: { taskId?: Hex } = {}): Promise<void> {
  const { net, owner, agent, escrow } = ctx;
  // Qore Connect passes the approved proposal's task id, so the chain refuses a second run.
  const id = opts.taskId ?? toHex(randomBytes(32));
  const expiresAt = Math.floor(Date.now() / 1000) + Math.round(input.hours * 3600);
  const settlements: Settlement[] = [];
  const step = (kind: string, message: string, url?: string) =>
    emit({ type: "step", step: { at: new Date().toISOString(), kind, message, ...(url ? { url } : {}) } });
  const patch = (p: Partial<TaskRecord>) => emit({ type: "patch", patch: p });
  const spreadsheet = spreadsheetOf(input);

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
      ...(spreadsheet ? { spreadsheet: spreadsheetMeta(spreadsheet) } : {}),
      createdAt: new Date().toISOString(),
      expiresAt,
      status: "funding",
      steps: [],
      settlements: [],
    },
  });

  try {
    step("funding", "Opening the owner's window (TaskEscrow and PolicyManager only) and depositing the budget");
    const policyManager = policyManagerAddress(net);
    const w = await openWindow(net, owner, { blocks: 600, maxTxs: 3, allowedTargets: [escrow, policyManager], maxValueUqor: qorToUqor(input.budgetQor) + qorToUqor("1.5") });
    if (w.code !== 0) throw new Error(`the chain refused the owner's window: ${w.rawLog}`);
    step("owner-window", "Owner window opened: TaskEscrow and PolicyManager only, capped at the budget plus fees", txUrl(net, w.transactionHash));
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

    // The task grant in PolicyManager: capabilities pinned as version keys, within the escrow.
    let policyGrant: Hex | undefined;
    let grantUrl: string | undefined;
    try {
      const pg = await recordTaskGrant(net, owner, {
        taskId: id,
        agent: agent.evm as Hex,
        capabilities: input.capabilities.map((cid) => ({ id: cid, version: CAPABILITIES.find((c) => c.id === cid)?.version ?? "1.0.0" })),
        budgetWei: parseEther(input.budgetQor),
        perCallWei: parseEther(input.perCallQor),
        maxCalls: input.maxCalls,
        expiresAt,
      });
      policyGrant = pg.grantHash;
      grantUrl = pg.url;
      patch({ policyGrant, grantUrl });
      const left = pg.leftOut.length ? ` (not registered on chain, so left out: ${pg.leftOut.map((c) => c.id).join(", ")})` : "";
      step("policy-grant", `Task grant recorded in PolicyManager: ${policyGrant.slice(0, 10)}…${left}`, grantUrl);
    } catch (e) {
      step("policy-grant-failed", `No on-chain task grant (${e instanceof Error ? e.message : String(e)}); the agent runs alone on the gateway grant`);
    }

    const g = await sendGrant(
      net,
      owner,
      ctx.gatewayUrl,
      id,
      { agent: agent.cosmos, capabilities: input.capabilities, maxCalls: input.maxCalls, expiresAt, ...(policyGrant ? { policyGrant } : {}) },
      ctx.gatewayFetch,
    );
    if (!g.ok) throw new Error(`the gateway refused the grant: ${g.reason}`);
    step("grant", `Signed ML-DSA-87 grant sent to the gateway: ${input.capabilities.join(", ")}, max ${input.maxCalls} calls`);

    patch({ status: "running" });
    step("running", policyGrant ? "Lead agent started with its own keys; it plans and delegates to its team" : "Agent started with its own keys (hosted: same function, separate signing keys)");
    const delivery = hostedDeliverConfig(process.env, owner);
    const base = windowTargets(escrow, delivery);
    const targets = policyGrant ? teamWindowTargets(net, base) : base;
    const extra = deliveryTxs(delivery, 2) + (policyGrant ? 2 : 0);
    if (!(await windowReady(net, agent, targets, (policyGrant ? TEAM_TXS : 6) + extra))) {
      const r = await openWindow(net, agent, { blocks: 1200, maxTxs: 12 + extra, perTxGas: policyGrant ? 400_000n : 500_000n, allowedTargets: targets });
      if (r.code !== 0) throw new Error(`could not open the agent's window: ${r.rawLog}`);
      const scope = [policyGrant ? "PolicyManager" : "", "TaskEscrow", delivery ? "DeliverableRegistry, DeliverableData" : ""].filter(Boolean).join(", ");
      step("agent-window", `Agent opened its own scoped window (${scope} only)`, txUrl(net, r.transactionHash));
    }

    const calls: PaidCall[] = [];
    const record = (c: PaidCall & { url?: string; gasUsed?: string }) => {
      const entry: Settlement = c.txHash
        ? { capability: c.capability, amountWei: c.amountWei, txHash: c.txHash, url: c.url ?? txUrl(net, c.txHash), ...(c.gasUsed ? { gasUsed: c.gasUsed } : {}), ...(c.role ? { role: c.role } : {}) }
        : { capability: c.capability, amountWei: c.amountWei, reason: c.error, ...(c.role ? { role: c.role } : {}) };
      settlements.push(entry);
      patch({ settlements: [...settlements] });
      const who = c.role && c.role !== "lead" ? `${c.role} agent's ` : "";
      step(c.txHash ? "settled" : "refused", c.txHash ? `${who}${c.capability} paid from escrow, receipt verified on chain` : `${who}${c.capability} refused: ${c.error}`, entry.url);
    };
    let result: Pick<TeamResult, "deck" | "competitors" | "research" | "analysis" | "mode"> & { team?: TeamResult["team"] };
    if (policyGrant) {
      // The team: the lead delegates on chain, children call tools, the lead settles.
      const team = await runTeamTask({
        net,
        lead: agent,
        escrow,
        taskId: id,
        rootGrant: policyGrant,
        ...(grantUrl ? { rootGrantUrl: grantUrl } : {}),
        goal: input.goal,
        gatewayUrl: ctx.gatewayUrl,
        fetchImpl: ctx.gatewayFetch,
        ...(input.competitors?.length ? { competitors: input.competitors } : {}),
        ...(spreadsheet ? { spreadsheet } : {}),
        escalation: "simulate",
        onTeam: (t) => patch({ team: t as unknown as TaskRecord["team"] }),
        onEvent: (e) => step(e.kind, e.message, e.url),
        onSettled: record,
      });
      calls.push(...team.calls);
      result = team;
    } else {
      const gateway = new GatewayClient(ctx.gatewayUrl, agent, net.chainId, id, ctx.gatewayFetch);
      const single = await runPlanner(input.goal, gateway, {
        competitors: input.competitors,
        onEvent: (e) => e.kind !== "done" && step(e.kind, e.message),
      });
      step("settling", `Settling ${single.receipts.length} receipts on chain (pqcVerify)`);
      for (const r of single.receipts) {
        const s = await settleReceipt(net, agent, escrow, r);
        const c: PaidCall = { capability: r.capability, amountWei: r.amountWei, receiptId: r.receiptId, ...(s.ok ? { txHash: s.txHash } : { error: s.reason }) };
        calls.push(c);
        record({ ...c, ...(s.ok ? { gasUsed: s.gasUsed.toString() } : {}) });
      }
      result = single;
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
      ...(result.analysis ? { analysis: result.analysis } : {}),
      ...(result.team ? { team: result.team } : {}),
    });
    // Sealed delivery: each file becomes a token minted to the owner; the plain files are
    // streamed only when it is off, or as a fallback when anchoring failed.
    const sealed = delivery
      ? await sealAndAnchor(net, agent, delivery, { taskId: id, owner: owner.evm as Hex, files: [fileFromPath(files.reportPath), fileFromPath(files.pptxPath)] }, step).catch(
          (e: unknown) => {
            const reason = e instanceof Error ? e.message : String(e);
            step("anchor-failed", `Sealed delivery failed, sending the plain files instead: ${reason}`);
            return { anchored: [], sealed: [], failed: [{ name: "all", reason }] };
          },
        )
      : undefined;
    for (const d of sealed?.anchored ?? []) emit({ type: "deliverable", deliverable: d });
    if (sealed?.anchored.length) patch({ anchored: sealed.anchored });
    if (!sealed || sealed.failed.length) {
      emit({ type: "files", pptxBase64: readFileSync(files.pptxPath).toString("base64"), report: readFileSync(files.reportPath, "utf8") });
    }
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
