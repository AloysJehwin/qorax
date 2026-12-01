/**
 * deliverable: the owner's side of sealed delivery. Runs on the owner's machine with the
 * root .env (QORE_MNEMONIC); the seal key never leaves it.
 *
 *   pnpm deliverable key                     print the owner's seal public key (no secret)
 *   pnpm deliverable publish-key             publish it in AgentRegistry (owner window, registry only)
 *   pnpm deliverable verify <tokenId>        check a token from the chain alone (no key needed)
 *   pnpm deliverable open <tokenId> [--out <dir>]   verify, fetch, decrypt, write the file
 *   pnpm deliverable accept <tokenId>        accept the delivery on chain
 *   pnpm deliverable fetch <sealedHash> [--out <dir>]   fetch sealed bytes by hash and decrypt them
 *   pnpm deliverable deploy-data [--write-env]   deploy DeliverableData from the owner account
 *
 * Settings (root .env, all optional: the testnet contracts are built in): DELIVERABLE_REGISTRY_ADDRESS, DELIVERABLE_DATA_ADDRESS,
 * AGENT_REGISTRY_ADDRESS, DELIVERABLE_STORE_DIR, DELIVERABLE_REGISTRY_FROM_BLOCK.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPublicClient, createWalletClient, http, keccak256, toHex, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  OWNER_ENV,
  acceptDeliverable,
  accountFromEnv,
  classifyEvmWindowRejection,
  deliveryAddresses,
  deriveOwnerKemKeypair,
  evmChain,
  fetchSealedDeliverable,
  loadEnv,
  localSealedStore,
  openAnchoredDeliverable,
  openDeliverableFile,
  openWindow,
  publishOwnerKemKey,
  qoreNetwork,
  safeDeliverableName,
  setEnvValue,
  txUrl,
  verifyDeliverable,
  type DeliverableVerification,
} from "@qorax/core";

loadEnv(resolve(".env"));
const net = qoreNetwork();
const env = (k: string): string | undefined => process.env[k]?.trim() || undefined;
const need = (k: string): string => {
  const v = env(k);
  if (!v) throw new Error(`Set ${k} in .env`);
  return v;
};
const owner = () => accountFromEnv(OWNER_ENV);
/** DeliverableRegistry, DeliverableData and AgentRegistry: env, else the built-in testnet deployment. */
const addrs = () => {
  const a = deliveryAddresses(net);
  if (!a) throw new Error("sealed delivery is off (SEALED_DELIVERY=off) or has no DeliverableRegistry on this network; set DELIVERABLE_REGISTRY_ADDRESS");
  return a;
};
const sealKeys = async () => deriveOwnerKemKeypair(await owner(), need("QORE_MNEMONIC"));
const store = () => localSealedStore(env("DELIVERABLE_STORE_DIR") ?? resolve(".deliverables"));
const userPath = (p: string) => resolve(process.env.INIT_CWD ?? process.cwd(), p);
const flag = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const tokenArg = (v: string | undefined): bigint => {
  if (!v || !/^\d+$/.test(v)) throw new Error("Give a token id, e.g. pnpm deliverable open 1");
  return BigInt(v);
};
const verifyOpts = () => ({
  ...(env("ESCROW_ADDRESS") ? { escrow: env("ESCROW_ADDRESS") as Address } : {}),
  ...(env("DELIVERABLE_REGISTRY_FROM_BLOCK") ? { fromBlock: BigInt(env("DELIVERABLE_REGISTRY_FROM_BLOCK")!) } : {}),
});

function printVerification(v: DeliverableVerification): void {
  if (v.record) {
    const r = v.record;
    console.log(`token        #${r.tokenId}  (holder ${r.holder ?? "?"})`);
    console.log(`task         ${r.taskId}`);
    console.log(`owner        ${r.owner}   agent ${r.agent ?? "?"}`);
    console.log(`contentHash  ${r.contentHash}`);
    console.log(`sealedHash   ${r.sealedHash}`);
    console.log(`uri          ${r.uri}${r.accepted ? "   (accepted)" : ""}`);
    if (r.anchorTx) console.log(`anchored     ${txUrl(net, r.anchorTx)}`);
  }
  for (const [k, s] of Object.entries(v.checks)) console.log(`  ${s === "ok" ? "ok     " : s === "skipped" ? "skipped" : "FAILED "} ${k}`);
  for (const p of v.problems) console.log(`  problem: ${p}`);
  console.log(v.ok ? "VERIFIED from the chain" : "NOT VERIFIED");
}

/**
 * A window on the owner account admitting one contract, for one or two transactions. Its
 * value cap must cover gas limit x max fee: publishing the 1,600-byte seal key stores ~50
 * slots (estimate ~1.22M gas, limit ~1.59M at x1.3), so publish-key asks for 2M per tx.
 */
