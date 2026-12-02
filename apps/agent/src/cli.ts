/**
 * The Qorax agent. It holds only its own keys (apps/agent/.env): never the owner's
 * phrase, never a provider or model API key. Everything it can spend is bounded on chain.
 *
 *   pnpm agent run "<goal>" [--competitors A,B,C]   plan, call tools, settle, write the deck
 *        [--grant <hash> [--grant-url <tx>]]  run as a team under the task's PolicyManager grant
 *        [--spreadsheet <file.csv|xlsx>]       only the analysis agent receives it (team runs)
 *        [--escalation off|simulate|send]      the deliberate over-budget delegation (default simulate)
 *        [--revoke-check]                      revoke the research agent's grant afterwards, show the refusal
 *   pnpm agent whoami                    addresses, ML-DSA-87 key, EVM window
 *   pnpm agent register                  register the agent account's ML-DSA-87 key (once)
 *   pnpm agent link-proof                print the proof the owner needs to link the spending key
 *   pnpm agent window                    open the agent's OWN scoped window: TaskEscrow only
 *   pnpm agent invoke <capability> [json]   call one tool through the gateway (signed ML-DSA-87)
 *   pnpm agent settle <receipt.json>     TaskEscrow.charge with a gateway receipt (EVM lane)
 *   pnpm agent pay <qor1...> <QOR> [memo]   pay from the owner's account, inside its spending rules
 *   pnpm agent x402 <capability> '<json>' [--replay]   pay per call (HTTP 402, qorechain-exact scheme):
 *                                        pays the gateway's price from the agent's own account
 *                                        (at most X402_MAX_QOR, default 1), then --replay shows the
 *                                        same payment refused a second time
 *   pnpm agent discover-and-call <capability> '<json>' [--version v] [--endpoint url] [--max-qor n]
 *                                        the x402 agent registry end to end: find the capability in
 *                                        CapabilityRegistry, verify its manifest on chain, follow the
 *                                        provider's 402, check its terms against the chain, pay, call
 *   pnpm agent deliver <file...> [--no-anchor]   seal files to the owner, post them on chain, anchor them
 *
 * Sealed delivery is on by default with the built-in testnet contracts; SEALED_DELIVERY=off
 * turns it off (see docs/deliverables.md).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Address, Hex } from "viem";
import {
  AGENT_ENV,
  accountFromEnv,
  agentKeyFromHex,
  agentLinkProof,
  agentPay,
  decodePaymentResponse,
  discoverAndCall,
  l2Client,
  formatUqor,
  loadEnv,
  openWindow,
  pqcKeyState,
  qorToUqor,
  qoreNetwork,
  readEscrowTask,
  registerPqcKey,
  registryClient,
  signX402Payment,
  txUrl,
  uqorToWei,
  windowStatus,
  x402Fetch,
  type PaymentRequirements,
} from "@qorax/core";
import { checkSpreadsheet } from "./analysis.ts";
import { deliverConfigFromEnv, deliveryTxs, fileFromPath, sealAndAnchor, windowAdmits, windowTargets } from "./anchor.ts";
import { writeDeliverables, type PaidCall } from "./deliverable.ts";
import { settleReceipt } from "./escrow.ts";
import { GatewayClient, type SignedReceipt } from "./gateway-client.ts";
import { runPlanner } from "./planner.ts";
import { TEAM_TXS, runTeamTask, teamWindowTargets, windowReady } from "./run-team.ts";
import type { TeamResult } from "./team.ts";

const appDir = resolve(import.meta.dirname, "..");
loadEnv(resolve(appDir, ".env"));
const net = qoreNetwork();
const env = (k: string): string | undefined => process.env[k]?.trim() || undefined;
const need = (k: string): string => {
  const v = env(k);
  if (!v) throw new Error(`Set ${k} in apps/agent/.env`);
  return v;
};
const agent = () => accountFromEnv(AGENT_ENV);
const spendingKey = () => agentKeyFromHex(need("AGENT_ED25519_KEY"));
const gatewayUrl = () => env("GATEWAY_URL") ?? "http://localhost:8787";
/** Sealed delivery (off unless DELIVERABLE_REGISTRY_ADDRESS is set); sealed blobs are kept in <repo>/.deliverables. */
const deliverConfig = () => deliverConfigFromEnv(process.env, { storeDir: resolve(appDir, "../../.deliverables") });
/** pnpm runs this inside apps/agent; resolve paths from where the user typed the command. */
const userPath = (p: string) => resolve(process.env.INIT_CWD ?? process.cwd(), p);

