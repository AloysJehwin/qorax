/**
 * The owner's local control API, for the Qorax console (apps/web).
 *
 *   pnpm control        http://127.0.0.1:8788
 *
 * It signs with the owner's dev wallet from the root .env, exactly like the CLI scripts,
 * and listens on 127.0.0.1 only. The agent and the gateway stay separate processes with
 * their own keys.
 */
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { parseEther, toHex, type Address, type Hex } from "viem";
import {
  OWNER_ENV,
  accountFromEnv,
  agentLimitsOnChain,
  closeEscrowTask,
  formatUqor,
  linkAgent,
  loadEnv,
  openEscrowTask,
  openWindow,
  pqcKeyState,
  qorToUqor,
  qoreNetwork,
  readEscrowTask,
  registerPqcKey,
  revokeAgent,
  sendGrant,
  txUrl,
  windowStatus,
  type AgentLinkProof,
} from "@qorax/core";
import { createControl, type ControlOps } from "./app.ts";
import { lastJson, runApp, tail } from "./processes.ts";
import { TaskStore } from "./store.ts";

const root = resolve(import.meta.dirname, "../../..");
const agentDir = resolve(root, "apps/agent");
const gatewayDir = resolve(root, "apps/gateway");
loadEnv(resolve(root, ".env"));
const net = qoreNetwork();
const need = (k: string): string => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`Set ${k} in the root .env`);
  return v;
};
const escrow = need("ESCROW_ADDRESS") as Address;
const provider = need("PROVIDER_ADDRESS") as Address;
const gatewayEvm = need("GATEWAY_EVM_ADDRESS") as Address;
const gatewayUrl = process.env.GATEWAY_URL?.trim() || "http://localhost:8787";
const owner = await accountFromEnv(OWNER_ENV);

interface AgentInfo {
  evm: string;
  cosmos: string;
  pqcKey: string;
  window: { found: boolean; live: boolean; remainingTxs: string; allowedTargets: string[] };
  spendingKey: string | null;
}

let agentCache: { at: number; info: AgentInfo } | undefined;
async function agentInfo(fresh = false): Promise<AgentInfo> {
  if (!fresh && agentCache && Date.now() - agentCache.at < 15_000) return agentCache.info;
  const r = await runApp(agentDir, ["src/cli.ts", "whoami", "--json"]);
  const info = lastJson<AgentInfo>(r.stdout);
  if (!info) throw new Error(`agent whoami failed: ${tail(r.stderr)}`);
  agentCache = { at: Date.now(), info };
  return info;
}

async function balance(address: string): Promise<string> {
  const r = await fetch(`${net.rest}/cosmos/bank/v1beta1/balances/${address}`);
  if (!r.ok) return "0";
  const b = (await r.json()) as { balances?: { denom: string; amount: string }[] };
  return b.balances?.find((x) => x.denom === "uqor")?.amount ?? "0";
}

async function gatewayHealth() {
  try {
    const [h, caps] = await Promise.all([
      fetch(`${gatewayUrl}/health`, { signal: AbortSignal.timeout(2500) }).then((r) => r.json() as Promise<{ gateway: string; model?: boolean }>),
      fetch(`${gatewayUrl}/v1/capabilities`, { signal: AbortSignal.timeout(2500) }).then(
        (r) => r.json() as Promise<{ capabilities: { id: string; title: string; description: string; priceUqor: string }[] }>,
      ),
    ]);
    return { online: true, url: gatewayUrl, cosmos: h.gateway, model: Boolean(h.model), capabilities: caps.capabilities };
  } catch {
    return { online: false, url: gatewayUrl, cosmos: null, model: false, capabilities: [] };
  }
}

