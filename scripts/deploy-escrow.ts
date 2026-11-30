/**
 * deploy-escrow: deploy TaskEscrow from the owner's recovery phrase (no PRIVATE_KEY needed).
 *
 *   pnpm deploy:escrow
 *
 * Needs a live, UNSCOPED EVM window on the owner account (`pnpm wallet window`): a window
 * with --targets or native-only refuses contract creation. Writes ESCROW_ADDRESS into
 * .env, apps/gateway/.env and apps/agent/.env.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPublicClient, createWalletClient, http, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { OWNER_ENV, accountFromEnv, classifyEvmWindowRejection, evmChain, loadEnv, qoreNetwork, setEnvValue, txUrl, windowStatus } from "@qorax/core";

loadEnv(resolve(".env"));
const net = qoreNetwork();

async function main(): Promise<void> {
  const artifact = resolve("contracts/artifacts/contracts/TaskEscrow.sol/TaskEscrow.json");
  if (!existsSync(artifact)) throw new Error("TaskEscrow is not compiled: run pnpm contracts:build");
  const { abi, bytecode } = JSON.parse(readFileSync(artifact, "utf8")) as { abi: Abi; bytecode: Hex };

  const owner = await accountFromEnv(OWNER_ENV);
  const w = await windowStatus(net, owner.cosmos);
  if (!w.live) throw new Error("No live EVM window on the owner account. Open one first: pnpm wallet window");
  if (w.nativeOnly || w.allowedTargets.length) {
    throw new Error("The open window is scoped, which refuses contract creation. Run pnpm wallet close, then pnpm wallet window 600 2");
  }

  const chain = evmChain(net);
  const wallet = createWalletClient({ account: privateKeyToAccount(owner.privateKey as Hex), chain, transport: http() });
  const pub = createPublicClient({ chain, transport: http() });
  console.log(`deploying TaskEscrow from ${owner.evm} ...`);
  let hash: Hex;
  try {
    hash = await wallet.deployContract({ abi, bytecode, gas: 2_500_000n });
  } catch (e) {
    const w = classifyEvmWindowRejection(e);
    throw new Error(w ? `EVM window refused the deploy: ${w}` : e instanceof Error ? e.message : String(e));
  }
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy reverted: ${txUrl(net, hash)}`);

  console.log(`TaskEscrow  ${r.contractAddress}`);
  console.log(`  ${txUrl(net, hash)}`);
  for (const f of [".env", "apps/gateway/.env", "apps/agent/.env"]) {
    if (existsSync(f)) {
      setEnvValue(f, "ESCROW_ADDRESS", r.contractAddress);
      console.log(`  ESCROW_ADDRESS written to ${f}`);
    }
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
