/**
 * Collect the facts the Sentinel judges. It reads the chain (EVM logs and views, the PQC key
 * precompile, the abstract-account and EVM-window REST routes) and signed artifacts (the
 * agent's saved receipts). It never needs a key: every address it watches is discovered
 * on chain (TaskEscrow events, AgentRegistry identities) or passed in as a hint.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { evmToQor, fetchAuthenticators, fetchSpendingRules, pqcVerify } from "@qorechain/sdk";
import { evmWindowStatus } from "@qorechain/evm";
import {
  decodeFunctionData,
  getAddress,
  hexToBytes,
  keccak256,
  parseAbi,
  parseEventLogs,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import {
  PQC_KEYS_ADDRESS,
  REGISTRY_DEPLOYMENTS,
  RegistryClient,
  agentRegistryAbi,
  capabilityRegistryAbi,
  deliverableRegistryAbi,
  policyManagerAbi,
  qorePqcAbi,
  receiptMessage,
  receiptRegistryAbi,
  registryAddresses,
  sha256Hex,
  taskEscrowAbi,
  type QoreNetwork,
  type RegistryAddresses,
} from "@qorax/core";
import { ChainReader, FINAL_CACHE, limiter } from "./rpc.ts";
import { readRollupLinks, readRollupStatus } from "./rollup-status.ts";
import { collectGuardianFacts, type GuardianFacts } from "./guardian.ts";
import type { AccountView, AuditEventView, CapabilityView, IdentityView, LinkView, RollupView, WindowView } from "./types.ts";

/** TaskEscrow's first charge is at block 11,011,431; it was deployed shortly before. */
export const ESCROW_FROM_BLOCK = 10_990_000n;
/** The x402 receipt domain (apps/gateway/src/x402.ts): no contract, never settleable. */
const X402_DOMAIN = "0x0000000000000000000000000000000000000402";

const escrowExtraAbi = parseAbi(["event ProviderApproved(bytes32 indexed taskId, address indexed provider)"]);
const EVENTS_ABI = [
  ...taskEscrowAbi,
  ...escrowExtraAbi,
  ...capabilityRegistryAbi,
  ...policyManagerAbi,
  ...receiptRegistryAbi,
  ...agentRegistryAbi,
  ...deliverableRegistryAbi,
].filter((x) => x.type === "event") as Abi;

export interface SentinelConfig {
  net: QoreNetwork;
  escrow: Address;
  /** null turns the registry checks off; undefined uses the recorded deployment. */
  registries?: RegistryAddresses | null;
  escrowFromBlock?: bigint;
  /** 10,000-block log chunks to read at most (newest first). */
  maxChunks?: number;
  /** Charge signatures to re-verify per scan (verified ones are cached). */
  maxSignatureChecks?: number;
  /** Who is paid per call (PROVIDER_ADDRESS); earnings are computed for it. */
  provider?: Address;
  /** Extra accounts to watch, 0x or qor1. */
  accounts?: { owner?: string; agent?: string; gateway?: string };
  /** The gateway's audit stream, when one is reachable. */
  gatewayEvents?: () => Promise<{ source: string; events: AuditEventView[] } | null>;
  /** Signed receipts the agent saved (apps/agent/.receipts). */
  localReceiptsDir?: string;
  /** The control API's task store, cross-checked against the chain. */
  controlTasksFile?: string;
  /** apps/rollup/data: the watchtower's saved audits and the last demo. */
  rollupDataDir?: string;
  /** The artifact hash of the gateway code in this checkout for a capability (compared with its latest version). */
  artifactHashOf?: (capabilityId: string) => string | undefined;
  reader?: ChainReader;
  /** Liquidity Guardian and L2 checks (default on; false skips them). */
  guardian?: boolean;
  /** The QoreAgent L2 sequencer, for the agent's paid-data receipts. */
  l2SequencerUrl?: string;
}

export interface Opened {
  taskId: Hex;
  owner: Address;
  agent: Address;
  gateway: Address;
  budget: bigint;
  perCallCap: bigint;
  expiresAt: bigint;
  block: bigint;
  tx: Hex;
}
export interface Charge {
  taskId: Hex;
  receiptId: Hex;
  provider: Address;
  amount: bigint;
  resultHash: Hex;
  block: bigint;
  tx: Hex;
}
export interface Closed {
  taskId: Hex;
  refund: bigint;
  block: bigint;
  tx: Hex;
}
export interface TaskState {
  budget: bigint;
  spent: bigint;
  closed: boolean;
  expiresAt: number;
}
export type SigVerdict = { verdict: "verified" } | { verdict: "failed"; reason: string } | { verdict: "unchecked"; reason: string };