async function ownerWindow(target: string, maxTxs = 1, perTxGas = 600_000n): Promise<void> {
  const res = await openWindow(net, await owner(), { blocks: 300, maxTxs, perTxGas, maxFeePerGasWei: 300_000_000_000n, allowedTargets: [target] });
  if (res.code !== 0) throw new Error(`the chain refused the owner's window: ${res.rawLog}`);
  console.log(`window   owner, ${target} only  ${txUrl(net, res.transactionHash)}`);
}

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async key() {
    const k = await sealKeys();
    console.log(`owner        ${(await owner()).evm}`);
    console.log(`seal key     ML-KEM-1024 + X25519, ${k.publicKey.length} bytes, keccak ${keccak256(k.publicKey).slice(0, 18)}...`);
    console.log(`\nOWNER_MLKEM_PUBLIC_KEY=${toHex(k.publicKey)}`);
  },

  async "publish-key"() {
    const registry = addrs().agentRegistry ?? need("AGENT_REGISTRY_ADDRESS");
    const k = await sealKeys();
    await ownerWindow(registry, 1, 2_000_000n);
    const r = await publishOwnerKemKey(net, await owner(), registry as Address, k.publicKey);
    console.log(`${r.updated ? "updated" : "published"}: ML-KEM-1024 + X25519 seal key in AgentRegistry  gas ${r.gasUsed}  ${txUrl(net, r.txHash)}`);
  },

  async verify([id]) {
    const registry = addrs().registry;
    const data = addrs().data;
    const v = await verifyDeliverable(net, registry, tokenArg(id), (r) => fetchSealedDeliverable(net, { data, store: store() }, r.sealedHash), verifyOpts());
    printVerification(v);
    if (!v.ok) process.exitCode = 1;
  },

  async open(args) {
    const tokenId = tokenArg(args[0]);
    const registry = addrs().registry;
    const data = addrs().data;
    const r = await openAnchoredDeliverable(net, registry, tokenId, await sealKeys(), { data, store: store() }, verifyOpts());
    printVerification(r.verification);
    if (!r.file) {
      console.log(`NOT OPENED: ${r.error}`);
      process.exitCode = 1;
      return;
    }
    const dir = userPath(flag(args, "--out") ?? ".deliverables/opened");
    mkdirSync(dir, { recursive: true });
    const path = resolve(dir, `${tokenId}-${safeDeliverableName(r.file.name, "deliverable.bin")}`);
    writeFileSync(path, r.file.plaintext);
    console.log(`\nopened with your seal key (derived from your phrase, on this machine): ${path}`);
  },

  async accept([id]) {
    const registry = addrs().registry;
    await ownerWindow(registry);
    const r = await acceptDeliverable(net, await owner(), registry as Address, tokenArg(id));
    console.log(`accepted  gas ${r.gasUsed}  ${txUrl(net, r.txHash)}`);
  },

  async fetch(args) {
    const hash = args[0];
    if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("Use: pnpm deliverable fetch <sealedHash> [--out <dir>]");
    const data = addrs().data;
    const sealed = await fetchSealedDeliverable(net, { data, store: store() }, hash as Hex);
    if (!sealed) throw new Error("not found on chain (DeliverableData) or in the store");
    const f = openDeliverableFile(await sealKeys(), sealed, { sealedHash: hash as Hex, chainId: net.chainId });
    const dir = userPath(flag(args, "--out") ?? ".deliverables/opened");
    mkdirSync(dir, { recursive: true });
    const path = resolve(dir, `${hash.slice(2, 10)}-${safeDeliverableName(f.name, "deliverable.bin")}`);
    writeFileSync(path, f.plaintext);
    console.log(`fetched ${sealed.length} sealed bytes, sha256 matches; opened ${f.plaintext.length} bytes, contentHash ${f.contentHash}`);
    console.log(path);
  },

  async "deploy-data"(args) {
    const artifact = resolve("contracts/artifacts/contracts/DeliverableData.sol/DeliverableData.json");
    if (!existsSync(artifact)) throw new Error("DeliverableData is not compiled: run pnpm contracts:build");
    const { abi, bytecode } = JSON.parse(readFileSync(artifact, "utf8")) as { abi: Abi; bytecode: Hex };
    const o = await owner();
    // Contract creation needs an UNSCOPED window: one transaction, then it is spent.
    const w = await openWindow(net, o, { blocks: 200, maxTxs: 1, perTxGas: 600_000n });
    if (w.code !== 0) throw new Error(`the chain refused the owner's window: ${w.rawLog}`);
    console.log(`window   owner, 1 tx (contract creation)  ${txUrl(net, w.transactionHash)}`);
    const chain = evmChain(net);
    const wallet = createWalletClient({ account: privateKeyToAccount(o.privateKey as Hex), chain, transport: http() });
    const pub = createPublicClient({ chain, transport: http() });
    const gas = ((await pub.estimateGas({ account: wallet.account, data: bytecode })) * 13n) / 10n;
    let hash: Hex;
    try {
      hash = await wallet.deployContract({ abi, bytecode, gas });
    } catch (e) {
      const why = classifyEvmWindowRejection(e);
      throw new Error(why ? `EVM window refused the deploy: ${why}` : e instanceof Error ? e.message : String(e));
    }
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy reverted: ${txUrl(net, hash)}`);
    console.log(`DeliverableData  ${r.contractAddress}  gas ${r.gasUsed}`);
    console.log(`  ${txUrl(net, hash)}`);
    if (args.includes("--write-env")) {
      for (const f of [".env", "apps/agent/.env"]) {
        if (existsSync(f)) {
          setEnvValue(f, "DELIVERABLE_DATA_ADDRESS", r.contractAddress);
          console.log(`  DELIVERABLE_DATA_ADDRESS written to ${f}`);
        }
      }
    }
  },
};

const [cmd = "key", ...rest] = process.argv.slice(2);
const command = commands[cmd];
if (!command) {
  console.error("Use: key | publish-key | verify <tokenId> | open <tokenId> [--out dir] | accept <tokenId> | fetch <sealedHash> | deploy-data [--write-env]");
  process.exit(1);
}
command(rest).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
