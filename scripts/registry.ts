/**
 * registry: discover and check what is in the on-chain registries.
 *
 *   pnpm registry list                       every capability and version, from the contract views
 *   pnpm registry verify [id] [version]      fresh read from the chain, then verify the stored
 *                                            manifest (and its signed copy in contracts/deployments)
 *   pnpm registry identity <0x | qor1 | id>  an identity and its reputation
 *   pnpm registry scan                       CapabilityRegistry events, in 10,000-block windows
 *   pnpm registry feedback <chargeTx> <agentId> <score> [--send]
 *                                            rate an agent as a client that paid: the proof is a
 *                                            TaskEscrow.charge transaction of a task you own
 *   pnpm registry refusals [--send]          show that a tampered manifest and a replayed
 *                                            publish are refused by the live contract; --send
 *                                            also mines both as failing transactions (owner pays)
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createWalletClient, getAddress, http, keccak256, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  GATEWAY_ENV,
  OWNER_ENV,
  REGISTRY_DEPLOYMENTS,
  accountFromEnv,
  assertTestnet,
  evmChain,
  formatUqor,
  loadEnv,
  manifestHash,
  openWindow,
  qorToUqor,
  qoreNetwork,
  readEnvValue,
  registryClient,
  revertReason,
  signManifest,
  txUrl,
  verifyManifest,
  versionKey,
  windowStatus,
  WEI_PER_UQOR,
  agentRegistryAbi,
  type CapabilityManifest,
} from "@qorax/core";
import { gatewayManifests } from "./lib/gateway-manifests.ts";

loadEnv(resolve(".env"));
const net = qoreNetwork();
const reg = registryClient(net);
const qor = (wei: bigint) => formatUqor(wei / WEI_PER_UQOR);

function signedCopy(id: string, version: string): { manifest: CapabilityManifest; signature: Hex } | undefined {
  const f = resolve(`contracts/deployments/manifests/${id}@${version}.json`);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { manifest: CapabilityManifest; signature: Hex }) : undefined;
}

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async list() {
    const caps = await reg.listCapabilities();
    if (!caps.length) return console.log("no capabilities published");
    for (const c of caps) {
      const provider = await reg.getIdentity(c.providerAgentId);
      console.log(`${c.capabilityId}  provider agent ${c.providerAgentId} (${provider?.qorAddress ?? "?"})`);
      for (const v of c.versions) {
        const latest = v.versionKey === c.latestVersionKey ? "  <- latest" : "";
        console.log(`  ${v.version.padEnd(8)} ${v.status.padEnd(10)} ${qor(v.priceWei).padEnd(10)} x402 ${v.manifest?.x402.resource ?? "?"} -> ${v.manifest?.x402.payTo ?? "?"}  manifest ${v.manifestHash}${latest}`);
      }
    }
  },

  async verify([id, version]) {
    const targets = id ? [[id, version ?? (await reg.latestVersion(id))?.version ?? "1.0.0"]] : (await reg.listCapabilities()).flatMap((c) => c.versions.map((v) => [v.capabilityId, v.version]));
    let failed = 0;
    for (const [cid, ver] of targets as [string, string][]) {
      // Fresh read: the manifest under test is the one stored on chain, not a local copy.
      const onChain = await reg.getCapabilityVersion(cid, ver);
      if (!onChain?.manifest) {
        console.log(`${cid}@${ver}: not published`);
        failed++;
        continue;
      }
      const copy = signedCopy(cid, ver);
      const sameAsCopy = copy ? manifestHash(copy.manifest) === onChain.manifestHash : false;
      const r = await reg.verifyManifestOnChain(onChain.manifest, sameAsCopy ? { signature: copy!.signature } : {});
      console.log(`${cid}@${ver}  ${r.ok ? "VERIFIED" : "FAILED"}  (block ${await reg.pub.getBlockNumber()})`);
      for (const c of r.checks) console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
      if (!r.ok) failed++;
    }
    if (failed) process.exitCode = 1;
  },

  async identity([who]) {
    if (!who) throw new Error("Use: pnpm registry identity <0x... | qor1... | agentId>");
    const id = /^0x/.test(who) ? await reg.identityOf(getAddress(who)) : who.startsWith("qor1") ? await reg.identityOfQor(who) : await reg.getIdentity(BigInt(who));
    if (!id) return console.log("no identity");
    const rep = await reg.reputationOf(id.agentId);
    console.log(JSON.stringify({ ...id, agentId: id.agentId.toString(), mlkemPublicKeyBytes: (id.mlkemPublicKey.length - 2) / 2, reputation: { count: rep.count.toString(), averageScore: rep.averageScore.toString() } }, null, 2));
  },

  async scan() {
    const from = REGISTRY_DEPLOYMENTS[net.name]?.fromBlock;
    if (from === undefined) throw new Error("no recorded deployment block for this network");
    const events = await reg.scanCapabilityEvents(from);
    for (const e of events) console.log(`${e.blockNumber}  ${e.eventName}  ${JSON.stringify(e.args, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    console.log(`${events.length} events since block ${from}`);
  },

  /** Rate an agent as the task owner, proving payment with a settled TaskEscrow.charge tx. */
  async feedback([chargeTx, agentId, score, ...flags]) {
    if (!chargeTx || !agentId || !score) throw new Error("Use: pnpm registry feedback <charge tx hash> <agentId> <score 0-100> [--send]");
    assertTestnet(net);
    const owner = await accountFromEnv(OWNER_ENV);
    const proof = await reg.paymentProofFromChargeTx(chargeTx as Hex);
    const call = (p: typeof proof) => ({
      address: reg.addresses.agentRegistry,
      abi: agentRegistryAbi,
      functionName: "giveFeedback",
      args: [BigInt(agentId), Number(score), keccak256(toHex("qorax:task-delivered")), "", `0x${"0".repeat(64)}`, p],
    });
    console.log(`payment proof from ${txUrl(net, chargeTx)}: task ${proof.taskId}, receipt ${proof.receiptId}, ${qor(proof.amount)}`);
    console.log(`  inflated amount: ${(await reg.simulate(owner.evm as Hex, call({ ...proof, amount: proof.amount * 10n }))) ?? "ACCEPTED (unexpected)"}`);
    console.log(`  genuine proof:   ${(await reg.simulate(owner.evm as Hex, call(proof))) ?? "would be accepted"}`);
    if (!flags.includes("--send")) return;
    const w = await openWindow(net, owner, { blocks: 200, maxTxs: 1, allowedTargets: [reg.addresses.agentRegistry], maxValueUqor: qorToUqor("0.4") });
    if (w.code !== 0) throw new Error(`window refused: ${w.rawLog}`);
    console.log(`owner window: AgentRegistry only, 1 tx  ${txUrl(net, w.transactionHash)}`);
    for (let i = 0; i < 20 && !(await windowStatus(net, owner.cosmos)).live; i++) await new Promise((r) => setTimeout(r, 3000));
    const tx = await reg.giveFeedback(owner, BigInt(agentId), { score: Number(score), tag: keccak256(toHex("qorax:task-delivered")), proof });
    const rep = await reg.reputationOf(BigInt(agentId));
    console.log(`feedback recorded  gas ${tx.gasUsed}  ${tx.url}\nagent ${agentId}: ${rep.count} rating(s), average ${rep.averageScore}`);
  },

  async refusals(args) {
    assertTestnet(net);
    const owner = await accountFromEnv(OWNER_ENV);
    const gateway = await accountFromEnv(GATEWAY_ENV, { GATEWAY_MNEMONIC: readEnvValue("apps/gateway/.env", "GATEWAY_MNEMONIC") });
    const send = args.includes("--send");
    const provider = await reg.identityOf(gateway.evm as Hex);
    if (!provider) throw new Error("the gateway has no identity: run pnpm registry:publish first");

    // A) Tampered manifest. The gateway signs version 1.0.1 of research.competitors; an
    //    attacker swaps the payTo in the manifest bytes before submitting it.
    const payTo = getAddress(process.env.PROVIDER_ADDRESS ?? "");
    const genuine = { ...gatewayManifests(gateway.cosmos, payTo).find((m) => m.capabilityId === "research.competitors")!, version: "1.0.1" };
    const attacker = "0x000000000000000000000000000000000000dEaD";
    const tampered: CapabilityManifest = { ...genuine, x402: { ...genuine.x402, payTo: attacker } };
    const p = reg.preparePublish(genuine, provider.agentId, gateway);
    const forged = reg.preparePublish(tampered, provider.agentId, gateway).input;
    const tamperedCall = reg.publishCall(forged, p.signature);
    console.log(`A) tampered manifest (payTo -> ${attacker}) with the gateway's signature over the genuine one`);
    const manifestSig = signManifest(gateway, genuine);
    const key = (await reg.pqcKeyOf(gateway.evm as Hex)).pubkey;
    console.log(`   off chain: manifest signature valid for the genuine manifest = ${verifyManifest(genuine, manifestSig, key)}, for the tampered one = ${verifyManifest(tampered, manifestSig, key)}`);
    console.log(`   live contract (eth_call): ${(await reg.simulate(owner.evm as Hex, tamperedCall)) ?? "ACCEPTED (unexpected)"}`);

    // B) Replay: the exact calldata of the original research.competitors@1.0.0 publish.
    const evidenceFile = resolve(`contracts/deployments/${net.name}.publish.json`);
    const evidence = existsSync(evidenceFile) ? (JSON.parse(readFileSync(evidenceFile, "utf8")) as { txs: Record<string, string> }) : undefined;
    const original = evidence?.txs["publish:research.competitors@1.0.0"]?.split("/tx/")[1] as Hex | undefined;
    let replayData: Hex | undefined;
    if (original) {
      replayData = (await reg.pub.getTransaction({ hash: original })).input;
      let reason = "ACCEPTED (unexpected)";
      try {
        await reg.pub.call({ account: owner.evm as Hex, to: reg.addresses.capabilityRegistry, data: replayData });
      } catch (e) {
        reason = revertReason(e) ?? (e instanceof Error ? e.message.split("\n")[0]! : String(e));
      }
      console.log(`B) replay of the original publish tx ${txUrl(net, original)}`);
      console.log(`   live contract (eth_call): ${reason}`);
    } else console.log("B) no recorded original publish tx; skipped");

    // C) Squatting: an account registers its own key under someone else's qor1 address.
    const squatter = "0x000000000000000000000000000000000000bEEF";
    const squat = await reg.simulate(squatter, {
      address: reg.addresses.agentRegistry,
      abi: agentRegistryAbi,
      functionName: "register",
      args: [{ qorAddress: owner.cosmos, evmAddress: squatter, mlkemPublicKey: "0x", endpoint: "", metadataHash: `0x${"0".repeat(64)}` }, "0x"],
    });
    console.log(`C) ${squatter} claims the owner's qor1 address ${owner.cosmos}`);
    console.log(`   live contract (eth_call): ${squat ?? "ACCEPTED (unexpected)"}`);

    if (!send) return console.log("\n(add --send to mine A and B as failing transactions for explorer links)");
    const w = await openWindow(net, owner, { blocks: 200, maxTxs: 2, allowedTargets: [reg.addresses.capabilityRegistry], maxValueUqor: qorToUqor("0.6") });
    if (w.code !== 0) throw new Error(`window refused: ${w.rawLog}`);
    console.log(`\nowner window: CapabilityRegistry only, 2 txs  ${txUrl(net, w.transactionHash)}`);
    for (let i = 0; i < 20 && !(await windowStatus(net, owner.cosmos)).live; i++) await new Promise((r) => setTimeout(r, 3000));
    const a = await reg.sendExpectingRevert(owner, tamperedCall, 900_000n);
    console.log(`A) mined: ${a.status}  gas ${a.gasUsed}  ${a.url}`);
    if (replayData) {
      const wallet = createWalletClient({ account: privateKeyToAccount(owner.privateKey as Hex), chain: evmChain(net), transport: http() });
      const hash = await wallet.sendTransaction({ to: reg.addresses.capabilityRegistry, data: replayData, gas: 300_000n });
      const r = await reg.pub.waitForTransactionReceipt({ hash });
      console.log(`B) mined: ${r.status}  gas ${r.gasUsed}  ${txUrl(net, hash)}`);
    }
    const still = await reg.getCapabilityVersion("research.competitors", "1.0.1");
    console.log(`research.competitors@1.0.1 on chain after the attempts: ${still ? "PUBLISHED (unexpected)" : "absent"}; versionKey ${versionKey("research.competitors", "1.0.1")}`);
  },
};

const [cmd = "list", ...rest] = process.argv.slice(2);
const run = commands[cmd];
if (!run) {
  console.error("Use: list | verify [id] [version] | identity <0x|qor1|id> | scan | refusals [--send]");
  process.exit(1);
}
run(rest).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