export interface LocalReceipt {
  file: string;
  taskId: Hex;
  receiptId: Hex;
  provider: Address;
  amountWei: bigint;
  escrow: Address;
  signature: "verified" | "failed" | "no-key";
}

export interface GrantFact {
  grantHash: Hex;
  taskId: Hex;
  owner: Address;
  issuer: Address;
  agent: Address;
  parent: Hex;
  depth: number;
  revoked: boolean;
  active: boolean;
  maxCalls: number;
  expiresAt: number;
  budget: bigint;
  perCallCap: bigint;
  capabilities: Hex[];
  recordedBlock: bigint;
  recordedTx: Hex;
  revokedBlock?: bigint;
  revokedTx?: Hex;
  revokedAt?: number;
}

export interface RegistryEvent {
  name: string;
  args: Record<string, unknown>;
  block: bigint;
  tx: Hex;
}

export interface Facts {
  net: QoreNetwork;
  escrowAddress: Address;
  registries: RegistryAddresses | null;
  head: { block: bigint; time: number };
  scan: { from: bigint; to: bigint; chunks: number; complete: boolean };
  escrow: {
    opened: Opened[];
    approved: { taskId: Hex; provider: Address }[];
    charges: Charge[];
    closed: Closed[];
    states: Record<string, TaskState | null>;
    signatures: Record<string, SigVerdict>;
    chargeTimes: Record<string, number>;
    local: LocalReceipt[];
    /** Settlements the control API recorded (tx hashes), to cross-check against Charged events. */
    reported: { taskId: string; capability: string; txHash: string }[];
  };
  registry: { capabilities: CapabilityView[]; identities: IdentityView[]; events: RegistryEvent[] };
  policy: { grants: GrantFact[]; anchors: { receiptId: Hex; signer: Address; commitment: Hex; block: bigint; tx: Hex; settledInEscrow: boolean }[] };
  auth: { links: LinkView[]; windows: WindowView[] };
  accounts: AccountView[];
  gateway: { source: string; reachable: boolean; events: AuditEventView[] };
  x402: { provider: string; payments: { tx: string; amountWei: string; from: string; height: string; at: string }[]; source: string }[];
  rollup: RollupView;
  /** Receipt ids the rollup's accounting settled (the last run on disk). */
  rollupLinks: { receiptId: string; taskId: string; status: string; source: string }[];
  /** Liquidity Guardian vault trades and the QoreAgent L2 (guardian.ts). */
  guardian?: GuardianFacts;
  notes: string[];
  rpc: { calls: number; rateLimited: number };
}

/** Facts with nothing in them: a base for judging one source alone (e.g. a gateway's audit stream). */
export function emptyFacts(net: QoreNetwork, escrow: Address): Facts {
  return {
    net,
    escrowAddress: escrow,
    registries: null,
    head: { block: 0n, time: Math.floor(Date.now() / 1000) },
    scan: { from: 0n, to: 0n, chunks: 0, complete: true },
    escrow: { opened: [], approved: [], charges: [], closed: [], states: {}, signatures: {}, chargeTimes: {}, local: [], reported: [] },
    registry: { capabilities: [], identities: [], events: [] },
    policy: { grants: [], anchors: [] },
    auth: { links: [], windows: [] },
    accounts: [],
    gateway: { source: "none", reachable: false, events: [] },
    x402: [],
    rollup: { mode: "unknown", rollupId: null, audits: [], frauds: [], note: "" },
    rollupLinks: [],
    notes: [],
    rpc: { calls: 0, rateLimited: 0 },
  };
}

const lower = (a: string) => a.toLowerCase();
const uniq = <T>(xs: T[]) => [...new Set(xs)];

function readJsonFiles(dir: string | undefined): { file: string; json: unknown }[] {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      try {
        return { file: f, json: JSON.parse(readFileSync(resolve(dir, f), "utf8")) as unknown };
      } catch {
        return { file: f, json: null };
      }
    });
}

