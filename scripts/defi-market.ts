/**
 * defi-market: SIMULATED market activity on the QoreAMM qETH/qUSD test pool. These are not
 * real traders: a bot that swaps testnet test tokens (no value) at random sizes and
 * directions, so the pool drifts away from the real ETH/USD oracle price and the Liquidity
 * Guardian has liquidity changes to watch and something to rebalance against.
 *
 *   pnpm defi:market init                 create the bot's own key (market-bot.env, gitignored) and print its address
 *   pnpm defi:market fund [--qor 1]       YOU run this: send the bot test QOR for gas from the owner account
 *                                         (native transfer; --dry-run signs and simulates it without sending)
 *   pnpm defi:market [run] [--trades 20] [--interval 30] [--max-qeth 0.5] [--as-owner]
 *
 * `run` trades from the bot's own account once it holds test QOR (it registers its ML-DSA-87
 * key, takes test tokens from the faucet and approves the pool on first use). Until then, or
 * with --as-owner, it trades from the owner account, 3 trades by default.
 *
 * Each transaction takes the shared testnet lock (QORAX_CHAIN_LOCK, default /tmp/qorax-chain.lock)
 * for that transaction only, never for the whole run. The bot reuses its own EVM window while it
 * admits the pool and the tokens; on the shared owner account it checks before every trade.
 */
import { resolve } from "node:path";
import { EthNativeSigner, deriveUnifiedAccount, generateMnemonic, type UnifiedAccount } from "@qorechain/sdk";
import { maxUint256, parseEther, type Address } from "viem";
import {
  OWNER_ENV,
  accountFromEnv,
  accountSequence,
  assertTestnet,
  broadcastNative,
  canonicalMnemonic,
  defiClient,
  formatE8,
  loadEnv,
  pqcKeyState,
  qorToUqor,
  qoreNetwork,
  readEnvValue,
  registerPqcKey,
  setEnvValue,
  txUrl,
  waitForTx,
  type DefiAddresses,
} from "@qorax/core";
import { addEvidence, fmtQor, openScopedWindow, publicClient, readRecord, txCost, windowAdmits, withChainLock, writeRecord, type EvidenceRow } from "./lib/defi-ops.ts";

loadEnv(resolve(".env"));
const net = qoreNetwork();
const pub = publicClient(net);
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const E = (n: string | number) => parseEther(String(n));
const BOT_ENV = resolve(process.env.MARKET_BOT_ENV?.trim() || "market-bot.env");
const BOT_KEY = "MARKET_BOT_MNEMONIC";
const fmt = (v: bigint) => (Number(v / 10n ** 12n) / 1_000_000).toString();

function addresses(): DefiAddresses {
  const r = readRecord(net);
  if (!r.contracts) throw new Error("no deployment recorded: run pnpm defi deploy");
  return r.contracts;
}

async function bot(): Promise<UnifiedAccount | undefined> {
  const m = readEnvValue(BOT_ENV, BOT_KEY);
  return m ? deriveUnifiedAccount(canonicalMnemonic(m), 0) : undefined;
}

async function init(): Promise<void> {
  const created = !readEnvValue(BOT_ENV, BOT_KEY);
  if (created) setEnvValue(BOT_ENV, BOT_KEY, generateMnemonic(256));
  const b = (await bot())!;
  const r = readRecord(net);
  writeRecord(net, { ...r, marketBot: b.evm as Address });
  console.log(`market bot (simulated trader)  ${b.evm}  (${b.cosmos})${created ? "  [new]" : "  [kept]"}`);
  console.log(`key file ${BOT_ENV} (gitignored, permissions 600; only the address is printed)`);
  console.log(`\nFund it with a little test QOR for gas (about 1 QOR lasts ~30 trades), either:`);
  console.log(`  pnpm defi:market fund --qor 1          # from the owner account, run it yourself`);
  console.log(`  or the faucet: https://dashboard.qorechain.io/faucet  ->  ${b.cosmos}`);
}