const ops: ControlOps = {
  outDir: resolve(agentDir, "out"),
  newTaskId: () => toHex(randomBytes(32)),

  async capabilityIds() {
    return (await gatewayHealth()).capabilities.map((c) => c.id);
  },

  async status() {
    const [ownerBal, ownerKey, ownerWin, gw, agent] = await Promise.all([
      balance(owner.cosmos),
      pqcKeyState(net, owner),
      windowStatus(net, owner.cosmos),
      gatewayHealth(),
      agentInfo().catch(() => null),
    ]);
    const [agentBal, gatewayBal, limits] = await Promise.all([
      agent ? balance(agent.cosmos) : Promise.resolve("0"),
      gw.cosmos ? balance(gw.cosmos) : Promise.resolve("0"),
      agent?.spendingKey
        ? agentLimitsOnChain(net, owner.cosmos, { publicKey: Uint8Array.from(Buffer.from(agent.spendingKey, "hex")) }).catch(() => null)
        : Promise.resolve(null),
    ]);
    const rule = limits?.rules.find((r) => r.id === "qorax-agent");
    return {
      network: { name: net.name, chainId: net.chainId, evmChainId: net.evmChainId, explorer: net.explorer },
      escrow,
      provider,
      owner: {
        evm: owner.evm,
        cosmos: owner.cosmos,
        balance: formatUqor(ownerBal),
        pqcKey: ownerKey,
        window: { live: ownerWin.live, remainingTxs: ownerWin.remainingTxs.toString() },
      },
      agent: agent && { ...agent, balance: formatUqor(agentBal) },
      gateway: { ...gw, balance: formatUqor(gatewayBal) },
      limits:
        limits?.link && rule
          ? {
              perTx: formatUqor(rule.perTxLimit),
              daily: formatUqor(rule.dailyLimit),
              permissions: limits.link.permissions,
              expires: new Date(Number(limits.link.expiryUnix) * 1000).toISOString(),
              revoked: limits.link.revoked,
              paymentsMade: limits.paymentsMade.toString(),
            }
          : null,
    };
  },

  async fund(task) {
    const agent = await agentInfo(true);
    // The owner's approval, scoped: only TaskEscrow, at most the budget plus fees, 2 transactions.
    const w = await openWindow(net, owner, {
      blocks: 600,
      maxTxs: 2,
      allowedTargets: [escrow],
      maxValueUqor: qorToUqor(task.budgetQor) + qorToUqor("1.5"),
    });
    if (w.code !== 0) throw new Error(`the chain refused your window: ${w.rawLog}`);
    const { txHash } = await openEscrowTask(net, owner, {
      escrow,
      agent: agent.evm as Address,
      gateway: gatewayEvm,
      providers: [provider],
      budgetWei: parseEther(task.budgetQor),
      perCallWei: parseEther(task.perCallQor),
      expiresAt: BigInt(task.expiresAt),
      taskId: task.id as Hex,
    });
    return { windowUrl: txUrl(net, w.transactionHash), fundUrl: txUrl(net, txHash) };
  },

  async grant(task) {
    const agent = await agentInfo();
    const g = await sendGrant(net, owner, gatewayUrl, task.id, {
      agent: agent.cosmos,
      capabilities: task.capabilities,
      maxCalls: task.maxCalls,
      expiresAt: task.expiresAt,
    });
    if (!g.ok) throw new Error(`the gateway refused the grant: ${g.reason}`);
  },

  async runAgent(task, onEvent) {
    const args = ["src/cli.ts", "run", task.goal, "--json", ...(task.competitors?.length ? ["--competitors", task.competitors.join(",")] : [])];
    const r = await runApp(agentDir, args, { TASK_ID: task.id }, (line) => {
      if (!line.startsWith("{")) return;
      try {
        onEvent(JSON.parse(line));
      } catch {
        // not an event line
      }
    });
    if (r.code !== 0) throw new Error(`the agent stopped: ${tail(r.stderr) || "unknown error"}`);
  },

  async close(task) {
    const state = await readEscrowTask(net, escrow, task.id as Hex);
    if (!state) throw new Error("the escrow has no such task");
    if (state.closed) throw new Error("the escrow task is already closed");
    const w = await openWindow(net, owner, { blocks: 300, maxTxs: 1, allowedTargets: [escrow], maxValueUqor: qorToUqor("0.5") });
    if (w.code !== 0) throw new Error(`the chain refused your window: ${w.rawLog}`);
    return { closeUrl: txUrl(net, await closeEscrowTask(net, owner, escrow, task.id as Hex)) };
  },

  async setLimits(input) {
    const r = await runApp(agentDir, ["src/cli.ts", "link-proof"]);
    const proof = lastJson<AgentLinkProof>(r.stdout);
    if (!proof) throw new Error(`the agent did not produce a link proof: ${tail(r.stderr)}`);
    const res = await linkAgent(net, owner, proof, {
      perTxUqor: qorToUqor(input.perTxQor),
      dailyUqor: qorToUqor(input.dailyQor),
      expiresInHours: input.hours,
    });
    if (res.code !== 0) throw new Error(`the chain refused the link: ${res.rawLog}`);
    return { url: txUrl(net, res.transactionHash) };
  },

  async revokeLimits() {
    const agent = await agentInfo();
    if (!agent.spendingKey) throw new Error("the agent has no spending key");
    const res = await revokeAgent(net, owner, { publicKey: Uint8Array.from(Buffer.from(agent.spendingKey, "hex")) });
    if (res.code !== 0) throw new Error(`the chain refused the revocation: ${res.rawLog}`);
    return { url: txUrl(net, res.transactionHash) };
  },

  async register(who) {
    if (who === "owner") {
      const res = await registerPqcKey(net, owner);
      return res ? { message: "Owner key registered", url: txUrl(net, res.transactionHash) } : { message: "Owner key already registered" };
    }
    const r = who === "agent" ? await runApp(agentDir, ["src/cli.ts", "register"]) : await runApp(gatewayDir, ["src/register.ts"]);
    if (r.code !== 0) throw new Error(tail(r.stderr) || `${who} registration failed`);
    agentCache = undefined;
    return { message: tail(r.stdout, 300) };
  },
};

const origins = ["http://localhost:5173", "http://127.0.0.1:5173", "https://qorax-navy.vercel.app", ...(process.env.CONTROL_ALLOWED_ORIGINS?.split(",") ?? [])];
const app = createControl(ops, new TaskStore(resolve(root, "apps/control/data/tasks.json")), { allowedOrigins: origins });
const port = Number(process.env.CONTROL_PORT ?? 8788);
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => {
  console.log(`Qorax control API on http://127.0.0.1:${port}  (${net.name}, owner ${owner.cosmos})`);
  console.log(`gateway ${gatewayUrl} · escrow ${escrow}`);
});
