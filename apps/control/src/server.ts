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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  policyManagerAddress,
  pqcKeyState,
  qorToUqor,
  qoreNetwork,
  readEscrowTask,
  recordTaskGrant,
  registerPqcKey,
  revokeAgent,
  sendGrant,
  txUrl,
  windowStatus,
  type AgentLinkProof,
} from "@qorax/core";
import * as core from "@qorax/core";
import { ownerGrantRevoker, securityRoutes, sentinelService } from "../../sentinel/src/endpoint.ts";
import { chainReads, l2FromCore, ownerExecutor, walletRoutes } from "./wallet.ts";
import { CAPABILITIES } from "../../gateway/src/capabilities.ts";
import { localConfig } from "../../sentinel/src/local.ts";
import { l2SequencerFromEnv } from "../../rollup/src/l2-mount.ts";
import { createControl, type ControlOps } from "./app.ts";
import { localConnect, mountLocalConnect } from "./connect.ts";
import { marketOptionsFor, marketRoutes } from "./market.ts";
import { localFactory } from "./factory.ts";
import { lastJson, runApp, tail } from "./processes.ts";
import { TaskStore } from "./store.ts";
import { GuardianHistory, GuardianViews, guardianFlagsFromEnv, guardianMcpSource, guardianProposalKey, guardianRoutes, spawnGuardianSession } from "@qorax/guardian";
import { DEFAULT_SEQUENCER_URL } from "@qorax/core";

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

