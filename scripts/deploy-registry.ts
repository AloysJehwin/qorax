/**
 * deploy-registry: deploy the five Qorax registries from the owner's recovery phrase.
 *
 *   pnpm deploy:registry [--escrow 0x...] [--no-window] [--keep receiptRegistry,deliverableRegistry]
 *
 * --keep reuses the named contracts from the previous record instead of redeploying them
 * (only for contracts that depend on nothing being replaced).
 *
 * Builds with the optimizer (production profile), opens the owner's own UNSCOPED EVM window
 * (a scoped window refuses contract creation) sized for five deployments, then deploys
 * AgentRegistry, CapabilityRegistry, PolicyManager, ReceiptRegistry and DeliverableRegistry
 * against the TaskEscrow at ESCROW_ADDRESS. Every deployment is estimated first and sent
 * with the estimate x1.3 (the chain bills at least half the gas limit).
 *
 * Writes contracts/deployments/<network>.registry.json and prints the env lines to add. It
 * never edits .env files.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPublicClient, createWalletClient, encodeDeployData, getAddress, http, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  OWNER_ENV,
  REGISTRY_ENV,
  accountFromEnv,
  assertTestnet,
  classifyEvmWindowRejection,
  evmChain,
  loadEnv,
  openWindow,
  qorToUqor,
  qoreNetwork,
  txUrl,
  windowStatus,
  type RegistryAddresses,
} from "@qorax/core";

loadEnv(resolve(".env"));
const net = qoreNetwork();
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function artifact(name: string): { abi: Abi; bytecode: Hex } {
  const path = resolve(`contracts/artifacts/contracts/${name}.sol/${name}.json`);
  if (!existsSync(path)) throw new Error(`${name} is not compiled: run pnpm contracts:build`);
  return JSON.parse(readFileSync(path, "utf8")) as { abi: Abi; bytecode: Hex };
}

async function waitForLiveWindow(address: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const w = await windowStatus(net, address);
    if (w.live) return;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("the window did not become live");
}

async function main(): Promise<void> {
  assertTestnet(net);
  const escrowArg = flag("--escrow") ?? process.env.ESCROW_ADDRESS;
  if (!escrowArg) throw new Error("Set ESCROW_ADDRESS in .env or pass --escrow 0x...: the registries read tasks from TaskEscrow");
  const escrow = getAddress(escrowArg);
  const owner = await accountFromEnv(OWNER_ENV);
  const chain = evmChain(net);
  const pub = createPublicClient({ chain, transport: http() });
  const wallet = createWalletClient({ account: privateKeyToAccount(owner.privateKey as Hex), chain, transport: http() });
  if ((await pub.getCode({ address: escrow })) === undefined) throw new Error(`no contract at ESCROW_ADDRESS ${escrow}`);

  if (!args.includes("--no-window")) {
    const w = await openWindow(net, owner, { blocks: 300, maxTxs: 5, maxValueUqor: qorToUqor("5") });
    if (w.code !== 0) throw new Error(`the chain refused the owner's window: ${w.rawLog}`);
    console.log(`owner window: unscoped, 5 txs, 5 QOR cap  ${txUrl(net, w.transactionHash)}`);
    await waitForLiveWindow(owner.cosmos);
  }

  const deployed: Partial<RegistryAddresses> = {};
  const txs: Record<string, string> = {};
  let fromBlock: bigint | undefined;
  async function deploy(name: string, key: keyof RegistryAddresses, ctorArgs: Address[]): Promise<Address> {
    const { abi, bytecode } = artifact(name);
    const data = encodeDeployData({ abi, bytecode, args: ctorArgs });
    const gas = ((await pub.estimateGas({ account: wallet.account, data })) * 13n) / 10n;
    let hash: Hex;
    try {
      hash = await wallet.sendTransaction({ data, gas });
    } catch (e) {
      const w = classifyEvmWindowRejection(e);
      throw new Error(w ? `EVM window refused the deploy of ${name}: ${w}` : e instanceof Error ? e.message : String(e));
    }
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`${name} deploy reverted: ${txUrl(net, hash)}`);
    fromBlock ??= r.blockNumber;
    deployed[key] = getAddress(r.contractAddress);
    txs[name] = hash;
    console.log(`${name.padEnd(20)} ${r.contractAddress}  gas ${r.gasUsed}  ${txUrl(net, hash)}`);
    return deployed[key]!;
  }

  // --keep receiptRegistry,deliverableRegistry: reuse those from the previous record.
  const out = resolve(`contracts/deployments/${net.name}.registry.json`);
  type DeployRecord = { contracts: RegistryAddresses; deployTxs: Record<string, string>; fromBlock: string; superseded?: unknown[] };
  const previous = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as DeployRecord) : undefined;
  const keep = new Set((flag("--keep") ?? "").split(",").filter(Boolean));
  async function deployOrKeep(name: string, key: keyof RegistryAddresses, ctorArgs: Address[]): Promise<Address> {
    if (!keep.has(key)) return deploy(name, key, ctorArgs);
    const addr = previous?.contracts[key];
    if (!addr) throw new Error(`--keep ${key}: no previous address in ${out}`);
    deployed[key] = addr;
    txs[name] = previous.deployTxs[name] ?? "";
    console.log(`${name.padEnd(20)} ${addr}  kept from the previous deployment`);
    return addr;
  }

  console.log(`deploying from ${owner.evm} against TaskEscrow ${escrow} ...`);
  const agents = await deployOrKeep("AgentRegistry", "agentRegistry", [escrow]);
  const caps = await deployOrKeep("CapabilityRegistry", "capabilityRegistry", [agents]);
  await deployOrKeep("PolicyManager", "policyManager", [escrow, caps]);
  await deployOrKeep("ReceiptRegistry", "receiptRegistry", [escrow]);
  await deployOrKeep("DeliverableRegistry", "deliverableRegistry", [escrow]);

  mkdirSync(resolve("contracts/deployments"), { recursive: true });
  const record = {
    network: net.chainId,
    evmChainId: net.evmChainId,
    deployer: owner.evm,
    escrow,
    fromBlock: (fromBlock ?? BigInt(previous?.fromBlock ?? 0)).toString(),
    deployedAt: new Date().toISOString(),
    compiler: "solc 0.8.28, optimizer 200 runs (hardhat production profile)",
    contracts: deployed,
    deployTxs: txs,
    superseded: [
      ...(previous?.superseded ?? []),
      ...(previous ? [{ contracts: Object.fromEntries(Object.entries(previous.contracts).filter(([k]) => !keep.has(k))), deployTxs: previous.deployTxs }] : []),
    ],
  };
  writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`\nwrote ${out}\nAdd to .env (and to apps/gateway/.env and apps/agent/.env where needed):`);
  for (const [k, name] of Object.entries(REGISTRY_ENV)) console.log(`${name}=${deployed[k as keyof RegistryAddresses]}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