/** The owner sends the bot test QOR for gas (a native bank transfer). Meant to be run by the user. */
async function fund(): Promise<void> {
  assertTestnet(net);
  const b = await bot();
  if (!b) throw new Error("no bot key yet: run pnpm defi:market init");
  const owner = await accountFromEnv(OWNER_ENV);
  const amount = qorToUqor(flag("--qor") ?? "1");
  const msg = { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: owner.cosmos, toAddress: b.cosmos, amount: [{ denom: "uqor", amount: amount.toString() }] } };
  if (args.includes("--dry-run")) {
    // Sign it and ask the node to simulate it: nothing is broadcast.
    const { accountNumber, sequence } = await accountSequence(net, owner.cosmos);
    const signer = new EthNativeSigner(owner, { signMode: "hybrid", rest: net.rest });
    const signed = signer.sign({ chainId: net.chainId, accountNumber, sequence, fee: { amount: [{ denom: "uqor", amount: "30000" }], gas: "200000" }, messages: [msg], signBytesVersion: await signer.resolveSignBytesVersion(net.chainId) });
    const res = await fetch(`${net.rest}/cosmos/tx/v1beta1/simulate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tx_bytes: Buffer.from(signed.txRawBytes).toString("base64") }) });
    console.log(`dry run: ${owner.cosmos} -> ${b.cosmos} ${amount} uqor: simulate HTTP ${res.status} ${res.ok ? "ok (not sent)" : (await res.text()).slice(0, 300)}`);
    return;
  }
  const res = await broadcastNative(net, owner, [msg], { memo: "qorax: gas for the simulated market bot", gas: 200_000 });
  if (res.code !== 0) throw new Error(`refused: ${res.rawLog}`);
  await waitForTx(net, res.transactionHash);
  console.log(`sent ${fmtQor(amount * 10n ** 12n)} to the market bot ${b.cosmos}  ${txUrl(net, res.transactionHash)}`);
}

const record = async (step: string, account: EvidenceRow["account"], tx: { txHash: `0x${string}`; url: string }, note: string) => {
  const c = await txCost(pub, tx.txHash);
  addEvidence(net, { step, account, tx: tx.txHash, url: tx.url, gasUsed: c.gasUsed.toString(), costWei: c.costWei.toString(), status: c.status, note });
  return c;
};

async function run(): Promise<void> {
  assertTestnet(net);
  const a = addresses();
  const dc = defiClient(net, a, pub);
  const b = await bot();
  const botBalance = b ? await pub.getBalance({ address: b.evm as Address }) : 0n;
  const asOwner = args.includes("--as-owner") || !b || botBalance < E("0.3");
  const acc = asOwner ? await accountFromEnv(OWNER_ENV) : b!;
  const who: EvidenceRow["account"] = asOwner ? "owner" : "market-bot";
  const addr = acc.evm as Address;
  const trades = Number(flag("--trades") ?? (asOwner ? 3 : 20));
  const interval = Number(flag("--interval") ?? 30);
  const maxQeth = Number(flag("--max-qeth") ?? 0.5);
  const targets = [a.amm, a.qeth, a.qusd];
  if (asOwner) {
    console.log(`SIMULATED trader on the owner account${b ? ` (the bot ${b.evm} holds ${fmtQor(botBalance)}: not funded yet)` : " (no bot key: pnpm defi:market init)"}; ${trades} trades`);
  } else {
    console.log(`SIMULATED trader: market bot ${b!.evm}, ${fmtQor(botBalance)} for gas; ${trades} trades every ~${interval}s`);
  }

  // First use of the bot: ML-DSA-87 key, test tokens from the faucet, approvals.
  if (!asOwner) {
    await withChainLock(async () => {
      if ((await pqcKeyState(net, acc)) === "unregistered") {
        const r = await registerPqcKey(net, acc);
        if (r && r.code !== 0) throw new Error(`key registration refused: ${r.rawLog}`);
        if (r) {
          await waitForTx(net, r.transactionHash);
          console.log(`registered the bot's ML-DSA-87 key  ${txUrl(net, r.transactionHash)}`);
        }
      }
      const needEth = (await dc.tokenBalance(a.qeth, addr)) < E(1);
      const needUsd = (await dc.tokenBalance(a.qusd, addr)) < E(1_000);
      const needApprove = (await dc.allowance(a.qeth, addr, a.amm)) < E(1_000) || (await dc.allowance(a.qusd, addr, a.amm)) < E(1_000_000);
      const txs = Number(needEth) * 5 + Number(needUsd) * 5 + Number(needApprove) * 2;
      if (txs === 0) return;
      if (!(await windowAdmits(net, acc.cosmos, targets, txs + 1))) {
        await openScopedWindow(net, acc, { targets, maxTxs: 60, maxQor: "0.8", blocks: 5_000, label: "market bot window", account: who });
      }
      // The faucet: 1 qETH and 1,000 qUSD per call, up to 5 qETH and 10,000 qUSD per day.
      for (let i = 0; needEth && i < 5; i++) await record("faucet qETH (test token)", who, await dc.faucet(acc, a.qeth), "simulated trader");
      for (let i = 0; needUsd && i < 5; i++) await record("faucet qUSD (test token)", who, await dc.faucet(acc, a.qusd), "simulated trader");
      if (needApprove) {
        await record("approve QoreAMM qETH", who, await dc.approve(acc, a.qeth, a.amm, maxUint256), "simulated trader");
        await record("approve QoreAMM qUSD", who, await dc.approve(acc, a.qusd, a.amm, maxUint256), "simulated trader");
      }
    });
  }

  let spent = 0n;
  for (let n = 1; n <= trades; n++) {
    const pool = await dc.readPool({ sizes: [] });
    const zeroForOne = Math.random() < 0.5;
    const qeth = E((0.05 + Math.random() * Math.max(maxQeth - 0.05, 0)).toFixed(4));
    const amountIn = zeroForOne ? qeth : (qeth * pool.spotPrice) / 100_000_000n;
    const have = await dc.tokenBalance(zeroForOne ? a.qeth : a.qusd, addr);
    if (have < amountIn) {
      console.log(`  trade ${n}: not enough ${zeroForOne ? "qETH" : "qUSD"} (${fmt(have)}), skipped`);
      continue;
    }
    const quoted = await dc.quoteSwap(zeroForOne, amountIn);
    const c = await withChainLock(async () => {
      if (!(await windowAdmits(net, acc.cosmos, targets, 1))) {
        await openScopedWindow(net, acc, { targets, maxTxs: asOwner ? Math.max(trades - n + 1, 1) : 60, maxQor: asOwner ? "1" : "0.8", blocks: asOwner ? 600 : 5_000, label: `${who} window (market trades)`, account: who });
      }
      const tx = await dc.swap(acc, { zeroForOne, amountIn, minOut: (quoted * 98n) / 100n, to: addr });
      return { tx, cost: await record("simulated market trade", who, tx, `${zeroForOne ? "sell qETH" : "buy qETH"} ${fmt(amountIn)}`) };
    });
    spent += c.cost.costWei;
    // Read at the trade's own block: the public node's replicas can lag a block behind.
    const after = await dc.readPool({ sizes: [], blockNumber: c.tx.blockNumber });
    console.log(
      `  trade ${n}/${trades} (simulated): ${zeroForOne ? `sell ${fmt(amountIn)} qETH` : `sell ${fmt(amountIn)} qUSD`} -> ${fmt(quoted)} ${zeroForOne ? "qUSD" : "qETH"}; pool ${formatE8(pool.spotPrice)} -> ${formatE8(after.spotPrice)}  ${c.tx.url}`,
    );
    if (n < trades) await new Promise((r) => setTimeout(r, interval * 1000 * (0.5 + Math.random())));
  }
  console.log(`done; gas ${fmtQor(spent)} (windows are recorded separately in contracts/deployments/${net.name}.defi.json)`);
}

const commands: Record<string, () => Promise<void>> = { init, fund, run };
const cmd = args[0] && !args[0].startsWith("--") ? args[0] : "run";
const fn = commands[cmd];
if (!fn) {
  console.error(`Use: ${Object.keys(commands).join(" | ")}`);
  process.exit(1);
}
fn().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});

