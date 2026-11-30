/**
 * The Qorax agent. It holds only its own keys (apps/agent/.env): never the owner's
 * phrase, never a provider API key. Everything it can spend is bounded on chain.
 *
 *   pnpm agent whoami                    addresses, ML-DSA-87 key, EVM window
 *   pnpm agent register                  register the agent account's ML-DSA-87 key (once)
 *   pnpm agent link-proof                print the proof the owner needs to link the spending key
 *   pnpm agent window                    open the agent's OWN scoped window: TaskEscrow only
 *   pnpm agent invoke <capability> [json]   call a tool through the gateway (signed ML-DSA-87)
 *   pnpm agent settle <receipt.json>     TaskEscrow.charge with a gateway receipt (EVM lane)
 *   pnpm agent pay <qor1...> <QOR> [memo]   pay from the owner's account, inside its spending rules
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  AGENT_ENV,
  accountFromEnv,
  agentKeyFromHex,
  agentLinkProof,
  agentPay,
  classifyEvmWindowRejection,
  evmChain,
  formatUqor,
  loadEnv,
  openWindow,
  pqcKeyState,
  qorToUqor,
  qoreNetwork,
  registerPqcKey,
  signEnvelope,
  taskEscrowAbi,
  txUrl,
  windowStatus,
} from "@qorax/core";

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

function revertReason(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.reason ?? r.shortMessage;
    const w = classifyEvmWindowRejection(e);
    if (w) return `EVM window: ${w} (run: pnpm agent window)`;
    return e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async whoami() {
    const a = await agent();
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
    const res = await openWindow(net, await agent(), { blocks: 600, maxTxs: 5, perTxGas: 1_500_000n, allowedTargets: [escrow] });
    console.log(res.code === 0 ? `window opened: 600 blocks, 5 txs, target ${escrow} only` : `REFUSED ${res.code}: ${res.rawLog}`);
    console.log(`  ${txUrl(net, res.transactionHash)}`);
  },

  async invoke([capability, json]) {
    if (!capability) throw new Error("Use: pnpm agent invoke <capability> [json-input]");
    const a = await agent();
    const envelope = signEnvelope(a, {
      chainId: net.chainId,
      to: "gateway",
      type: "invoke",
      taskId: need("TASK_ID"),
      body: { capability, input: json ? JSON.parse(json) : {} },
    });
    const res = await fetch(`${env("GATEWAY_URL") ?? "http://localhost:8787"}/v1/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope),
    });
    const body = (await res.json()) as { ok: boolean; reason?: string; result?: unknown; receipt?: { receiptId: string } };
    if (!body.ok) {
      console.log(`BLOCKED by the gateway (${res.status}): ${body.reason}`);
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(body.result, null, 2));
    if (body.receipt) {
      const dir = resolve(appDir, ".receipts");
      mkdirSync(dir, { recursive: true });
      const file = resolve(dir, `${body.receipt.receiptId}.json`);
      writeFileSync(file, JSON.stringify(body.receipt, null, 2));
      console.log(`\nreceipt saved: ${file}\nsettle it with: pnpm agent settle ${file}`);
    }
  },

  async settle([file]) {
    if (!file) throw new Error("Use: pnpm agent settle <receipt.json>");
    // pnpm runs this inside apps/agent; resolve the path from where the user typed the command.
    const path = resolve(process.env.INIT_CWD ?? process.cwd(), file);
    const r = JSON.parse(readFileSync(path, "utf8")) as { taskId: Hex; receiptId: Hex; provider: Address; amountWei: string; resultHash: Hex; signature: Hex };
    const a = await agent();
    const chain = evmChain(net);
    const wallet = createWalletClient({ account: privateKeyToAccount(a.privateKey as Hex), chain, transport: http() });
    const pub = createPublicClient({ chain, transport: http() });
    const call = {
      account: wallet.account,
      address: need("ESCROW_ADDRESS") as Address,
      abi: taskEscrowAbi,
      functionName: "charge",
      args: [r.taskId, r.receiptId, r.provider, BigInt(r.amountWei), r.resultHash, r.signature],
    } as const;
    try {
      // Simulate first: a refusal (bad signature, replay, cap...) shows its reason and costs nothing.
      await pub.simulateContract(call);
      // The chain bills at least half the gas limit, so size it from an estimate, not a guess.
      const gas = ((await pub.estimateContractGas(call)) * 13n) / 10n;
      const hash = await wallet.writeContract({ ...call, gas });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      console.log(`${receipt.status === "success" ? "SETTLED" : "REVERTED"}  gas ${receipt.gasUsed}  ${txUrl(net, hash)}`);
    } catch (e) {
      console.log(`REFUSED: ${revertReason(e)}`);
      process.exitCode = 1;
    }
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
const run = commands[cmd];
if (!run) {
  console.error("Use: whoami | register | link-proof | window | invoke <capability> [json] | settle <receipt.json> | pay <to> <QOR> [memo]");
  process.exit(1);
}
run(rest).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
