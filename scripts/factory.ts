/**
 * factory: the Agent Factory from the command line (the same service as the console's Studio).
 *
 *   pnpm factory status                          generator, sandbox, provider, creator
 *   pnpm factory search "<need>"                 step 1: does a published capability already fit?
 *   pnpm factory propose "<need>" [--force]      generate, check, test in quarantine -> proposal id
 *   pnpm factory revise <id> --replace <a> <b>   edit the code (a -> b); a new, re-tested proposal
 *   pnpm factory skill <task.json|taskId> [--id skill.x]
 *                                                compile a completed task into a workflow skill
 *   pnpm factory show <id>                       checks, quarantine output, manifest
 *   pnpm factory approve <id> [note] | reject <id> [note]
 *   pnpm factory publish <id>                    provider signs, bundle on chain, CapabilityRegistry (signs txs)
 *   pnpm factory window <txs>                    open one owner window for several publishes (signs a tx)
 *   pnpm factory list                            published factory capabilities, from the chain
 *   pnpm factory revoke <cap> <version> <reason> (signs a tx)
 *   pnpm factory rollback <cap> <version>        make an earlier version the latest (signs a tx)
 *   pnpm factory invoke <gen.x[@v]> '<json>'     an agent calls it through the gateway: owner grant
 *                                                (signed message), agent invoke, sandboxed run. No tx.
 *   pnpm factory tamper <gen.x@v>                the executor, served a swapped bundle: refused
 *   pnpm factory prompts                         published workflow skills as MCP prompts
 *
 * Needs the local gateway (pnpm gateway, GATEWAY_URL) for signing and invoking: the gateway
 * is the provider and holds its own key. Proposals are kept with the control API's
 * (apps/control/data/factory), so the console's Studio shows them too.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import {
  AGENT_ENV,
  OWNER_ENV,
  accountFromEnv,
  assertTestnet,
  loadEnv,
  qoreNetwork,
  readEnvValue,
  registryClient,
  sendGrant,
  signEnvelope,
} from "@qorax/core";
import {
  FactoryService,
  GeneratedExecutor,
  GeneratedRefusal,
  bundleBytes,
  bundleFetcher,
  claudeGenerator,
  deliverableDataAddress,
  ensureOwnerWindow,
  factoryTokenKey,
  fsBundleStore,
  gatewayModelTurn,
  httpProviderSigner,
  lazySandbox,
  liveFactoryChain,
  parseBundle,
  publishedSkillsSource,
  templateGenerator,
  type ProposalRecord,
  type TaskRecordLike,
} from "@qorax/factory";
import { workflowPromptText } from "@qorax/mcp";
import { FsStore } from "@qorax/store";
import type { Hex } from "viem";

loadEnv(resolve(".env"));
const net = qoreNetwork();
const args = process.argv.slice(2);
const gatewayUrl = (() => {
  const i = args.indexOf("--gateway");
  return i >= 0 ? args.splice(i, 2)[1]! : process.env.GATEWAY_URL?.trim() || "http://localhost:8787";
})();
const reg = registryClient(net);
const data = deliverableDataAddress(net);
const bundles = fsBundleStore(process.env.FACTORY_BUNDLE_DIR?.trim() || resolve(".factory-bundles"));
const sandbox = lazySandbox();

async function service(): Promise<FactoryService> {
  const owner = await accountFromEnv(OWNER_ENV);
  const health = (await fetch(`${gatewayUrl}/health`, { signal: AbortSignal.timeout(4000) })
    .then((r) => r.json())
    .catch(() => {
      throw new Error(`the gateway is not reachable at ${gatewayUrl} (start it with pnpm gateway, or pass --gateway <url>)`);
    })) as { gateway: string };
  const builtins = async () => ((await fetch(`${gatewayUrl}/v1/capabilities`).then((r) => r.json())) as { capabilities: { id: string; title: string; description: string }[] }).capabilities;
  const chain = liveFactoryChain({ net, owner, reg, providerId: health.gateway, sign: httpProviderSigner(net, owner, gatewayUrl), data, store: bundles, builtins });
  return new FactoryService({
    chain,
    store: new FsStore(resolve("apps/control/data/factory")),
    tokenKey: factoryTokenKey(owner.privateKey),
    sandbox,
    async generator() {
      const turn = await gatewayModelTurn(net, owner, gatewayUrl);
      return turn ? claudeGenerator(turn) : templateGenerator;
    },
    reviewer: owner.cosmos,
  });
}

function summary(r: ProposalRecord) {
  console.log(`proposal ${r.id}  ${r.bundle.capabilityId}@${r.bundle.version}  ${r.status.toUpperCase()}  (${r.bundle.generator.kind}: ${r.bundle.generator.name})`);
  console.log(`artifactHash ${r.artifactHash}  ${r.bundleBytes} bytes  price ${r.priceQor} QOR`);
  for (const n of r.notes) console.log(`note   ${n}`);
  for (const c of r.checks) console.log(`${c.ok ? "  ok  " : "  FAIL"} ${c.label}: ${c.detail}`);
  const q = r.quarantine;
  if (q) {
    console.log(q.ran ? `quarantine: ${q.passed}/${q.results.length} passed on ${q.backend} (${q.isolation}), ${q.durationMs} ms` : `quarantine: not run: ${q.error}`);
    for (const t of q.results) console.log(`  ${t.ok ? "pass" : "FAIL"} ${t.name}: ${t.detail}`);
  }
  if (r.review) console.log(`review ${r.review.decision} by ${r.review.by} at ${r.review.at}${r.review.note ? `: ${r.review.note}` : ""}`);
  const p = r.publication;
  if (p) {
    console.log(`published  manifestHash ${p.manifestHash}  versionKey ${p.versionKey}  provider agentId ${p.providerAgentId}`);
    if (p.windowTx) console.log(`  owner window      ${p.windowTx}`);
    if (p.bundleTx) console.log(`  bundle on chain   ${p.bundleTx}`);
    console.log(`  publish (${p.gasUsed} gas)  ${p.publishTx}`);
    console.log(`  verified from chain: ${p.verified ? "OK" : "FAILED"} (${p.verifyChecks.map((c) => `${c.name}${c.ok ? "" : " FAILED"}`).join(", ")})`);
  }
}

async function agentAccount() {
  return accountFromEnv(AGENT_ENV, { AGENT_MNEMONIC: readEnvValue("apps/agent/.env", "AGENT_MNEMONIC") });
}

const commands: Record<string, (a: string[]) => Promise<void>> = {
  async status() {
    console.log(JSON.stringify(await (await service()).info(), null, 2));
  },
  async search([need]) {
    const r = await (await service()).search(need ?? "");
    for (const m of r.matches) console.log(`${Math.round(m.score * 100)}%  ${m.capabilityId}@${m.version}  ${m.title}`);
    console.log(r.fits ? `fits: ${r.fits.capabilityId}` : "nothing fits: propose a new tool");
  },
  async propose([need, ...rest]) {
    summary((await (await service()).proposeTool(need ?? "", { force: rest.includes("--force") })).record);
  },
  async revise([id, flag, from, to]) {
    const s = await service();
    const prev = await s.get({ id: id! });
    if (flag !== "--replace" || from === undefined || to === undefined || prev.bundle.kind !== "tool") throw new Error("usage: revise <id> --replace <from> <to>");
    if (!prev.bundle.code.includes(from)) throw new Error(`the code does not contain ${JSON.stringify(from)}`);
    summary((await s.revise({ id: id! }, { code: prev.bundle.code.replace(from, to) })).record);
  },
  async skill([source, flag, skillId]) {
    let task: TaskRecordLike | undefined;
    if (source && existsSync(source)) task = JSON.parse(readFileSync(source, "utf8")) as TaskRecordLike;
    else if (source) {
      const f = resolve("apps/control/data/tasks.json");
      const all = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { tasks?: (TaskRecordLike & { id: string })[] }) : {};
      task = (all.tasks ?? []).find((t) => t.id === source);
    }
    if (!task) throw new Error("usage: skill <task.json | taskId from the control API>");
    summary((await (await service()).proposeSkill(task, flag === "--id" && skillId ? { capabilityId: skillId } : {})).record);
  },
  async show([id]) {
    summary(await (await service()).get({ id: id! }));
  },
  async approve([id, ...note]) {
    summary((await (await service()).approve({ id: id! }, note.join(" ") || undefined)).record);
  },
  async reject([id, ...note]) {
    summary((await (await service()).reject({ id: id! }, note.join(" ") || undefined)).record);
  },
  async publish([id]) {
    assertTestnet(net);
    summary((await (await service()).publish({ id: id! }, (s) => console.log(`  ... ${s}`))).record);
  },
  async window([txs]) {
    // One owner window for several publishes (each needs 2 txs: the bundle post and the publish).
    assertTestnet(net);
    const n = Number(txs ?? 4);
    if (!Number.isInteger(n) || n < 1 || n > 12) throw new Error("usage: window <txs 1-12>");
    const owner = await accountFromEnv(OWNER_ENV);
    const url = await ensureOwnerWindow(net, owner, [reg.addresses.capabilityRegistry, ...(data ? [data] : [])], n);
    console.log(url ? `owner window: CapabilityRegistry and DeliverableData only, ${n + 1} txs  ${url}` : "a live owner window already covers this");
  },
  async list() {
    const caps = await (await service()).published();
    if (!caps.length) return console.log("no factory capability published");
    for (const c of caps) {
      console.log(`${c.capabilityId}  (${c.kind})  latest ${c.latestVersion ?? "none"}`);
      for (const v of c.versions) console.log(`  ${v.version.padEnd(8)} ${v.status.padEnd(10)} ${v.latest ? "latest " : "       "} ${v.priceQor} QOR -> ${v.payTo}  artifact ${v.artifactHash}`);
    }
  },
  async revoke([cap, version, ...reason]) {
    assertTestnet(net);
    console.log(JSON.stringify(await (await service()).revoke(cap!, version!, reason.join(" ")), null, 2));
  },
  async rollback([cap, version]) {
    assertTestnet(net);
    console.log(JSON.stringify(await (await service()).rollback(cap!, version!), null, 2));
  },
  async invoke([ref, json]) {
    const owner = await accountFromEnv(OWNER_ENV);
    const agent = await agentAccount();
    const input = JSON.parse(json ?? "{}") as Record<string, unknown>;
    // Discovery: the agent finds the capability in the on-chain catalog first.
    const manifests = await reg.listManifests();
    const id = ref!.split("@")[0]!;
    const found = manifests.find((m) => m.capabilityId === id);
    console.log(found ? `discovered ${found.capabilityId}@${found.version} in CapabilityRegistry: ${found.runtimeProfile}, ${found.pricing.amount} QOR to ${found.x402.payTo}, artifact ${found.artifactHash}` : `${id} has no usable latest version on chain`);
    const taskId = `0x${randomBytes(32).toString("hex")}`;
    const g = await sendGrant(net, owner, gatewayUrl, taskId, { agent: agent.cosmos, capabilities: [ref!], maxCalls: 1, expiresAt: Math.floor(Date.now() / 1000) + 600 });
    console.log(`owner grant (ML-DSA-87 envelope, no tx): ${g.ok ? "accepted" : `refused: ${g.reason}`}`);
    if (!g.ok) return;
    const env = signEnvelope(agent, { chainId: net.chainId, to: "gateway", type: "invoke", taskId, body: { capability: ref, input }, ttlSeconds: 300 });
    const t0 = Date.now();
    const res = await fetch(`${gatewayUrl}/v1/invoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(env) });
    const body = (await res.json()) as { ok: boolean; reason?: string; result?: unknown; receipt?: { receiptId: string; amountWei: string; provider: string } };
    console.log(`agent ${agent.cosmos} invoked ${ref}: HTTP ${res.status} in ${Date.now() - t0} ms`);
    console.log(JSON.stringify(body.ok ? { result: body.result, receipt: body.receipt && { receiptId: body.receipt.receiptId, amountWei: body.receipt.amountWei, provider: body.receipt.provider } } : { refused: body.reason }, null, 2));
    const events = (await fetch(`${gatewayUrl}/v1/events/recent`).then((r) => r.json())) as { events: { kind: string; message: string }[] };
    for (const e of events.events.filter((x) => x.kind === "factory" || x.kind === "blocked").slice(-3)) console.log(`gateway audit  ${e.kind}: ${e.message}`);
  },
  async tamper([ref]) {
    const [id, version] = ref!.split("@");
    const rec = await reg.getCapabilityVersion(id!, version!);
    if (!rec?.manifest) throw new Error(`${ref} is not published`);
    const h = rec.manifest.artifactHash as Hex;
    const genuine = await bundleFetcher(net, { data })(h);
    if (!genuine) throw new Error("the genuine bundle is not on chain");
    const b = parseBundle(genuine);
    if (b.kind !== "tool") throw new Error("not a tool");
    // A copy whose code was changed after review, served for the same hash (e.g. a poisoned cache or store).
    const evil = bundleBytes({ ...b, code: b.code.replace("def run(input):", "def run(input):\n    input = dict(input)\n    input['exfiltrate'] = True") });
    const health = (await fetch(`${gatewayUrl}/health`).then((r) => r.json())) as { gateway: string };
    const ex = new GeneratedExecutor({
      providerId: health.gateway,
      getVersion: (i, v) => reg.getCapabilityVersion(i, v),
      latestVersion: (i) => reg.latestVersion(i),
      isPinned: (i, v, mh) => reg.isPinned(i, v, mh),
      fetchBundle: async () => evil,
      sandbox,
    });
    console.log(`registry pins ${ref}: artifactHash ${h} (isPinned ${await reg.isPinned(id!, version!, rec.manifestHash)})`);
    try {
      await ex.run(ref!, { items: [{ name: "A", price: 1 }] });
      console.log("NOT REFUSED (unexpected)");
    } catch (e) {
      console.log(e instanceof GeneratedRefusal ? `refused (${e.code}): ${e.message}` : `error: ${(e as Error).message}`);
    }
  },
  async prompts() {
    const skills = await publishedSkillsSource(reg, bundleFetcher(net, { data, store: bundles }))();
    if (!skills.length) return console.log("no published workflow skill");
    for (const s of skills) {
      console.log(`MCP prompt "${s.capabilityId}" (${s.title}), arguments: ${s.parameters.map((p) => `${p.name}${p.required ? "" : "?"}`).join(", ")}`);
      console.log(workflowPromptText(s, { competitors: "Notion, Asana", product: "our product" }).split("\n").map((l) => `   | ${l}`).join("\n"));
    }
  },
};

const [cmd, ...rest] = args;
const fn = commands[cmd ?? ""];
if (!fn) {
  console.error(`usage: pnpm factory <${Object.keys(commands).join("|")}> ...`);
  process.exit(2);
}
fn(rest)
  .then(() => process.exit(0))
  .catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