/** Capability id -> version, as the gateway lists them (the task grant pins these versions). */
async function gatewayVersions(): Promise<Map<string, string>> {
  const r = await fetch(`${gatewayUrl}/v1/capabilities`, { signal: AbortSignal.timeout(5000) });
  const body = (await r.json()) as { capabilities?: { id: string; version: string }[] };
  return new Map((body.capabilities ?? []).map((c) => [c.id, c.version]));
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
    // The owner's approval, scoped: only TaskEscrow and PolicyManager, at most the budget plus
    // fees, 3 transactions (deposit, task grant, spare).
    const w = await openWindow(net, owner, {
      blocks: 600,
      maxTxs: 3,
      allowedTargets: [escrow, policyManagerAddress(net)],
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
    const funded = { windowUrl: txUrl(net, w.transactionHash), fundUrl: txUrl(net, txHash) };
    // The task grant on chain: the chosen capabilities pinned as version keys, never more than the escrow holds.
    try {
      const versions = await gatewayVersions();
      const g = await recordTaskGrant(net, owner, {
        taskId: task.id as Hex,
        agent: agent.evm as Address,
        capabilities: task.capabilities.map((id) => ({ id, version: versions.get(id) ?? "1.0.0" })),
        budgetWei: parseEther(task.budgetQor),
        perCallWei: parseEther(task.perCallQor),
        maxCalls: task.maxCalls,
        expiresAt: task.expiresAt,
      });
      const note = g.leftOut.length ? `not registered on chain, so left out: ${g.leftOut.map((c) => c.id).join(", ")}` : undefined;
      return { ...funded, policyGrant: g.grantHash, grantUrl: g.url, ...(note ? { grantNote: note } : {}) };
    } catch (e) {
      return { ...funded, grantError: e instanceof Error ? e.message : String(e) };
    }
  },

  async grant(task) {
    const agent = await agentInfo();
    const g = await sendGrant(net, owner, gatewayUrl, task.id, {
      agent: agent.cosmos,
      capabilities: task.capabilities,
      maxCalls: task.maxCalls,
      expiresAt: task.expiresAt,
      ...(task.policyGrant ? { policyGrant: task.policyGrant } : {}),
    });
    if (!g.ok) throw new Error(`the gateway refused the grant: ${g.reason}`);
  },

  async runAgent(task, onEvent, spreadsheet) {
    // The spreadsheet goes to the agent process as a file it alone reads; deleted after the run.
    let sheetDir: string | undefined;
    if (spreadsheet) {
      sheetDir = mkdtempSync(resolve(tmpdir(), "qorax-sheet-"));
      writeFileSync(resolve(sheetDir, spreadsheet.name), spreadsheet.bytes, { mode: 0o600 });
    }
    const args = [
      "src/cli.ts",
      "run",
      task.goal,
      "--json",
      ...(task.competitors?.length ? ["--competitors", task.competitors.join(",")] : []),
      ...(task.policyGrant ? ["--grant", task.policyGrant, ...(task.grantUrl ? ["--grant-url", task.grantUrl] : [])] : []),
      ...(spreadsheet && sheetDir ? ["--spreadsheet", resolve(sheetDir, spreadsheet.name)] : []),
    ];
    try {
      // The agent calls the gateway this API granted to; team checks pass through when set.
      const passthrough = Object.fromEntries(["TEAM_ESCALATION", "TEAM_REVOKE_CHECK"].flatMap((k) => (process.env[k]?.trim() ? [[k, process.env[k]!.trim()]] : [])));
      const r = await runApp(agentDir, args, { TASK_ID: task.id, GATEWAY_URL: gatewayUrl, ...passthrough }, (line) => {
        if (!line.startsWith("{")) return;
        try {
          onEvent(JSON.parse(line));
        } catch {
          // not an event line
        }
      });
      if (r.code !== 0) throw new Error(`the agent stopped: ${tail(r.stderr) || "unknown error"}`);
    } finally {
      if (sheetDir) rmSync(sheetDir, { recursive: true, force: true });
    }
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
const tasks = new TaskStore(resolve(root, "apps/control/data/tasks.json"));
const app = createControl(ops, tasks, { allowedOrigins: origins });
const port = Number(process.env.CONTROL_PORT ?? 8788);
// Qore Sentinel: GET /api/sentinel and the Security Center's POST /api/security/revoke-grant (docs/sentinel.md).
app.route("/api", securityRoutes({ service: sentinelService(() => ({ ...localConfig(root), accounts: { owner: owner.evm, gateway: gatewayEvm } })), revokeGrant: ownerGrantRevoker(net, owner) }));
// Liquidity Guardian (docs/guardian.md): reads from the chain and the local history; a session runs
// in its own process (the guardian CLI holds the agent's key, this API never does).
const consoleUrl = process.env.CONSOLE_URL?.trim() || "http://localhost:5173";
const guardianHistory = new GuardianHistory(resolve(root, "apps/control/data/guardian.json"));
const guardianViews = new GuardianViews(core.defiClient(net), owner.evm as Address, (v, since) => guardianHistory.dataSpentWei(v, since));
const guardianKey = guardianProposalKey(owner.privateKey);
const guardianMcp = guardianMcpSource({
  views: guardianViews,
  history: guardianHistory,
  proposalKey: guardianKey,
  approvalUrl: (token) => {
    const u = new URL(consoleUrl);
    u.searchParams.set("api", `http://127.0.0.1:${port}`);
    u.hash = `mandate-proposal=${token}`;
    return u.toString();
  },
});
// Qore Connect: MCP at /api/mcp, approvals from the console only (see docs/mcp.md).
mountLocalConnect(
  app,
  localConnect({
    net,
    owner,
    escrow,
    provider,
    gatewayUrl,
    tasks,
    startTask: app.startTask,
    close: ops.close,
    dataDir: resolve(root, "apps/control/data/connect"),
    controlUrl: `http://127.0.0.1:${port}`,
    consoleUrl,
    guardian: guardianMcp,
  }),
);
// Explore: GET /api/market, the registries read from the chain (public data, read-only).
app.route(
  "/api",
  marketRoutes(async () => ({
    net,
    options: async () => {
      const gw = await gatewayHealth();
      return marketOptionsFor(gw.capabilities, gw.cosmos ?? undefined);
    },
  })),
);
// The user's wallet: balances, prepared transactions for their own wallet, the charges ledger (docs/wallet.md).
const coreExports = core as unknown as Record<string, unknown>;
app.route(
  "/api",
  walletRoutes(() => ({
    net,
    mode: "local",
    escrow,
    provider,
    owner: { evm: owner.evm, cosmos: owner.cosmos },
    agent: async () => {
      const a = await agentInfo();
      return { evm: a.evm, cosmos: a.cosmos };
    },
    // The gateway's live list; its built-in one when the gateway is offline (prices attribute charges).
    capabilities: async () => {
      const live = (await gatewayHealth()).capabilities;
      return live.length ? live : CAPABILITIES;
    },
    contracts: core.resolveWalletContracts(net, { escrow, coreExports }),
    chain: chainReads(net),
    l2: l2FromCore(net, coreExports),
    execute: ownerExecutor(net, owner),
    ownerAccount: owner,
    publicKeyOf: core.chainKeyLookup(net),
  })),
);
// Agent Factory: the console's Studio (docs/agent-factory.md).
app.route("/api/factory", localFactory({ net, owner, gatewayUrl, tasks, dataDir: resolve(root, "apps/control/data/factory") }));
// QoreAgent L2 sequencer, opt-in with L2_SEQUENCER=on: /l2/* and /api/l2/* (docs/l2.md).
const l2 = l2SequencerFromEnv({ net, owner, log: (s) => console.log(`[l2] ${s}`) });
if (l2) for (const p of ["/l2/*", "/api/l2/*"]) app.all(p, async (c) => (await l2.handler(c.req.raw)) ?? c.notFound());
const guardianSpawn = spawnGuardianSession({
  root,
  env: {
    GATEWAY_URL: gatewayUrl,
    // The sequencer this API runs (L2_SEQUENCER=on), else the one L2_SEQUENCER_URL names.
    L2_SEQUENCER_URL: l2 ? `http://127.0.0.1:${port}` : process.env.L2_SEQUENCER_URL?.trim() || DEFAULT_SEQUENCER_URL,
  },
  flags: guardianFlagsFromEnv(),
  log: (s) => console.log(`[guardian] ${s}`),
});
app.route(
  "/api/guardian",
  guardianRoutes(async () => {
    const a = await agentInfo().catch(() => null);
    return {
      mode: "local" as const,
      views: guardianViews,
      history: guardianHistory,
      ...(a ? { agentEvm: a.evm as `0x${string}` } : {}),
      maxMinutes: 30,
      proposalKey: guardianKey,
      spawn: guardianSpawn,
    };
  }),
);
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => {
  console.log(`Qorax control API on http://127.0.0.1:${port}  (${net.name}, owner ${owner.cosmos})`);
  console.log(`gateway ${gatewayUrl} · escrow ${escrow}`);
});
