/**
 * wallet: the owner account's post-quantum setup (root .env).
 *
 *   pnpm wallet status                       addresses, balance, ML-DSA-87 key, EVM window
 *   pnpm wallet register                     register the ML-DSA-87 key (once, before anything else)
 *   pnpm wallet window [blocks] [txs] [--targets 0xA,0xB] [--max-qor N]   open a scoped EVM window
 *   pnpm wallet close                        close the EVM window now
 *
 * Adapted from window.ts in github.com/qorechain/build-before-qday (Apache-2.0).
 */
import { resolve } from "node:path";
import {
  OWNER_ENV,
  accountFromEnv,
  closeWindow,
  formatUqor,
  loadEnv,
  openWindow,
  pqcKeyState,
  qorToUqor,
  qoreNetwork,
  registerPqcKey,
  txUrl,
  windowStatus,
} from "@qorax/core";

loadEnv(resolve(".env"));
const net = qoreNetwork();

async function balance(address: string): Promise<string> {
  const r = await fetch(`${net.rest}/cosmos/bank/v1beta1/balances/${address}`);
  if (!r.ok) return "0";
  const b = (await r.json()) as { balances?: { denom: string; amount: string }[] };
  return b.balances?.find((x) => x.denom === "uqor")?.amount ?? "0";
}

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async status() {
    const acc = await accountFromEnv(OWNER_ENV);
    console.log(`network   ${net.name} (${net.chainId}, EVM ${net.evmChainId})`);
    console.log(`account   ${acc.evm}  (${acc.cosmos})`);
    console.log(`balance   ${formatUqor(await balance(acc.cosmos))}`);
    const key = await pqcKeyState(net, acc);
    console.log(`ML-DSA-87 ${key === "unregistered" ? "not registered (run: pnpm wallet register)" : key === "registered" ? "registered" : "registered, but NOT the key this phrase derives"}`);
    const w = await windowStatus(net, acc.cosmos);
    if (!w.found) console.log("window    none (run: pnpm wallet window)");
    else {
      const scope = w.nativeOnly ? "native QOR only" : w.allowedTargets.length ? `targets ${w.allowedTargets.join(", ")}` : "any target";
      console.log(`window    ${w.live ? "live" : "not usable"}: ${w.remainingBlocks} blocks, ${w.remainingTxs} txs, ${formatUqor(w.remainingValue)} left; ${scope}`);
    }
  },
  async register() {
    const acc = await accountFromEnv(OWNER_ENV);
    const res = await registerPqcKey(net, acc);
    if (!res) return console.log("The ML-DSA-87 key is already registered; nothing to do.");
    console.log(res.code === 0 ? `registered  ${txUrl(net, res.transactionHash)}` : `REFUSED code ${res.code}: ${res.rawLog}`);
    if (res.code !== 0) process.exitCode = 1;
  },
  async window(args) {
    const acc = await accountFromEnv(OWNER_ENV);
    const t = args.indexOf("--targets");
    const m = args.indexOf("--max-qor");
    const allowedTargets = t >= 0 ? (args[t + 1] ?? "").split(",").filter(Boolean) : undefined;
    // The cap covers value PLUS fees: raise it when a transaction sends QOR (e.g. a task budget).
    const maxValueUqor = m >= 0 ? qorToUqor(args[m + 1] ?? "") : undefined;
    const nums = args.filter((a, i) => !a.startsWith("--") && i !== t + 1 && i !== m + 1);
    const blocks = BigInt(nums[0] ?? process.env.QORE_WINDOW_BLOCKS ?? "600");
    const maxTxs = BigInt(nums[1] ?? process.env.QORE_WINDOW_TXS ?? "5");
    const res = await openWindow(net, acc, { blocks, maxTxs, perTxGas: 3_000_000n, allowedTargets, maxValueUqor });
    if (res.code !== 0) {
      console.log(`REFUSED code ${res.code}: ${res.rawLog}`);
      process.exitCode = 1;
      return;
    }
    console.log(`window opened: ${blocks} blocks, ${maxTxs} txs${allowedTargets?.length ? `, targets ${allowedTargets.join(", ")}` : ""}`);
    console.log(`  ${txUrl(net, res.transactionHash)}`);
  },
  async close() {
    const acc = await accountFromEnv(OWNER_ENV);
    const res = await closeWindow(net, acc);
    console.log(res.code === 0 ? `window closed  ${txUrl(net, res.transactionHash)}` : `REFUSED code ${res.code}: ${res.rawLog}`);
  },
};

const [cmd = "status", ...rest] = process.argv.slice(2);
const run = commands[cmd];
if (!run) {
  console.error("Use: status | register | window [blocks] [txs] [--targets 0xA,0xB] [--max-qor N] | close");
  process.exit(1);
}
run(rest).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