/** Read everything. Failures of one part become notes, never a crash of the whole scan. */
export async function collectFacts(cfg: SentinelConfig): Promise<Facts> {
  const { net } = cfg;
  const r = cfg.reader ?? new ChainReader(net);
  const notes: string[] = [];
  const soft = async <T>(label: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      notes.push(`${label}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      return fallback;
    }
  };

  let registries: RegistryAddresses | null = null;
  if (cfg.registries !== null) {
    try {
      registries = cfg.registries ?? registryAddresses(net);
    } catch (e) {
      notes.push(`registries off: ${(e as Error).message}`);
    }
  }
  const escrow = getAddress(cfg.escrow);

  // ---------------------------------------------------------------- head and logs
  const headBlock = await r.latestBlock();
  const headTime = Number((await r.call((p) => p.getBlock({ blockNumber: headBlock }))).timestamp);
  const from = cfg.escrowFromBlock ?? ESCROW_FROM_BLOCK;
  const addresses = [escrow, ...(registries ? Object.values(registries) : [])] as Address[];
  const scan = await r.logs(addresses, from, headBlock, cfg.maxChunks ?? 40);
  if (!scan.complete) notes.push(`log scan stopped at block ${scan.from} (chunk budget ${cfg.maxChunks ?? 40}); older events were not read`);

  const decoded = parseEventLogs({
    abi: EVENTS_ABI,
    logs: scan.logs.map((l) => ({ ...l, blockHash: null, transactionIndex: null, removed: false })) as never,
    strict: false,
  }) as unknown as { address: Address; eventName: string; args: Record<string, unknown>; blockNumber: bigint; transactionHash: Hex }[];
  const at = (a: Address | undefined) => (a ? lower(a) : "");
  const fromEscrow = decoded.filter((d) => lower(d.address) === lower(escrow));
  const reg = registries;
  const fromRegistry = (k: keyof RegistryAddresses) => (reg ? decoded.filter((d) => lower(d.address) === at(reg[k])) : []);

  const opened: Opened[] = fromEscrow
    .filter((d) => d.eventName === "TaskOpened")
    .map((d) => ({
      taskId: d.args.taskId as Hex,
      owner: d.args.owner as Address,
      agent: d.args.agent as Address,
      gateway: d.args.gateway as Address,
      budget: d.args.budget as bigint,
      perCallCap: d.args.perCallCap as bigint,
      expiresAt: d.args.expiresAt as bigint,
      block: d.blockNumber,
      tx: d.transactionHash,
    }));
  const approved = fromEscrow.filter((d) => d.eventName === "ProviderApproved").map((d) => ({ taskId: d.args.taskId as Hex, provider: d.args.provider as Address }));
  const charges: Charge[] = fromEscrow
    .filter((d) => d.eventName === "Charged")
    .map((d) => ({
      taskId: d.args.taskId as Hex,
      receiptId: d.args.receiptId as Hex,
      provider: d.args.provider as Address,
      amount: d.args.amount as bigint,
      resultHash: d.args.resultHash as Hex,
      block: d.blockNumber,
      tx: d.transactionHash,
    }));
  const closed: Closed[] = fromEscrow
    .filter((d) => d.eventName === "TaskClosed")
    .map((d) => ({ taskId: d.args.taskId as Hex, refund: d.args.refund as bigint, block: d.blockNumber, tx: d.transactionHash }));

  // ---------------------------------------------------------------- escrow state, keys, signatures
  const states: Record<string, TaskState | null> = {};
  await Promise.all(
    opened.map(async (o) => {
      const k = `state|${escrow}|${o.taskId}`;
      const hit = FINAL_CACHE.get(k) as TaskState | undefined;
      if (hit) return void (states[o.taskId] = hit);
      states[o.taskId] = await soft(
        `task ${o.taskId.slice(0, 10)} state`,
        async () => {
          const t = await r.call((p) => p.readContract({ address: escrow, abi: taskEscrowAbi, functionName: "tasks", args: [o.taskId] }));
          const s: TaskState = { budget: t[5], spent: t[7], closed: t[4], expiresAt: Number(t[3]) };
          if (s.closed) FINAL_CACHE.set(k, s);
          return s;
        },
        null,
      );
    }),
  );

  const keyOf = new Map<string, { registered: boolean; proven: boolean; pubkey: Hex }>();
  const pqcStatus = async (addr: Address) => {
    const k = lower(addr);
    if (!keyOf.has(k)) {
      const [registered, , pubkey, proven] = await r.call((p) =>
        p.readContract({ address: PQC_KEYS_ADDRESS, abi: qorePqcAbi, functionName: "pqcKeyStatus", args: [addr] }),
      );
      keyOf.set(k, { registered, proven, pubkey });
    }
    return keyOf.get(k)!;
  };

  const signatures: Record<string, SigVerdict> = {};
  const budget = cfg.maxSignatureChecks ?? 40;
  let used = 0;
  const gatewayOfTask = new Map(opened.map((o) => [o.taskId, o.gateway]));
  for (const c of [...charges].reverse()) {
    const cacheKey = `sig|${c.tx}`;
    const hit = FINAL_CACHE.get(cacheKey) as SigVerdict | undefined;
    if (hit) {
      signatures[c.tx] = hit;
      continue;
    }
    if (used >= budget) {
      signatures[c.tx] = { verdict: "unchecked", reason: "signature check budget reached for this scan" };
      continue;
    }
    used++;
    signatures[c.tx] = await soft(
      `charge ${c.tx.slice(0, 10)} signature`,
      async (): Promise<SigVerdict> => {
        const gateway = gatewayOfTask.get(c.taskId);
        if (!gateway) return { verdict: "unchecked", reason: "TaskOpened not in the scanned range" };
        const tx = await r.call((p) => p.getTransaction({ hash: c.tx }));
        const d = decodeFunctionData({ abi: taskEscrowAbi, data: tx.input });
        if (d.functionName !== "charge") return { verdict: "failed", reason: "the Charged event's transaction is not a charge() call" };
        const [taskId, receiptId, provider, amount, resultHash, sig] = d.args;
        if (taskId !== c.taskId || receiptId !== c.receiptId || lower(provider) !== lower(c.provider) || amount !== c.amount || resultHash !== c.resultHash) {
          return { verdict: "failed", reason: "calldata differs from the Charged event" };
        }
        const key = await pqcStatus(gateway);
        if (!key.registered || key.pubkey === "0x") return { verdict: "unchecked", reason: "gateway has no ML-DSA-87 key on chain now" };
        const msg = receiptMessage(net.evmChainId, escrow, { taskId, receiptId, provider, amountWei: amount, resultHash });
        const ok = pqcVerify(hexToBytes(key.pubkey), msg, hexToBytes(sig));
        const v: SigVerdict = ok ? { verdict: "verified" } : { verdict: "failed", reason: "ML-DSA-87 signature does not verify under the gateway's key on chain" };
        if (ok) FINAL_CACHE.set(cacheKey, v);
        return v;
      },
      { verdict: "unchecked", reason: "read failed" },
    );
  }

  // ---------------------------------------------------------------- registries
  const capabilities: CapabilityView[] = [];
  const identities: IdentityView[] = [];
  const events: RegistryEvent[] = [];
  const grants: GrantFact[] = [];
  const anchors: Facts["policy"]["anchors"] = [];
  const settledIds = new Set(charges.map((c) => lower(c.receiptId)));
  if (registries) {
    const client = new RegistryClient(net, registries, r.pub);
    for (const d of [...fromRegistry("capabilityRegistry"), ...fromRegistry("agentRegistry")]) {
      events.push({ name: d.eventName, args: d.args, block: d.blockNumber, tx: d.transactionHash });
    }
    const listing = await soft("capability listing", () => r.call(() => client.listCapabilities()), []);
    for (const c of listing) {
      for (const v of c.versions) {
        const m = v.manifest as (Record<string, unknown> & { artifactHash?: string; x402?: { resource: string; payTo: string; maxAmountRequired: string } }) | undefined;
        // Only the latest version must describe the code here; older versions are expected to differ.
        const local = v.versionKey === c.latestVersionKey ? cfg.artifactHashOf?.(v.capabilityId) : undefined;
        capabilities.push({
          capabilityId: v.capabilityId,
          version: v.version,
          status: v.status,
          latest: v.versionKey === c.latestVersionKey,
          priceWei: v.priceWei.toString(),
          providerAgentId: v.providerAgentId.toString(),
          providerId: v.providerId,
          manifestHash: v.manifestHash,
          storedBytesMatch: sha256Hex(new TextEncoder().encode(v.manifestJson)) === v.manifestHash,
          ...(m?.artifactHash ? { artifactHash: m.artifactHash } : {}),
          ...(local && m?.artifactHash ? { codeMatches: lower(local) === lower(m.artifactHash) } : {}),
          ...(m?.x402 ? { x402: { resource: m.x402.resource, payTo: m.x402.payTo, maxAmountRequired: String(m.x402.maxAmountRequired) } } : {}),
          publishedAt: v.publishedAt,
        });
      }
    }
    const ids = uniq(
      fromRegistry("agentRegistry")
        .filter((d) => d.eventName === "IdentityRegistered")
        .map((d) => d.args.agentId as bigint),
    );
    const lim = limiter(2);
    await Promise.all(
      ids.map((id) =>
        lim(async () => {
          const idn = await soft(`identity ${id}`, () => r.call(() => client.getIdentity(id)), null);
          if (!idn) return;
          const key = await soft(`key of identity ${id}`, () => pqcStatus(idn.evmAddress), null);
          identities.push({
            agentId: idn.agentId.toString(),
            qorAddress: idn.qorAddress,
            evmAddress: idn.evmAddress,
            owner: idn.owner,
            endpoint: idn.endpoint,
            revoked: idn.revoked,
            ...(key && key.pubkey !== "0x" ? { keyMatches: keccak256(key.pubkey) === idn.mldsaKeyRef } : {}),
            registeredAt: idn.registeredAt,
          });
        }),
      ),
    );
    identities.sort((a, b) => Number(a.agentId) - Number(b.agentId));

    const pm = fromRegistry("policyManager");
    const revokedEv = new Map(pm.filter((d) => d.eventName === "GrantRevoked").map((d) => [lower(d.args.grantHash as string), d]));
    for (const d of pm.filter((x) => x.eventName === "GrantRecorded")) {
      const h = d.args.grantHash as Hex;
      const g = await soft(`grant ${h.slice(0, 10)}`, () => r.call(() => client.getGrant(h)), null);
      if (!g) continue;
      const active = await soft(`grant ${h.slice(0, 10)} isActive`, () => r.call(() => client.isGrantActive(h)), false);
      const rev = revokedEv.get(lower(h));
      let revokedAt: number | undefined;
      if (rev) revokedAt = await soft("revocation time", async () => Number((await r.call((p) => p.getBlock({ blockNumber: rev.blockNumber }))).timestamp), undefined);
      grants.push({
        grantHash: h,
        taskId: g.taskId,
        owner: g.owner,
        issuer: g.issuer,
        agent: g.agent,
        parent: g.parent,
        depth: g.depth,
        revoked: g.revoked,
        active,
        maxCalls: g.maxCalls,
        expiresAt: g.expiresAt,
        budget: g.budget,
        perCallCap: g.perCallCap,
        capabilities: g.capabilities,
        recordedBlock: d.blockNumber,
        recordedTx: d.transactionHash,
        ...(rev ? { revokedBlock: rev.blockNumber, revokedTx: rev.transactionHash, revokedAt } : {}),
      });
    }

    for (const d of fromRegistry("receiptRegistry").filter((x) => x.eventName === "ReceiptAnchored")) {
      const id = d.args.receiptId as Hex;
      let settled = settledIds.has(lower(id));
      if (!settled) {
        settled = await soft(`receipt ${id.slice(0, 10)} settled`, () =>
          r.call((p) => p.readContract({ address: escrow, abi: taskEscrowAbi, functionName: "receiptSettled", args: [id] })),
          false,
        );
      }
      anchors.push({ receiptId: id, signer: d.args.signer as Address, commitment: d.args.commitment as Hex, block: d.blockNumber, tx: d.transactionHash, settledInEscrow: settled });
    }
  }

  // Exact times of charges on tasks that carry PolicyManager grants (the policy watcher needs them).
  const chargeTimes: Record<string, number> = {};
  const grantedTasks = new Set(grants.map((g) => lower(g.taskId)));
  for (const c of charges.filter((x) => grantedTasks.has(lower(x.taskId)))) {
    const t = await soft("charge time", async () => Number((await r.call((p) => p.getBlock({ blockNumber: c.block }))).timestamp), undefined);
    if (t !== undefined) chargeTimes[c.tx] = t;
  }

  // ---------------------------------------------------------------- accounts, links, windows
  const toEvm = (a: string | undefined): string | undefined => {
    if (!a) return undefined;
    if (/^0x[0-9a-fA-F]{40}$/.test(a)) return getAddress(a);
    return undefined;
  };
  const roleSets: Record<"owner" | "agent" | "gateway", string[]> = {
    owner: uniq([...opened.map((o) => o.owner), toEvm(cfg.accounts?.owner)].filter((x): x is string => Boolean(x)).map(lower)),
    agent: uniq([...opened.map((o) => o.agent), toEvm(cfg.accounts?.agent)].filter((x): x is string => Boolean(x)).map(lower)),
    gateway: uniq([...opened.map((o) => o.gateway), toEvm(cfg.accounts?.gateway)].filter((x): x is string => Boolean(x)).map(lower)),
  };
  const accounts: AccountView[] = [];
  for (const role of ["owner", "agent", "gateway"] as const) {
    for (const evm of roleSets[role].slice(0, 3)) {
      const key = await soft(`${role} key`, () => pqcStatus(evm as Address), null);
      accounts.push({ role, evm: getAddress(evm), qor: evmToQor(evm), ...(key ? { pqcRegistered: key.registered, pqcProven: key.proven } : {}) });
    }
  }
  if (cfg.provider) accounts.push({ role: "provider", evm: getAddress(cfg.provider), qor: evmToQor(cfg.provider) });

  const links: LinkView[] = [];
  for (const o of accounts.filter((a) => a.role === "owner")) {
    const [auths, rules] = await Promise.all([
      soft(`links of ${o.qor}`, () => fetchAuthenticators({ rest: net.rest, address: o.qor, fetch: r.limitedFetch as never }), []),
      soft(`spending rules of ${o.qor}`, () => fetchSpendingRules({ rest: net.rest, address: o.qor, fetch: r.limitedFetch as never }), null),
    ]);
    for (const a of auths) {
      const own = rules?.authenticatorRules.find((x) => lower(x.pubkeyHex) === lower(a.pubkeyHex))?.rule;
      const rule = own ?? rules?.rules.find((x) => x.enabled);
      const expiresAt = Number(a.expiryUnix);
      links.push({
        owner: o.qor,
        pubkeyHex: a.pubkeyHex,
        label: a.label,
        permissions: a.permissions,
        expiresAt,
        revoked: a.revoked,
        ...(rule ? { perTxUqor: rule.perTxLimit.toString(), dailyUqor: rule.dailyLimit.toString() } : {}),
        active: !a.revoked && expiresAt > headTime,
      });
    }
  }

  const windows: WindowView[] = [];
  for (const a of accounts.filter((x) => x.role !== "provider")) {
    const w = await soft(`window of ${a.qor}`, () => evmWindowStatus({ rest: net.rest, address: a.qor, fetch: r.limitedFetch as never }), null);
    if (!w) continue;
    windows.push({
      role: a.role,
      address: a.qor,
      found: w.found,
      live: w.live,
      remainingTxs: w.remainingTxs.toString(),
      remainingBlocks: w.remainingBlocks.toString(),
      remainingValueUqor: w.remainingValue.toString(),
      allowedTargets: w.allowedTargets,
      nativeOnly: w.nativeOnly,
    });
  }

  // ---------------------------------------------------------------- x402 payments (plain transfers to payTo)
  const x402: Facts["x402"] = [];
  const payees = uniq([cfg.provider, ...capabilities.map((c) => c.x402?.payTo)].filter((x): x is string => Boolean(x && /^0x[0-9a-fA-F]{40}$/.test(x))).map((x) => getAddress(x)));
  for (const payTo of payees) {
    const q = encodeURIComponent(`ethereum_tx.recipient='${payTo}'`);
    const body = await soft(
      `x402 transfers to ${payTo}`,
      () =>
        r.rest<{ tx_responses?: { height: string; timestamp: string; events: { type: string; attributes: { key: string; value: string }[] }[]; tx?: { body?: { messages?: { from?: string }[] } } }[] }>(
          `/cosmos/tx/v1beta1/txs?query=${q}&pagination.limit=100&order_by=ORDER_BY_DESC`,
        ),
      null,
    );
    const payments = (body?.tx_responses ?? []).flatMap((t) => {
      const ev = t.events.filter((e) => e.type === "ethereum_tx").map((e) => Object.fromEntries(e.attributes.map((a) => [a.key, a.value])));
      const main = ev.find((e) => e.amount !== undefined && lower(e.recipient ?? "") === lower(payTo));
      if (!main) return [];
      const fromB64 = t.tx?.body?.messages?.[0]?.from;
      const from = fromB64 ? getAddress(`0x${Buffer.from(fromB64, "base64").toString("hex")}`) : "";
      return [{ tx: main.ethereumTxHash ?? "", amountWei: main.amount ?? "0", from, height: t.height, at: t.timestamp }];
    });
    x402.push({ provider: payTo, payments, source: "QoreChain REST: transactions whose EVM recipient is payTo" });
  }

  // ---------------------------------------------------------------- signed artifacts on disk
  const local: LocalReceipt[] = [];
  for (const { file, json } of readJsonFiles(cfg.localReceiptsDir)) {
    const j = json as { taskId?: Hex; receiptId?: Hex; provider?: Address; amountWei?: string; resultHash?: Hex; signature?: Hex } | null;
    if (!j?.taskId || !j.receiptId || !j.provider || !j.amountWei || !j.resultHash || !j.signature) continue;
    const task = opened.find((o) => lower(o.taskId) === lower(j.taskId!));
    const gateway = task?.gateway ?? toEvm(cfg.accounts?.gateway);
    let signature: LocalReceipt["signature"] = "no-key";
    if (gateway) {
      const key = await soft("gateway key", () => pqcStatus(gateway as Address), null);
      if (key?.registered && key.pubkey !== "0x") {
        const receipt = { taskId: j.taskId, receiptId: j.receiptId, provider: j.provider, amountWei: BigInt(j.amountWei), resultHash: j.resultHash };
        const okEscrow = pqcVerify(hexToBytes(key.pubkey), receiptMessage(net.evmChainId, escrow, receipt), hexToBytes(j.signature));
        const okX402 = !okEscrow && pqcVerify(hexToBytes(key.pubkey), receiptMessage(net.evmChainId, X402_DOMAIN, receipt), hexToBytes(j.signature));
        signature = okEscrow || okX402 ? "verified" : "failed";
      }
    }
    local.push({ file, taskId: j.taskId, receiptId: j.receiptId, provider: j.provider, amountWei: BigInt(j.amountWei), escrow, signature });
  }

  const reported: Facts["escrow"]["reported"] = [];
  if (cfg.controlTasksFile && existsSync(cfg.controlTasksFile)) {
    try {
      const tasks = JSON.parse(readFileSync(cfg.controlTasksFile, "utf8")) as { id: string; settlements?: { capability: string; txHash?: string }[] }[];
      for (const t of tasks) for (const s of t.settlements ?? []) if (s.txHash) reported.push({ taskId: t.id, capability: s.capability, txHash: s.txHash });
    } catch (e) {
      notes.push(`control task store unreadable: ${(e as Error).message}`);
    }
  }

  const gateway = cfg.gatewayEvents ? await soft("gateway audit", cfg.gatewayEvents, null) : null;
  const guardian =
    cfg.guardian === false
      ? undefined
      : await soft("guardian", () => collectGuardianFacts(net, { owner: cfg.accounts?.owner, agent: cfg.accounts?.agent, sequencerUrl: cfg.l2SequencerUrl }), undefined);
  if (guardian) notes.push(...guardian.notes);

  return {
    net,
    escrowAddress: escrow,
    registries,
    head: { block: headBlock, time: headTime },
    scan: { from: scan.from, to: headBlock, chunks: scan.chunks, complete: scan.complete },
    escrow: { opened, approved, charges, closed, states, signatures, chargeTimes, local, reported },
    registry: { capabilities, identities, events },
    policy: { grants, anchors },
    auth: { links, windows },
    accounts,
    gateway: gateway ? { source: gateway.source, reachable: true, events: gateway.events } : { source: "none", reachable: false, events: [] },
    x402,
    rollup: readRollupStatus(cfg.rollupDataDir, net.explorer),
    rollupLinks: readRollupLinks(cfg.rollupDataDir),
    ...(guardian ? { guardian } : {}),
    notes,
    rpc: { ...r.stats },
  };
}

export { REGISTRY_DEPLOYMENTS };
