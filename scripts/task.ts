/**
 * task: the owner's side of a Qorax task (root .env).
 *
 *   pnpm task open <agent-0x> <agent-qor1> [budgetQOR=3] [perCallQOR=1] [hours=1]
 *       deposit the budget in TaskEscrow (EVM, owner's own window) and send the gateway
 *       a signed grant for that agent. Prints TASK_ID for apps/agent/.env.
 *   pnpm task link '<proof-json>' [perTxQOR=1] [dailyQOR=3] [hours=24]
 *       link the agent's spending key to your account with on-chain limits.
 *   pnpm task revoke <agent-ed25519-pubkey-hex>     revoke that key now
 *   pnpm task close <TASK_ID>                       end the task, refund the rest to you
 *
 * Needs ESCROW_ADDRESS, PROVIDER_ADDRESS and GATEWAY_URL in .env; `pnpm wallet window
 * --targets <ESCROW_ADDRESS>` opens the window the EVM calls need.
 */
import { resolve } from "node:path";
import { createPublicClient, createWalletClient, http, parseEther, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  OWNER_ENV,
  accountFromEnv,
  evmChain,
  linkAgent,
  loadEnv,
  qorToUqor,
  qoreNetwork,
  revokeAgent,
  signEnvelope,
  taskEscrowAbi,
  txUrl,
  type AgentLinkProof,
} from "@qorax/core";
import { randomBytes } from "node:crypto";

loadEnv(resolve(".env"));
const net = qoreNetwork();
const need = (k: string): string => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`Set ${k} in .env`);
  return v;
};

async function evmClients() {
  const owner = await accountFromEnv(OWNER_ENV);
  const chain = evmChain(net);
  return {
    owner,
    wallet: createWalletClient({ account: privateKeyToAccount(owner.privateKey as Hex), chain, transport: http() }),
    pub: createPublicClient({ chain, transport: http() }),
  };
}

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async open([agentEvm, agentQor, budget = "3", perCall = "1", hours = "1"]) {
    if (!agentEvm || !agentQor) throw new Error("Use: pnpm task open <agent-0x> <agent-qor1> [budgetQOR] [perCallQOR] [hours]");
    const { owner, wallet, pub } = await evmClients();
    const gatewayEvm = need("GATEWAY_EVM_ADDRESS") as Address;
    const taskId = toHex(randomBytes(32));
    const expiresAt = BigInt(Math.floor(Date.now() / 1000) + Math.round(Number(hours) * 3600));
    const hash = await wallet.writeContract({
      address: need("ESCROW_ADDRESS") as Address,
      abi: taskEscrowAbi,
      functionName: "openTask",
      args: [taskId, agentEvm as Address, gatewayEvm, parseEther(perCall), expiresAt, [need("PROVIDER_ADDRESS") as Address]],
      value: parseEther(budget),
      gas: 500_000n,
    });
    const r = await pub.waitForTransactionReceipt({ hash });
    console.log(`${r.status === "success" ? "task opened" : "REVERTED"}: ${budget} QOR budget, ${perCall} QOR per call, ${hours} h  ${txUrl(net, hash)}`);
    if (r.status !== "success") return void (process.exitCode = 1);

    const grant = signEnvelope(owner, {
      chainId: net.chainId,
      to: "gateway",
      type: "grant",
      taskId,
      body: { agent: agentQor, capabilities: ["research.competitors", "docs.outline", "model.claude"], maxCalls: 20, expiresAt: Number(expiresAt) },
    });
    const res = await fetch(`${need("GATEWAY_URL")}/v1/grants`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(grant) });
    console.log(res.ok ? "gateway grant registered (signed ML-DSA-87)" : `gateway refused the grant: ${await res.text()}`);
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
    const { wallet, pub } = await evmClients();
    const hash = await wallet.writeContract({ address: need("ESCROW_ADDRESS") as Address, abi: taskEscrowAbi, functionName: "close", args: [taskId as Hex], gas: 200_000n });
    const r = await pub.waitForTransactionReceipt({ hash });
    console.log(`${r.status === "success" ? "task closed, unused budget refunded" : "REVERTED"}  ${txUrl(net, hash)}`);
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
