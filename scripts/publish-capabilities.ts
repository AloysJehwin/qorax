/**
 * publish-capabilities: put the gateway's capabilities in the on-chain registry.
 *
 *   pnpm registry:publish [--no-window] [--artifacts-root <dir>] [--only oracle.price,pool.snapshot]
 *
 * --only publishes just the named capabilities (signed manifests and evidence for those only;
 * the evidence goes to <network>.publish-<ids>.json so earlier records are kept).
 *
 * --artifacts-root hashes the gateway source files of another checkout (for example the
 * merged branch), so the pinned artifact hashes describe the code that actually ships.
 *
 *  1. Registers three identities in AgentRegistry, all owned by the owner: the owner itself,
 *     the gateway (the provider) and the agent. The gateway and agent each sign their
 *     consent with their own ML-DSA-87 key; the contract checks it with pqcVerify.
 *  2. Builds the manifests of research.competitors, docs.outline and model.claude, with
 *     x402 terms paying PROVIDER_ADDRESS the price at /x402/<id>, and has the gateway sign
 *     each one (off chain, domain qorax:manifest:v1) and its publish message (on chain).
 *  3. The owner sends the publishes on the gateway's behalf: CapabilityRegistry checks the
 *     gateway's ML-DSA-87 signature against the gateway's key on chain either way, and the
 *     owner's account pays the gas, so the gateway's small balance stays untouched.
 *  4. Re-reads every version from the chain and verifies it.
 *
 * Idempotent: identities and versions already on chain are skipped. A version that exists
 * with a different manifest is reported, not overwritten (versions are immutable: publish a
 * new version instead). Signed manifests go to contracts/deployments/manifests/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AGENT_ENV,
  GATEWAY_ENV,
  OWNER_ENV,
  accountFromEnv,
  assertTestnet,
  loadEnv,
  manifestHash,
  openWindow,
  qorToUqor,
  qoreNetwork,
  readEnvValue,
  registryClient,
  signManifest,
  txUrl,
  windowStatus,
  type UnifiedAccount,
} from "@qorax/core";
import { getAddress, type Hex } from "viem";
import { gatewayManifests } from "./lib/gateway-manifests.ts";

loadEnv(resolve(".env"));
const net = qoreNetwork();
const args = process.argv.slice(2);

async function main(): Promise<void> {
  assertTestnet(net);
  const reg = registryClient(net);
  const owner = await accountFromEnv(OWNER_ENV);
  const gateway = await accountFromEnv(GATEWAY_ENV, { GATEWAY_MNEMONIC: readEnvValue("apps/gateway/.env", "GATEWAY_MNEMONIC") });
  const agent = await accountFromEnv(AGENT_ENV, { AGENT_MNEMONIC: readEnvValue("apps/agent/.env", "AGENT_MNEMONIC") });
  const payTo = getAddress(process.env.PROVIDER_ADDRESS ?? readEnvValue("apps/gateway/.env", "PROVIDER_ADDRESS") ?? "");
  const endpoint = process.env.GATEWAY_PUBLIC_URL?.trim() || "https://qorax-navy.vercel.app";
  const evidence: Record<string, unknown> = { network: net.chainId, addresses: reg.addresses, txs: {} as Record<string, string> };
  const txs = evidence.txs as Record<string, string>;

  // --artifacts-root <dir>: hash the gateway files of another checkout (e.g. the merged code).
  const ai = args.indexOf("--artifacts-root");
  const artifactsRoot = ai >= 0 ? resolve(args[ai + 1] ?? ".") : ".";
  const oi = args.indexOf("--only");
  const only = oi >= 0 ? new Set((args[oi + 1] ?? "").split(",").filter(Boolean)) : undefined;
  const manifests = gatewayManifests(gateway.cosmos, payTo, artifactsRoot).filter((m) => !only || only.has(m.capabilityId));
  if (only && manifests.length !== only.size) throw new Error(`--only: no recipe for ${[...only].filter((id) => !manifests.some((m) => m.capabilityId === id)).join(", ")}`);
  if (artifactsRoot !== ".") console.log(`artifact hashes from the gateway files under ${artifactsRoot}`);
  const signatures = new Map(manifests.map((m) => [m, signManifest(gateway, m)]));
  const outDir = resolve("contracts/deployments/manifests");
  mkdirSync(outDir, { recursive: true });
  for (const m of manifests) {
    const file = resolve(outDir, `${m.capabilityId}@${m.version}.json`);
    const signed = { manifest: m, manifestHash: manifestHash(m), signer: gateway.cosmos, signatureAlgorithm: "ML-DSA-87", domain: "qorax:manifest:v1", signature: signatures.get(m) };
    writeFileSync(file, `${JSON.stringify(signed, null, 2)}\n`);
  }
  console.log(`signed ${manifests.length} manifests with the gateway's ML-DSA-87 key -> ${outDir}`);

  if (!args.includes("--no-window")) {
    const w = await openWindow(net, owner, {
      blocks: 300,
      maxTxs: 8,
      allowedTargets: [reg.addresses.agentRegistry, reg.addresses.capabilityRegistry],
      maxValueUqor: qorToUqor("3"),
    });
    if (w.code !== 0) throw new Error(`the chain refused the owner's window: ${w.rawLog}`);
    txs.ownerWindow = txUrl(net, w.transactionHash);
    console.log(`owner window: AgentRegistry + CapabilityRegistry only, 8 txs, 3 QOR cap  ${txs.ownerWindow}`);
    for (let i = 0; i < 20 && !(await windowStatus(net, owner.cosmos)).live; i++) await new Promise((r) => setTimeout(r, 3000));
  }

  // 1. Identities, all owned by the owner.
  const ids: Record<string, bigint> = {};
  const subjects: [string, UnifiedAccount, string][] = [
    ["owner", owner, ""],
    ["gateway", gateway, endpoint],
    ["agent", agent, ""],
  ];
  for (const [label, acc, ep] of subjects) {
    const existing = await reg.identityOf(acc.evm as Hex);
    if (existing) {
      ids[label] = existing.agentId;
      console.log(`identity ${label.padEnd(8)} agentId ${existing.agentId} (already registered)`);
      continue;
    }
    const { agentId, tx } = await reg.registerIdentity(owner, { qorAddress: acc.cosmos, evmAddress: acc.evm as Hex, endpoint: ep }, acc === owner ? undefined : acc);
    ids[label] = agentId;
    txs[`identity:${label}`] = tx.url;
    console.log(`identity ${label.padEnd(8)} agentId ${agentId}  gas ${tx.gasUsed}  ${tx.url}`);
  }
  evidence.agentIds = Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, v.toString()]));

  // 2-3. Publish each manifest for the gateway (provider = gateway identity).
  for (const m of manifests) {
    const name = `${m.capabilityId}@${m.version}`;
    const onChain = await reg.getCapabilityVersion(m.capabilityId, m.version);
    if (onChain) {
      const same = onChain.manifestHash === manifestHash(m);
      console.log(`publish  ${name.padEnd(26)} ${same ? "already published" : "PINNED with a different manifest: the code changed, publish a new version"}`);
      continue;
    }
    const { tx, manifestHash: mh } = await reg.publishCapability(owner, m, ids.gateway!, gateway);
    txs[`publish:${name}`] = tx.url;
    console.log(`publish  ${name.padEnd(26)} ${mh}  gas ${tx.gasUsed}  ${tx.url}`);
  }

  // 4. Fresh reads.
  for (const m of manifests) {
    const v = await reg.verifyManifestOnChain(m, { signature: signatures.get(m)! });
    console.log(`verify   ${`${m.capabilityId}@${m.version}`.padEnd(26)} ${v.ok ? "OK" : "FAILED"}  ${v.checks.filter((c) => !c.ok).map((c) => c.name).join(", ")}`);
  }
  const out = resolve(`contracts/deployments/${net.name}.publish${only ? `-${[...only].join("+")}` : ""}.json`);
  writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`evidence -> ${out}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
