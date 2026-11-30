/**
 * task: the owner's side of a Qorax task (root .env). The control API (apps/control)
 * does the same through the web console.
 *
 *   pnpm task open <agent-0x> <agent-qor1> [budgetQOR=3] [perCallQOR=1] [hours=1]
 *       deposit the budget in TaskEscrow (EVM, owner's own window) and send the gateway
 *       a signed grant for that agent. Prints TASK_ID for apps/agent/.env.
 *   pnpm task link '<proof-json>' [perTxQOR=1] [dailyQOR=3] [hours=24]
 *       link the agent's spending key to your account with on-chain limits.
 *   pnpm task revoke <agent-ed25519-pubkey-hex>     revoke that key now
 *   pnpm task close <TASK_ID>                       end the task, refund the rest to you
 *
 * Needs ESCROW_ADDRESS, PROVIDER_ADDRESS, GATEWAY_EVM_ADDRESS and GATEWAY_URL in .env;
 * `pnpm wallet window --targets <ESCROW_ADDRESS> --max-qor N` opens the window the EVM calls need.
 */
import { resolve } from "node:path";
import { parseEther, type Address, type Hex } from "viem";
import {
  OWNER_ENV,
  accountFromEnv,
  closeEscrowTask,
  linkAgent,
  loadEnv,
  openEscrowTask,
  qorToUqor,
  qoreNetwork,
  revokeAgent,
  sendGrant,
  txUrl,
  type AgentLinkProof,
} from "@qorax/core";

loadEnv(resolve(".env"));
const net = qoreNetwork();
const need = (k: string): string => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`Set ${k} in .env`);
  return v;
};

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async open([agentEvm, agentQor, budget = "3", perCall = "1", hours = "1"]) {
    if (!agentEvm || !agentQor) throw new Error("Use: pnpm task open <agent-0x> <agent-qor1> [budgetQOR] [perCallQOR] [hours]");
    const owner = await accountFromEnv(OWNER_ENV);
    const expiresAt = BigInt(Math.floor(Date.now() / 1000) + Math.round(Number(hours) * 3600));
    const { taskId, txHash } = await openEscrowTask(net, owner, {
      escrow: need("ESCROW_ADDRESS") as Address,
      agent: agentEvm as Address,
      gateway: need("GATEWAY_EVM_ADDRESS") as Address,
      providers: [need("PROVIDER_ADDRESS") as Address],
      budgetWei: parseEther(budget),
      perCallWei: parseEther(perCall),
      expiresAt,
    });
    console.log(`task opened: ${budget} QOR budget, ${perCall} QOR per call, ${hours} h  ${txUrl(net, txHash)}`);
    const g = await sendGrant(net, owner, need("GATEWAY_URL"), taskId, {
      agent: agentQor,
      capabilities: ["research.competitors", "docs.outline", "model.claude"],
      maxCalls: 20,
      expiresAt: Number(expiresAt),
    });
    console.log(g.ok ? "gateway grant registered (signed ML-DSA-87)" : `gateway refused the grant: ${g.reason}`);
    console.log(`\nPut this in apps/agent/.env:\nTASK_ID=${taskId}`);
  },

  async link([proofJson, perTx = "1", daily = "3", hours = "24"]) {
    if (!proofJson) throw new Error("Use: pnpm task link '<proof-json from pnpm agent link-proof>' [perTxQOR] [dailyQOR] [hours]");
    const owner = await accountFromEnv(OWNER_ENV);
    const proof = JSON.parse(proofJson) as AgentLinkProof;
    const res = await linkAgent(net, owner, proof, { perTxUqor: qorToUqor(perTx), dailyUqor: qorToUqor(daily), expiresInHours: Number(hours) });
    console.log(res.code === 0 ? `agent linked: send only, ${perTx} QOR per payment, ${daily} QOR per day, ${hours} h` : `REFUSED ${res.code}: ${res.rawLog}`);
    console.log(`  ${txUrl(net, res.transactionHash)}`);
  },

  async revoke([pubkeyHex]) {
    if (!pubkeyHex) throw new Error("Use: pnpm task revoke <agent-ed25519-pubkey-hex>");
    const owner = await accountFromEnv(OWNER_ENV);
    const res = await revokeAgent(net, owner, { publicKey: Uint8Array.from(Buffer.from(pubkeyHex.replace(/^0x/, ""), "hex")) });
    console.log(res.code === 0 ? `agent revoked  ${txUrl(net, res.transactionHash)}` : `REFUSED ${res.code}: ${res.rawLog}`);
  },

  async close([taskId]) {
    if (!taskId) throw new Error("Use: pnpm task close <TASK_ID>");
    const owner = await accountFromEnv(OWNER_ENV);
    const hash = await closeEscrowTask(net, owner, need("ESCROW_ADDRESS") as Address, taskId as Hex);
    console.log(`task closed, unused budget refunded  ${txUrl(net, hash)}`);
  },
};

const [cmd, ...rest] = process.argv.slice(2);
const run = cmd ? commands[cmd] : undefined;
if (!run) {
  console.error("Use: open | link | revoke | close  (see the header of scripts/task.ts)");
  process.exit(1);
}
run(rest).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