const DEFAULT_GOAL =
  "Research the pricing of my competitors Notion, Asana and ClickUp, and prepare a short presentation recommending how to price our product.";

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async run(args) {
    const json = args.includes("--json");
    // Flags that take a value; everything else that is not a flag is the goal.
    const valued = ["--competitors", "--spreadsheet", "--grant", "--grant-url", "--escalation"];
    const flag = (name: string) => {
      const i = args.indexOf(name);
      return i >= 0 ? args[i + 1] : undefined;
    };
    const competitors = flag("--competitors")?.split(",").map((s) => s.trim()).filter(Boolean);
    const goal = args.filter((a, i) => !a.startsWith("--") && !valued.includes(args[i - 1] ?? "")).join(" ").trim() || DEFAULT_GOAL;
    const taskId = need("TASK_ID");
    const escrow = need("ESCROW_ADDRESS") as Address;
    // The task's root grant in PolicyManager: with it, the agent runs as a team (team.ts).
    const rootGrant = (flag("--grant") ?? env("GRANT_HASH")) as Hex | undefined;
    const sheetPath = flag("--spreadsheet");
    const spreadsheet = sheetPath ? { name: basename(sheetPath), bytes: readFileSync(userPath(sheetPath)) } : undefined;
    const sheetProblem = spreadsheet && checkSpreadsheet(spreadsheet);
    if (sheetProblem) throw new Error(sheetProblem);
    const escalation = (flag("--escalation") ?? env("TEAM_ESCALATION") ?? "simulate") as "off" | "simulate" | "send";
    if (!["off", "simulate", "send"].includes(escalation)) throw new Error("--escalation must be off, simulate or send");
    const a = await agent();
    const gateway = new GatewayClient(gatewayUrl(), a, net.chainId, taskId);
    /** --json: one JSON object per line, for the control API; otherwise readable text. */
    const emit = (o: Record<string, unknown> & { type: string }, text: string) => (json ? console.log(JSON.stringify(o)) : text && console.log(text));

    emit({ type: "start", goal, taskId }, `goal   ${goal}\ntask   ${taskId}\n`);

    // The agent's own scoped window: opened with its own key, limited to TaskEscrow (and,
    // with sealed delivery on, DeliverableRegistry and DeliverableData; for a team run, also
    // PolicyManager, where the lead delegates its children's grants).
    const delivery = deliverConfig();
    const base = windowTargets(escrow, delivery);
    const targets = rootGrant ? teamWindowTargets(net, base) : base;
    const extra = deliveryTxs(delivery, 2) + (rootGrant ? 2 : 0);
    if (!(await windowReady(net, a, targets, (rootGrant ? TEAM_TXS : 6) + extra))) {
      // A team run's transactions (delegate, revoke, charge) each stay under 400k gas.
      const res = await openWindow(net, a, { blocks: 1200, maxTxs: 12 + extra, perTxGas: rootGrant ? 400_000n : 500_000n, allowedTargets: targets });
      if (res.code !== 0) throw new Error(`could not open the agent's window: ${res.rawLog}`);
      const scope = [rootGrant ? "PolicyManager" : "", "TaskEscrow", delivery ? "DeliverableRegistry, DeliverableData" : ""].filter(Boolean).join(", ");
      emit(
        { type: "window", txHash: res.transactionHash, url: txUrl(net, res.transactionHash), scope },
        `  window   opened: ${12 + extra} txs, ${scope} only  ${txUrl(net, res.transactionHash)}`,
      );
    }

    let result: Pick<TeamResult, "deck" | "competitors" | "research" | "analysis" | "mode" | "modelTurns"> & { team?: TeamResult["team"] };
    const calls: PaidCall[] = [];
    const onSettled = (c: PaidCall & { url?: string; gasUsed?: string }) =>
      emit(
        c.txHash
          ? { type: "settled", capability: c.capability, role: c.role, amountWei: c.amountWei, txHash: c.txHash, gasUsed: c.gasUsed, url: c.url }
          : { type: "refused", capability: c.capability, role: c.role, amountWei: c.amountWei, reason: c.error },
        `  ${(c.role ?? "").padEnd(12)} ${c.capability.padEnd(22)} ${c.txHash ? `SETTLED  gas ${c.gasUsed}  ${c.url}` : `REFUSED: ${c.error}`}`,
      );
    if (rootGrant) {
      const team = await runTeamTask({
        net,
        lead: a,
        escrow,
        taskId: taskId as Hex,
        rootGrant,
        ...(flag("--grant-url") ? { rootGrantUrl: flag("--grant-url")! } : {}),
        goal,
        gatewayUrl: gatewayUrl(),
        ...(competitors?.length ? { competitors } : {}),
        ...(spreadsheet ? { spreadsheet } : {}),
        escalation,
        revokeCheck: args.includes("--revoke-check") || env("TEAM_REVOKE_CHECK") === "1",
        onTeam: (t) => emit({ type: "team", team: t }, ""),
        onEvent: (e) => emit({ type: "event", kind: e.kind, message: e.message, ...(e.url ? { url: e.url } : {}) }, `  ${e.kind.padEnd(9)} ${e.message}${e.url ? `  ${e.url}` : ""}`),
        onSettled,
      });
      calls.push(...team.calls);
      result = team;
    } else {
      if (spreadsheet) throw new Error("a spreadsheet needs a team run: pass --grant <the task's PolicyManager grant>");
      const single = await runPlanner(goal, gateway, {
        competitors,
        onEvent: (e) => emit({ type: "event", kind: e.kind, message: e.message }, `  ${e.kind.padEnd(8)} ${e.message}`),
      });
      emit({ type: "settling", count: single.receipts.length }, `\nsettling ${single.receipts.length} gateway receipts in TaskEscrow (pqcVerify on chain)`);
      for (const r of single.receipts) {
        const s = await settleReceipt(net, a, escrow, r);
        const c: PaidCall = { capability: r.capability, amountWei: r.amountWei, receiptId: r.receiptId, ...(s.ok ? { txHash: s.txHash } : { error: s.reason }) };
        calls.push(c);
        onSettled({ ...c, ...(s.ok ? { url: txUrl(net, s.txHash), gasUsed: s.gasUsed.toString() } : {}) });
      }
      result = single;
    }

    const out = resolve(appDir, "out", taskId.slice(0, 18));
    const files = await writeDeliverables(out, {
      goal,
      deck: result.deck,
      competitors: result.competitors,
      calls,
      net,
      taskId,
      escrow,
      mode: result.mode,
      research: result.research,
      ...(result.analysis ? { analysis: result.analysis } : {}),
      ...(result.team ? { team: result.team } : {}),
    });
    if (delivery) {
      // The deliverable is a token, not a download: sealed to the owner, signed, anchored.
      // If sealing cannot start (no owner seal key published, chain unreachable), the plain
      // files written above are still the deliverable; the run does not fail for it.
      const step = (kind: string, message: string, url?: string) =>
        emit({ type: "event", kind, message, ...(url ? { url } : {}) }, `  ${kind.padEnd(8)} ${message}${url ? `  ${url}` : ""}`);
      try {
        const task = await readEscrowTask(net, escrow, taskId as Hex);
        if (!task) throw new Error("TaskEscrow has no such task, so there is no owner to deliver to");
        const r = await sealAndAnchor(net, a, delivery, { taskId: taskId as Hex, owner: task.owner, files: [fileFromPath(files.reportPath), fileFromPath(files.pptxPath)] }, step);
        for (const d of r.anchored) {
          emit({ type: "deliverable", ...d }, `  token #${d.tokenId}  ${d.name}  ${d.uri}  ${d.explorer}`);
        }
      } catch (e) {
        step("anchor-failed", `Sealed delivery did not run, the plain files are the deliverable: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    emit(
      { type: "done", mode: result.mode, modelTurns: result.modelTurns, deckTitle: result.deck.title, slides: result.deck.slides.length, dir: out },
      `\ndeliverables (${result.mode === "claude" ? `planned by Claude in ${result.modelTurns} turns` : "scripted plan"}):\n  ${files.pptxPath}\n  ${files.reportPath}`,
    );
  },

  async deliver(args) {
    const paths = args.filter((x) => !x.startsWith("--"));
    if (!paths.length) throw new Error("Use: pnpm agent deliver <file...> [--no-anchor]");
    const anchor = !args.includes("--no-anchor");
    // --no-anchor only seals and posts (DeliverableData), e.g. before the registry exists.
    const delivery = anchor
      ? deliverConfig()
      : deliverConfigFromEnv({ ...process.env, DELIVERABLE_REGISTRY_ADDRESS: env("DELIVERABLE_REGISTRY_ADDRESS") ?? `0x${"0".repeat(40)}` }, {
          storeDir: resolve(appDir, "../../.deliverables"),
        });
    if (!delivery) throw new Error("Set DELIVERABLE_REGISTRY_ADDRESS (or pass --no-anchor to only seal and post)");
    const a = await agent();
    const taskId = (env("TASK_ID") ?? `0x${"0".repeat(64)}`) as Hex;
    const owner = anchor ? (await readEscrowTask(net, need("ESCROW_ADDRESS") as Address, taskId))?.owner : ((env("OWNER_EVM_ADDRESS") ?? `0x${"0".repeat(40)}`) as Address);
    if (!owner) throw new Error("TaskEscrow has no task TASK_ID");
    const targets = [...(anchor ? [delivery.registry] : []), ...(delivery.data ? [delivery.data] : [])];
    const w = await windowStatus(net, a.cosmos);
    if (targets.length && (!w.live || w.remainingTxs < BigInt(paths.length * 2) || !windowAdmits(w.allowedTargets, targets))) {
      // Keep TaskEscrow in scope so the next run is not cut off.
      const escrow = env("ESCROW_ADDRESS");
      const all = [...new Set([...(escrow ? [escrow] : []), ...targets])];
      const res = await openWindow(net, a, { blocks: 600, maxTxs: 12, perTxGas: 500_000n, allowedTargets: all });
      if (res.code !== 0) throw new Error(`could not open the agent's window: ${res.rawLog}`);
      console.log(`window   opened: 12 txs, targets ${all.join(", ")}  ${txUrl(net, res.transactionHash)}`);
    }
    const r = await sealAndAnchor(net, a, delivery, { taskId, owner, files: paths.map((p) => fileFromPath(userPath(p))), anchor }, (kind, message, url) =>
      console.log(`${kind.padEnd(8)} ${message}${url ? `  ${url}` : ""}`),
    );
    for (const s of [...r.anchored, ...r.sealed]) console.log(JSON.stringify(s));
    if (r.failed.length) process.exitCode = 1;
  },

  async whoami(args) {
    const a = await agent();
    if (args.includes("--json")) {
      const w = await windowStatus(net, a.cosmos);
      console.log(
        JSON.stringify({
          evm: a.evm,
          cosmos: a.cosmos,
          pqcKey: await pqcKeyState(net, a),
          window: { found: w.found, live: w.live, remainingTxs: w.remainingTxs.toString(), allowedTargets: w.allowedTargets },
          spendingKey: env("AGENT_ED25519_KEY") ? Buffer.from(spendingKey().publicKey).toString("hex") : null,
          taskId: env("TASK_ID") ?? null,
        }),
      );
      return;
    }
    console.log(`agent account   ${a.evm}  (${a.cosmos})`);
    console.log(`ML-DSA-87 key   ${await pqcKeyState(net, a)}`);
    const w = await windowStatus(net, a.cosmos);
    console.log(`EVM window      ${w.found ? `${w.live ? "live" : "not usable"}, ${w.remainingTxs} txs left, targets ${w.allowedTargets.join(", ") || "any"}` : "none"}`);
    if (env("AGENT_ED25519_KEY")) console.log(`spending key    ed25519 ${Buffer.from(spendingKey().publicKey).toString("hex").slice(0, 16)}...`);
    console.log(`task            ${env("TASK_ID") ?? "(TASK_ID not set)"}`);
  },

  async register() {
    const res = await registerPqcKey(net, await agent());
    console.log(res ? `${res.code === 0 ? "registered" : `REFUSED ${res.code}: ${res.rawLog}`}  ${txUrl(net, res.transactionHash)}` : "already registered");
  },

  async "link-proof"() {
    const proof = agentLinkProof(net, need("OWNER_ADDRESS"), spendingKey());
    console.log(JSON.stringify(proof));
    console.error("\nGive this line to the owner: pnpm task link '<proof>' ...  (it contains no secret)");
  },

  async window() {
    const escrow = need("ESCROW_ADDRESS") as Address;
    const delivery = deliverConfig();
    const targets = windowTargets(escrow, delivery);
    // Enough for one run: a settlement per model turn and tool call (~0.34M gas each), plus delivery.
    const maxTxs = 12 + deliveryTxs(delivery, 2);
    const res = await openWindow(net, await agent(), { blocks: 1200, maxTxs, perTxGas: 500_000n, allowedTargets: targets });
    console.log(res.code === 0 ? `window opened: 1200 blocks, ${maxTxs} txs, targets ${targets.join(", ")} only` : `REFUSED ${res.code}: ${res.rawLog}`);
    console.log(`  ${txUrl(net, res.transactionHash)}`);
  },

  async invoke([capability, json]) {
    if (!capability) throw new Error("Use: pnpm agent invoke <capability> [json-input]");
    const gateway = new GatewayClient(gatewayUrl(), await agent(), net.chainId, need("TASK_ID"));
    const r = await gateway.invoke(capability, json ? JSON.parse(json) : {});
    if (!r.ok) {
      console.log(`BLOCKED by the gateway (${r.status}): ${r.reason}`);
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(r.result, null, 2));
    if (r.receipt) {
      const dir = resolve(appDir, ".receipts");
      mkdirSync(dir, { recursive: true });
      const file = resolve(dir, `${r.receipt.receiptId}.json`);
      writeFileSync(file, JSON.stringify(r.receipt, null, 2));
      console.log(`\nreceipt saved: ${file}\nsettle it with: pnpm agent settle ${file}`);
    }
  },

  async settle([file]) {
    if (!file) throw new Error("Use: pnpm agent settle <receipt.json>");
    const r = JSON.parse(readFileSync(userPath(file), "utf8")) as SignedReceipt;
    const s = await settleReceipt(net, await agent(), need("ESCROW_ADDRESS") as Address, r);
    console.log(s.ok ? `SETTLED  gas ${s.gasUsed}  ${txUrl(net, s.txHash)}` : `REFUSED: ${s.reason}`);
    if (!s.ok) process.exitCode = 1;
  },

  async x402(args) {
    const replay = args.includes("--replay");
    const [capability, json = "{}"] = args.filter((x) => !x.startsWith("--"));
    if (!capability) throw new Error("Use: pnpm agent x402 <capability> '<json-input>' [--replay]");
    JSON.parse(json); // fail early on bad input, before paying
    const a = await agent();
    const url = `${gatewayUrl()}/x402/${capability}`;
    const maxQor = env("X402_MAX_QOR") ?? "1";
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: json };
    let requirement: PaymentRequirements | undefined;
    let txHash: Hex | undefined;
    let header: string | undefined;

    console.log(`agent ${a.evm}  ->  POST ${url}`);
    const res = await x402Fetch(url, init, {
      net,
      account: a,
      maxAmountWei: uqorToWei(qorToUqor(maxQor)),
      onEvent: (e) => {
        if (e.type === "required") {
          requirement = e.requirement;
          console.log(`  402      price ${formatUqor(BigInt(e.requirement.maxAmountRequired) / 10n ** 12n)} to ${e.requirement.payTo} (scheme ${e.requirement.scheme}, limit ${maxQor} QOR)`);
        } else if (e.type === "window") console.log(`  window   opened for the payment  ${e.url}`);
        else if (e.type === "paid") {
          txHash = e.txHash;
          console.log(`  paid     ${e.amountWei} wei  ${e.url}`);
        } else if (e.type === "sent") header = e.header;
        else if (e.type === "retry") console.log(`  retry    ${e.reason}`);
      },
    });
    const body = (await res.json()) as { ok?: boolean; reason?: string; error?: string; result?: unknown; receipt?: { receiptId: string; amountWei: string; signature: string } };
    if (res.status !== 200) {
      console.log(`REFUSED ${res.status}: ${body.error ?? body.reason ?? "?"}`);
      process.exitCode = 1;
      return;
    }
    const pr = decodePaymentResponse(res);
    console.log(`  SERVED   200  X-PAYMENT-RESPONSE ${JSON.stringify(pr)}`);
    if (body.receipt) console.log(`  receipt  ${body.receipt.receiptId}  ML-DSA-87 signature ${(body.receipt.signature.length - 2) / 2} bytes`);
    console.log(JSON.stringify(body.result, null, 2));

    if (replay && requirement && txHash && header) {
      console.log("\nreplaying the same payment:");
      const again = await fetch(url, { ...init, headers: { ...init.headers, "x-payment": header } });
      console.log(`  same X-PAYMENT header           ${again.status === 402 ? "REFUSED" : "ACCEPTED"} ${again.status}: ${((await again.json()) as { error?: string }).error ?? ""}`);
      const fresh = signX402Payment(a, net.chainId, requirement, { txHash, amountWei: BigInt(requirement.maxAmountRequired) }, json).header;
      const reuse = await fetch(url, { ...init, headers: { ...init.headers, "x-payment": fresh } });
      console.log(`  same tx, freshly signed envelope ${reuse.status === 402 ? "REFUSED" : "ACCEPTED"} ${reuse.status}: ${((await reuse.json()) as { error?: string }).error ?? ""}`);
    }
  },

  async "discover-and-call"(args) {
    // The x402 agent registry, end to end: discover on chain, verify, follow the 402, check
    // its terms against the chain, pay from the agent's own account, call.
    const flag = (name: string) => {
      const i = args.indexOf(name);
      return i >= 0 ? args[i + 1] : undefined;
    };
    const flagged = new Set(["--version", "--endpoint", "--max-qor"].flatMap((f) => (args.includes(f) ? [args.indexOf(f) + 1] : [])));
    const [capability, json = "{}"] = args.filter((x, i) => !x.startsWith("--") && !flagged.has(i));
    if (!capability) throw new Error("Use: pnpm agent discover-and-call <capability> '<json-input>' [--version v] [--endpoint url] [--max-qor n]");
    const input = JSON.parse(json) as unknown; // fail early on bad input, before paying
    const a = await agent();
    const reg = registryClient(net);
    const maxQor = flag("--max-qor") ?? env("X402_MAX_QOR") ?? "1";
    const short = (h: string) => `${h.slice(0, 10)}...${h.slice(-6)}`;
    console.log(`agent ${a.evm}  discovering ${capability} in CapabilityRegistry ${reg.addresses.capabilityRegistry}`);
    const r = await discoverAndCall(reg, {
      capabilityId: capability,
      version: flag("--version"),
      input,
      endpoint: flag("--endpoint"),
      payer: { net, account: a, maxAmountWei: uqorToWei(qorToUqor(maxQor)), ...(env("L2_SEQUENCER_URL") ? { l2: { client: l2Client(net, { sequencerUrl: env("L2_SEQUENCER_URL")! }) } } : {}) },
      onEvent: (e) => {
        if (e.type === "found") console.log(`  found    ${e.capabilityId}@${e.version} (${e.status}), ${formatUqor(BigInt(e.priceWei) / 10n ** 12n)}, manifest ${short(e.manifestHash)}`);
        else if (e.type === "verified") console.log(`  verified ${e.checks.filter((c) => c.ok).length}/${e.checks.length} checks against the chain (${e.checks.map((c) => c.name).join(", ")}); pinned: ${e.pinned}`);
        else if (e.type === "provider") console.log(`  provider agent #${e.agentId} ${e.qorAddress}, endpoint ${e.endpoint || "(none)"}\n  call     POST ${e.url}`);
        else if (e.type === "required") console.log(`  402      ${formatUqor(BigInt(e.requirement.maxAmountRequired) / 10n ** 12n)} to ${e.requirement.payTo} (scheme ${e.requirement.scheme}, limit ${maxQor} QOR)`);
        else if (e.type === "terms-match") console.log(`  terms    match the published x402TermsHash ${short(e.x402TermsHash)}: paying`);
        else if (e.type === "window") console.log(`  window   opened for the payment  ${e.url}`);
        else if (e.type === "paid") console.log(`  paid     ${e.amountWei} wei  ${e.url}`);
        else if (e.type === "paid-l2") console.log(`  paid L2  ${e.amountWei} wei, receipt ${e.txId} (voucher total ${e.cumulativeWei} wei)`);
        else if (e.type === "retry") console.log(`  retry    ${e.reason}`);
      },
    });
    const body = r.body as { ok?: boolean; reason?: string; error?: string; result?: unknown; receipt?: { receiptId: string; signature: string }; anchor?: unknown } | string;
    if (!r.paymentTx) {
      console.log(`NOT PAID: ${r.url} answered ${r.status} without a qorechain-exact 402${typeof body === "object" && (body.reason ?? body.error) ? `: ${body.reason ?? body.error}` : ""}`);
      process.exitCode = 1;
      return;
    }
    if (r.status !== 200 || typeof body !== "object") {
      console.log(`REFUSED ${r.status}: ${typeof body === "object" ? (body.error ?? body.reason ?? "?") : body.slice(0, 200)}`);
      process.exitCode = 1;
      return;
    }
    console.log(`  SERVED   200  X-PAYMENT-RESPONSE ${JSON.stringify(r.paymentResponse)}`);
    if (body.receipt) console.log(`  receipt  ${body.receipt.receiptId}  ML-DSA-87 signature ${(body.receipt.signature.length - 2) / 2} bytes`);
    if (body.anchor) console.log(`  anchor   ${JSON.stringify(body.anchor)}`);
    console.log(JSON.stringify(body.result, null, 2));
    if (args.includes("--json")) console.log(JSON.stringify({ type: "x402-call", url: r.url, paymentTx: r.paymentTx, receipt: body.receipt, anchor: body.anchor }));
  },

  async pay([to, qor, ...memo]) {
    if (!to || !qor) throw new Error("Use: pnpm agent pay <qor1...> <QOR> [memo]");
    const uqor = qorToUqor(qor);
    const r = await agentPay(net, { owner: need("OWNER_ADDRESS"), relayer: await agent(), key: spendingKey(), to, uqor, memo: memo.join(" ") || undefined });
    console.log(r.ok ? `PAID ${formatUqor(uqor)} to ${to}  ${txUrl(net, r.txHash!)}` : `REFUSED BY THE CHAIN: ${r.reason}${r.txHash ? `  ${txUrl(net, r.txHash)}` : ""}`);
    if (!r.ok) process.exitCode = 1;
  },
};

const [cmd = "whoami", ...rest] = process.argv.slice(2);
const command = commands[cmd];
if (!command) {
  console.error('Use: run "<goal>" | whoami | register | link-proof | window | invoke <capability> [json] | settle <receipt.json> | pay <to> <QOR> [memo] | x402 <capability> [json] [--replay] | discover-and-call <capability> [json] [--endpoint url] | deliver <file...> [--no-anchor]');
  process.exit(1);
}
command(rest).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
