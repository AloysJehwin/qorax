/**
 * The Qorax agent. It holds only its own keys (apps/agent/.env): never the owner's
 * phrase, never a provider or model API key. Everything it can spend is bounded on chain.
 *
 *   pnpm agent run "<goal>" [--competitors A,B,C]   plan, call tools, settle, write the deck
 *   pnpm agent whoami                    addresses, ML-DSA-87 key, EVM window
 *   pnpm agent register                  register the agent account's ML-DSA-87 key (once)
 *   pnpm agent link-proof                print the proof the owner needs to link the spending key
 *   pnpm agent window                    open the agent's OWN scoped window: TaskEscrow only
 *   pnpm agent invoke <capability> [json]   call one tool through the gateway (signed ML-DSA-87)
 *   pnpm agent settle <receipt.json>     TaskEscrow.charge with a gateway receipt (EVM lane)
 *   pnpm agent pay <qor1...> <QOR> [memo]   pay from the owner's account, inside its spending rules
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Address } from "viem";
import {
  AGENT_ENV,
  accountFromEnv,
  agentKeyFromHex,
  agentLinkProof,
  agentPay,
  formatUqor,
  loadEnv,
  openWindow,
  pqcKeyState,
  qorToUqor,
  qoreNetwork,
  registerPqcKey,
  txUrl,
  windowStatus,
} from "@qorax/core";
import { writeDeliverables, type PaidCall } from "./deliverable.ts";
import { settleReceipt } from "./escrow.ts";
import { GatewayClient, type SignedReceipt } from "./gateway-client.ts";
import { runPlanner } from "./planner.ts";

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
/** pnpm runs this inside apps/agent; resolve paths from where the user typed the command. */
const userPath = (p: string) => resolve(process.env.INIT_CWD ?? process.cwd(), p);

const DEFAULT_GOAL =
  "Research the pricing of my competitors Notion, Asana and ClickUp, and prepare a short presentation recommending how to price our product.";

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async run(args) {
    const json = args.includes("--json");
    const c = args.indexOf("--competitors");
    const competitors = c >= 0 ? (args[c + 1] ?? "").split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    const goal = args.filter((a, i) => !a.startsWith("--") && (c < 0 || i !== c + 1)).join(" ").trim() || DEFAULT_GOAL;
    const taskId = need("TASK_ID");
    const escrow = need("ESCROW_ADDRESS") as Address;
    const a = await agent();
    const gateway = new GatewayClient(gatewayUrl(), a, net.chainId, taskId);
    /** --json: one JSON object per line, for the control API; otherwise readable text. */
    const emit = (o: Record<string, unknown> & { type: string }, text: string) => console.log(json ? JSON.stringify(o) : text);

    emit({ type: "start", goal, taskId }, `goal   ${goal}\ntask   ${taskId}\n`);

    // The agent's own scoped window: opened with its own key, limited to TaskEscrow.
    const w = await windowStatus(net, a.cosmos);
    const scoped = w.allowedTargets.map((t) => t.toLowerCase()).includes(escrow.toLowerCase());
    if (!w.live || w.remainingTxs < 6n || !scoped) {
      const res = await openWindow(net, a, { blocks: 1200, maxTxs: 12, perTxGas: 500_000n, allowedTargets: [escrow] });
      if (res.code !== 0) throw new Error(`could not open the agent's window: ${res.rawLog}`);
      emit(
        { type: "window", txHash: res.transactionHash, url: txUrl(net, res.transactionHash) },
        `  window   opened: 12 txs, TaskEscrow only  ${txUrl(net, res.transactionHash)}`,
      );
    }

    const result = await runPlanner(goal, gateway, {
      competitors,
      onEvent: (e) => emit({ type: "event", kind: e.kind, message: e.message }, `  ${e.kind.padEnd(8)} ${e.message}`),
    });

    emit({ type: "settling", count: result.receipts.length }, `\nsettling ${result.receipts.length} gateway receipts in TaskEscrow (pqcVerify on chain)`);
    const calls: PaidCall[] = [];
    for (const r of result.receipts) {
      const s = await settleReceipt(net, a, escrow, r);
      calls.push({ capability: r.capability, amountWei: r.amountWei, receiptId: r.receiptId, ...(s.ok ? { txHash: s.txHash } : { error: s.reason }) });
      emit(
        s.ok
          ? { type: "settled", capability: r.capability, amountWei: r.amountWei, txHash: s.txHash, gasUsed: s.gasUsed.toString(), url: txUrl(net, s.txHash) }
          : { type: "refused", capability: r.capability, amountWei: r.amountWei, reason: s.reason },
        `  ${r.capability.padEnd(22)} ${s.ok ? `SETTLED  gas ${s.gasUsed}  ${txUrl(net, s.txHash)}` : `REFUSED: ${s.reason}`}`,
      );
    }

    const out = resolve(appDir, "out", taskId.slice(0, 18));
    const files = await writeDeliverables(out, { goal, deck: result.deck, competitors: result.competitors, calls, net, taskId, escrow, mode: result.mode, research: result.research });
    emit(
      { type: "done", mode: result.mode, modelTurns: result.modelTurns, deckTitle: result.deck.title, slides: result.deck.slides.length, dir: out },
      `\ndeliverables (${result.mode === "claude" ? `planned by Claude in ${result.modelTurns} turns` : "scripted plan"}):\n  ${files.pptxPath}\n  ${files.reportPath}`,
    );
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
    const escrow = need("ESCROW_ADDRESS");
    // Enough for one run: a settlement per model turn and tool call (~0.34M gas each).
    const res = await openWindow(net, await agent(), { blocks: 1200, maxTxs: 12, perTxGas: 500_000n, allowedTargets: [escrow] });
    console.log(res.code === 0 ? `window opened: 1200 blocks, 12 txs, target ${escrow} only` : `REFUSED ${res.code}: ${res.rawLog}`);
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
  console.error('Use: run "<goal>" | whoami | register | link-proof | window | invoke <capability> [json] | settle <receipt.json> | pay <to> <QOR> [memo]');
  process.exit(1);
}
command(rest).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
