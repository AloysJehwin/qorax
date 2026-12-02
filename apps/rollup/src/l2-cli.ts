/**
 * pnpm rollup l2 <command>: the QoreAgent L2 (AgentRollup on QoreChain's EVM lane).
 *
 * Every command that signs a testnet transaction must run under the shared chain lock;
 * `serve` (long-running) takes the lock itself around each batch when QORAX_CHAIN_LOCK
 * names the lock directory.
 *
 *   deploy [--window 600] [--bond 1]      deploy AgentRollup from the owner (unscoped window, REAL)
 *   window [--txs 40] [--cap 25]          open the owner's scoped EVM window for the rollup (REAL)
 *   register [--key honest|test]          bond a sequencer key derived from the owner's phrase (REAL, 1 QOR)
 *   deposit <owner|agent|gateway|0x..> <qor>   deposit from the owner into an L2 account (REAL)
 *   serve [--port 8790] [--interval 60000] [--max-ops 64] [--max-pending 0]   run the sequencer API
 *   load <n> [--gateway url] [--sequencer url] [--cap demo.tick]   n paid x402 calls from the agent over L2
 *   flush [--sequencer url]               post a batch now
 *   withdraw <agent|gateway|owner> <qor|all> [--to owner|0x..]   L2-signed withdrawal (posted in a batch)
 *   claim <exitId> [--sequencer url]      pay a final withdrawal on L1, relayed by the owner (REAL)
 *   cheat [--kind forged-voucher|wrong-root] [--amount 0.5]   the TEST sequencer posts an invalid batch (REAL)
 *   watch [--challenge]                   the watchtower: re-execute every batch from L1 calldata; challenge fraud (REAL with --challenge)
 *   unbond [--key honest|test]            take a bond back after its window (REAL)
 *   status                                read-only summary
 *   bench                                 cost per charge, throughput, finality from this rollup's L1 data
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generatePqcKeypair, pqcSign, type PqcKeypair } from "@qorechain/sdk";
import { bytesToHex, createPublicClient, createWalletClient, formatEther, getAddress, hexToBytes, http, isAddress, keccak256, parseEther, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  AGENT_ENV,
  GATEWAY_ENV,
  L2_DEPLOYMENTS,
  OWNER_ENV,
  accountFromEnv,
  assertTestnet,
  canonicalMnemonic,
  evmChain,
  l2Client,
  loadEnv,
  openWindow,
  L2State,
  agentRollupAbi,
  decodeBatch,
  qoreSignBytes,
  replayBatch,
  stepOf,
  qorToUqor,
  qoreNetwork,
  readEnvValue,
  sequencerMessage,
  sequencerSeed,
  txUrl,
  windowStatus,
  x402Fetch,
  type L2Deposit,
  type UnifiedAccount,
  type X402Event,
} from "@qorax/core";
import { ContractL1, chainVerifier, shortError } from "./agent-l1.ts";
import { withChainLock } from "./chain-lock.ts";
import { l2Handler, serveL2 } from "./l2-api.ts";
import { postCheatBatch } from "./l2-cheat.ts";
import { L2Sequencer } from "./l2-sequencer.ts";
import { L2Watchtower } from "./l2-watchtower.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const dataDir = resolve(here, "../data");
const deploymentFile = resolve(root, "contracts/deployments/testnet.l2.json");
loadEnv(resolve(root, ".env"));
const net = qoreNetwork();

const big = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
function evidence(step: string, data: Record<string, unknown>): void {
  mkdirSync(dataDir, { recursive: true });
  appendFileSync(resolve(dataDir, "l2-evidence.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), step, ...data }, big)}\n`);
}
function save(name: string, data: unknown): string {
  mkdirSync(dataDir, { recursive: true });
  const p = resolve(dataDir, name);
  writeFileSync(p, JSON.stringify(data, big, 2));
  return p;
}

const flag = (args: string[], name: string, d?: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : d;
};

const owner = () => accountFromEnv(OWNER_ENV);
const agent = () => accountFromEnv(AGENT_ENV, { AGENT_MNEMONIC: process.env.AGENT_MNEMONIC ?? readEnvValue(resolve(root, "apps/agent/.env"), "AGENT_MNEMONIC") });
const gateway = () => accountFromEnv(GATEWAY_ENV, { GATEWAY_MNEMONIC: process.env.GATEWAY_MNEMONIC ?? readEnvValue(resolve(root, "apps/gateway/.env"), "GATEWAY_MNEMONIC") });
async function who(name: string): Promise<UnifiedAccount> {
  if (name === "owner") return owner();
  if (name === "agent") return agent();
  if (name === "gateway") return gateway();
  throw new Error(`unknown account "${name}" (owner, agent or gateway)`);
}
async function addressOf(name: string): Promise<Address> {
  if (isAddress(name, { strict: false })) return getAddress(name);
  return getAddress((await who(name)).evm);
}

/** Sequencer keys are derived from the owner's phrase and a label: no new env lines. */
function sequencerKey(label: string): PqcKeypair {
  const m = process.env.QORE_MNEMONIC?.trim();
  if (!m) throw new Error("QORE_MNEMONIC (the owner's phrase) is needed to derive the sequencer key");
  return generatePqcKeypair(sequencerSeed(canonicalMnemonic(m), label));
}

interface Deployment {
  rollup: Address;
  fromBlock: number;
  challengeWindow: number;
  minBond: string;
  deployTx: Hex;
  qoreSignChainId?: string;
  superseded?: unknown[];
}
function deployment(): Deployment {
  if (process.env.L2_ROLLUP_ADDRESS) return { rollup: getAddress(process.env.L2_ROLLUP_ADDRESS), fromBlock: 0, challengeWindow: 0, minBond: "0", deployTx: "0x", qoreSignChainId: process.env.L2_QORESIGN_CHAIN_ID?.trim() || undefined };
  if (existsSync(deploymentFile)) return JSON.parse(readFileSync(deploymentFile, "utf8")) as Deployment;
  const d = L2_DEPLOYMENTS[net.name];
  if (!d) throw new Error("AgentRollup is not deployed: run pnpm rollup l2 deploy");
  return d;
}
const l1 = () => {
  const d = deployment();
  return new ContractL1(net, d.rollup, { qoreSignChainId: d.qoreSignChainId });
};

async function waitForWindow(address: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if ((await windowStatus(net, address)).live) return;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("the window did not become live");
}

const sequencerUrl = (args: string[]) => flag(args, "--sequencer", process.env.L2_SEQUENCER_URL ?? "http://127.0.0.1:8790")!;
const fmt = (wei: bigint) => `${formatEther(wei)} QOR`;

/**
 * An L2 client for `acc`. With --qoresign it signs vouchers and withdrawals in the QoreSign
 * form ("qorechain-msg-v1|<chainId>|" + message), byte for byte what QoreX's signArbitrary
 * makes in a browser, using the account's own key here.
 */
function clientFor(args: string[], acc: UnifiedAccount) {
  const qoresign = args.includes("--qoresign");
  return l2Client(net, {
    sequencerUrl: sequencerUrl(args),
    ...(qoresign ? { sign: async (_a: unknown, message: Hex) => bytesToHex(pqcSign(acc.pqc.secretKey, hexToBytes(qoreSignBytes(net.chainId, message)))) } : {}),
  });
}

const cmds: Record<string, (args: string[]) => Promise<void>> = {
  async deploy(args) {
    assertTestnet(net);
    const window = Number(flag(args, "--window", "600"));
    const bond = parseEther(flag(args, "--bond", "1")!);
    const path = resolve(root, "contracts/artifacts/contracts/AgentRollup.sol/AgentRollup.json");
    if (!existsSync(path)) throw new Error("AgentRollup is not compiled: pnpm --filter @qorax/contracts exec hardhat build --build-profile production");
    const { abi, bytecode } = JSON.parse(readFileSync(path, "utf8")) as { abi: Abi; bytecode: Hex };
    const o = await owner();
    const chain = evmChain(net);
    const pub = createPublicClient({ chain, transport: http(net.evmRpc) });
    const wallet = createWalletClient({ account: privateKeyToAccount(o.privateKey as Hex), chain, transport: http(net.evmRpc) });
    // A scoped window refuses contract creation: open the owner's own unscoped window for this one deploy.
    const w = await openWindow(net, o, { blocks: 300, maxTxs: 1, maxValueUqor: qorToUqor("2") });
    if (w.code !== 0) throw new Error(`window refused: ${w.rawLog}`);
    console.log(`owner window (unscoped, 1 tx) ${txUrl(net, w.transactionHash)}`);
    evidence("window-deploy", { tx: w.transactionHash, url: txUrl(net, w.transactionHash) });
    await waitForWindow(o.cosmos);
    const { encodeDeployData } = await import("viem");
    // The Cosmos chain id makes QoreX (QoreSign) signatures valid for vouchers and withdrawals.
    const data = encodeDeployData({ abi, bytecode, args: [BigInt(window), bond, net.chainId] });
    const gas = ((await pub.estimateGas({ account: wallet.account, data })) * 13n) / 10n;
    const hash = await wallet.sendTransaction({ data, gas });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy reverted: ${txUrl(net, hash)}`);
    const previous = existsSync(deploymentFile) ? (JSON.parse(readFileSync(deploymentFile, "utf8")) as Deployment) : undefined;
    const d = {
      network: net.chainId,
      evmChainId: net.evmChainId,
      rollup: getAddress(r.contractAddress),
      deployTx: hash,
      fromBlock: Number(r.blockNumber),
      challengeWindow: window,
      minBond: bond.toString(),
      qoreSignChainId: net.chainId,
      deployer: o.evm,
      deployedAt: new Date().toISOString(),
      gasUsed: r.gasUsed.toString(),
      compiler: "solc 0.8.28, optimizer 200 runs (hardhat production profile)",
      superseded: [...(previous?.superseded ?? []), ...(previous ? [{ ...previous, superseded: undefined }] : [])],
    };
    writeFileSync(deploymentFile, `${JSON.stringify(d, null, 2)}\n`);
    evidence("deploy", { rollup: d.rollup, tx: hash, url: txUrl(net, hash), gasUsed: r.gasUsed, feeWei: r.gasUsed * r.effectiveGasPrice });
    console.log(`AgentRollup ${d.rollup}  window ${window} s, min bond ${fmt(bond)}, gas ${r.gasUsed}  ${txUrl(net, hash)}\nwrote ${deploymentFile}`);
  },

  async window(args) {
    const o = await owner();
    const rollup = deployment().rollup;
    const txs = BigInt(flag(args, "--txs", "40")!);
    const cap = qorToUqor(flag(args, "--cap", "25")!);
    const st = await windowStatus(net, o.cosmos);
    const keep = st.live && st.allowedTargets.length > 0;
    const targets = keep ? [...new Set([...st.allowedTargets.map((t) => t.toLowerCase()), rollup.toLowerCase()])].slice(-16) : [rollup.toLowerCase()];
    const res = await openWindow(net, o, {
      blocks: 17_000n,
      maxTxs: (keep ? st.remainingTxs : 0n) + txs,
      maxValueUqor: (keep ? st.remainingValue : 0n) + cap,
      allowedTargets: targets,
    });
    if (res.code !== 0) throw new Error(`window refused: ${res.rawLog}`);
    evidence("window", { tx: res.transactionHash, url: txUrl(net, res.transactionHash), txs: txs.toString(), targets });
    console.log(`owner window: ${targets.length} targets incl. the rollup, +${txs} txs  ${txUrl(net, res.transactionHash)}`);
    await waitForWindow(o.cosmos);
  },

  async register(args) {
    const label = flag(args, "--key", "honest")!;
    const bond = parseEther(flag(args, "--bond", "1")!);
    const o = await owner();
    const c = l1();
    const key = sequencerKey(label);
    const id = keccak256(key.publicKey);
    const pop = bytesToHex(pqcSign(key.secretKey, hexToBytes(sequencerMessage(c.domain, getAddress(o.evm), id))));
    const tx = await c.writer(o).registerSequencer(bytesToHex(key.publicKey), pop, bond);
    evidence(`register-${label}`, { sequencerId: id, tx: tx.hash, url: tx.url, gasUsed: tx.gasUsed, feeUqor: tx.feeUqor });
    console.log(`sequencer "${label}" ${id} bonded ${fmt(bond)} (ML-DSA-87 proof of possession checked by pqcVerify)  ${tx.url}`);
  },

  async deposit(args) {
    const [to, qor] = args;
    if (!to || !qor) throw new Error("deposit <owner|agent|gateway|0x..> <qor>");
    const account = await addressOf(to);
    const tx = await l1().writer(await owner()).deposit(account, parseEther(qor));
    evidence("deposit", { to: account, amountQor: qor, tx: tx.hash, url: tx.url, gasUsed: tx.gasUsed, feeUqor: tx.feeUqor });
    console.log(`deposited ${qor} QOR for L2 account ${account}  ${tx.url}`);
  },

  async serve(args) {
    const port = Number(flag(args, "--port", "8790"));
    const intervalMs = Number(flag(args, "--interval", "60000"));
    const maxOps = Number(flag(args, "--max-ops", "64"));
    const maxPending = Number(flag(args, "--max-pending", "0"));
    const label = flag(args, "--key", "honest")!;
    const c = l1();
    const o = await owner();
    const log = (s: string) => {
      console.log(`${new Date().toISOString()} ${s}`);
      const m = /^batch (\d+): (\d+) ops settle (\d+) payments, (\d+) bytes {2}(\S+)/.exec(s);
      if (m) evidence("batch", { index: Number(m[1]), ops: Number(m[2]), payments: Number(m[3]), dataBytes: Number(m[4]), url: m[5] });
    };
    if (!process.env.QORAX_CHAIN_LOCK) log("WARNING: QORAX_CHAIN_LOCK is not set: batches are posted without the shared chain lock");
    const seq = new L2Sequencer({ reader: c, writer: c.writer(o, log), key: sequencerKey(label), intervalMs, maxOps, maxPendingPayments: maxPending, log });
    const t0 = Date.now();
    await seq.rebuild();
    log(`rebuilt from L1 in ${Date.now() - t0} ms: ${JSON.stringify(seq.status(), big)}`);
    const handler = l2Handler(seq, { info: { intervalMs, maxOps }, adminToken: process.env.L2_ADMIN_TOKEN?.trim() || undefined });
    const srv = await serveL2(handler, port);
    seq.start();
    log(`QoreAgent L2 sequencer ${seq.id} on ${srv.url}/l2 (rollup ${c.domain.rollup}); posts every ${intervalMs} ms when payments are pending`);
    await new Promise(() => {});
  },

  async load(args) {
    const n = Number(args.find((a) => /^\d+$/.test(a)) ?? 200);
    const gw = flag(args, "--gateway", "http://127.0.0.1:8787")!;
    const cap = flag(args, "--cap", "demo.tick")!;
    const a = await agent();
    const client = clientFor(args, a);
    const before = await client.balance(getAddress(a.evm));
    console.log(`agent ${a.evm}: L2 balance ${fmt(before.pending)} (final ${fmt(before.finalized)}); ${n} paid calls to ${gw}/x402/${cap}`);
    const times: number[] = [];
    const receipts: { txId: string; cumulativeWei?: string; ms: number }[] = [];
    let l1Payments = 0;
    const t0 = Date.now();
    for (let i = 0; i < n; i++) {
      const s = Date.now();
      let last: X402Event | undefined;
      const res = await x402Fetch(`${gw}/x402/${cap}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ n: i }) }, {
        net,
        account: a,
        maxAmountWei: parseEther("0.01"),
        l2: { client, prefer: "always" },
        pay: async () => {
          l1Payments++;
          throw new Error("refusing to pay on L1 in the L2 load test");
        },
        onEvent: (e) => {
          if (e.type === "paid-l2") last = e;
        },
      });
      const ms = Date.now() - s;
      if (res.status !== 200) throw new Error(`call ${i}: ${res.status} ${(await res.text()).slice(0, 300)}`);
      times.push(ms);
      if (last?.type === "paid-l2") receipts.push({ txId: last.txId, cumulativeWei: last.cumulativeWei, ms });
      if ((i + 1) % 25 === 0) console.log(`  ${i + 1}/${n} paid over L2, last ${ms} ms, total ${last?.type === "paid-l2" ? fmt(BigInt(last.cumulativeWei)) : "?"}`);
    }
    const total = Date.now() - t0;
    times.sort((x, y) => x - y);
    const out = {
      calls: n,
      capability: cap,
      totalMs: total,
      callsPerSecond: Number(((n * 1000) / total).toFixed(2)),
      p50ms: times[Math.floor(n / 2)],
      p95ms: times[Math.floor(n * 0.95)],
      l1Payments,
      first: receipts[0],
      last: receipts.at(-1),
      after: await client.balance(getAddress(a.evm)),
    };
    evidence("load", out);
    console.log(`${n} x402 calls paid over L2 in ${total} ms (${out.callsPerSecond}/s end to end, p50 ${out.p50ms} ms, p95 ${out.p95ms} ms); L1 payments: ${l1Payments}`);
    console.log(`saved ${save(`l2-load-${Date.now()}.json`, { ...out, receipts })}`);
  },

  async flush(args) {
    const res = await fetch(`${sequencerUrl(args)}/l2/flush`, { method: "POST", headers: process.env.L2_ADMIN_TOKEN ? { "x-l2-admin": process.env.L2_ADMIN_TOKEN } : {} });
    console.log(JSON.stringify(await res.json(), null, 2));
  },

  async withdraw(args) {
    const [name, qor] = args;
    if (!name || !qor) throw new Error("withdraw <agent|gateway|owner> <qor|all> [--to owner|0x..]");
    const acc = await who(name);
    const client = clientFor(args, acc);
    const bal = await client.balance(getAddress(acc.evm));
    const amount = qor === "all" ? bal.pending : parseEther(qor);
    const to = flag(args, "--to");
    const recipient = to ? await addressOf(to) : getAddress(acc.evm);
    const e = await client.withdraw(acc, amount, { recipient });
    evidence("withdraw", { from: acc.evm, recipient, amountWei: amount, exitId: e.exitId, claimableAt: e.claimableAt });
    console.log(`L2 withdrawal of ${fmt(amount)} from ${name} to ${recipient}: exit ${e.exitId}, claimable at ${new Date(e.claimableAt * 1000).toISOString()}`);
  },

  async claim(args) {
    const [exitId] = args;
    if (!exitId) throw new Error("claim <exitId>");
    const e = (await (await fetch(`${sequencerUrl(args)}/l2/exit/${encodeURIComponent(exitId)}`)).json()) as { batchIndex: number; withdrawalIndex: number; account: Address; recipient: Address; amountWei: string; nonce: string; proof: Hex[]; claimableAt: number; claimed?: boolean; error?: string };
    if (e.error) throw new Error(e.error);
    if (e.claimed) throw new Error("already paid");
    const tx = await l1().writer(await owner()).claim({ batchIndex: e.batchIndex, withdrawalIndex: e.withdrawalIndex, account: e.account, recipient: e.recipient, amount: BigInt(e.amountWei), nonce: BigInt(e.nonce), proof: e.proof });
    evidence("claim", { exitId, recipient: e.recipient, amountWei: e.amountWei, tx: tx.hash, url: tx.url, gasUsed: tx.gasUsed, feeUqor: tx.feeUqor });
    console.log(`claimed exit ${exitId}: ${fmt(BigInt(e.amountWei))} paid to ${e.recipient} (Merkle proof against the final batch's withdrawals root)  ${tx.url}`);
  },

  async cheat(args) {
    const kind = (flag(args, "--kind", "forged-voucher") as "forged-voucher" | "wrong-root") ?? "forged-voucher";
    const amount = parseEther(flag(args, "--amount", "0.2")!);
    const o = await owner();
    const victim = await addressOf(flag(args, "--victim", "agent")!);
    // The thief is the test sequencer's own throwaway address: derived from its key, no funds.
    const key = sequencerKey("test");
    const thief = getAddress(`0x${keccak256(key.publicKey).slice(-40)}`);
    const c = l1();
    const r = await postCheatBatch(c, c.writer(o), key, { kind, victim, thief, amount });
    evidence("cheat", { kind, index: r.index, victim, thief, amountWei: amount, tx: r.tx.hash, url: r.tx.url, gasUsed: r.tx.gasUsed, feeUqor: r.tx.feeUqor });
    console.log(`TEST sequencer posted INVALID batch ${r.index} (${kind}: ${fmt(amount)} from ${victim} to ${thief}, not signed by the victim)  ${r.tx.url}`);
  },

  async watch(args) {
    const c = l1();
    const challenge = args.includes("--challenge");
    const watcherPhrase = process.env.ROLLUP_WATCHER_MNEMONIC?.trim();
    const challengerAcc = challenge ? (watcherPhrase ? await accountFromEnv({ mnemonic: "ROLLUP_WATCHER_MNEMONIC" }) : await owner()) : undefined;
    const tower = new L2Watchtower({ reader: c, challenger: challengerAcc ? c.writer(challengerAcc) : undefined, log: (s) => console.log(s) });
    const t0 = Date.now();
    const reports = await tower.scan();
    console.log(`watchtower: ${reports.length} batches checked from L1 calldata in ${Date.now() - t0} ms${challengerAcc ? ` (challenger ${challengerAcc.evm}${watcherPhrase ? "" : ", the owner account"})` : " (report only)"}`);
    for (const r of reports.filter((x) => x.verdict === "fraud")) {
      evidence("watch", { index: r.index, opIndex: r.opIndex, reason: r.reason, invalidOp: r.invalidOp, challenge: r.challenge?.tx ? { tx: r.challenge.tx.hash, url: r.challenge.tx.url, gasUsed: r.challenge.tx.gasUsed, feeUqor: r.challenge.tx.feeUqor } : r.challenge });
    }
    save(`l2-watch-${Date.now()}.json`, reports);
  },

  /**
   * Read-only: re-execute one step on chain by simulating `challenge` with honest witnesses
   * (eth_call, nothing is sent). NoFraud means the contract re-ran the step, pqcVerify of its
   * authorization included, and found it valid.
   */
  async probe(args) {
    const [bi, oi] = args.filter((a) => /^\d+$/.test(a)).map(Number);
    if (bi === undefined || oi === undefined) throw new Error("probe <batch> <op>");
    const c = l1();
    const o = await owner();
    const [count, depCount] = await Promise.all([c.batchCount(), c.depositCount()]);
    const deposits: L2Deposit[] = [];
    for (let i = 0; i < depCount; i++) deposits.push(await c.deposit(i));
    const ctx = { domain: c.domain, deposit: (i: bigint) => deposits[Number(i)], verify: chainVerifier(c) };
    let state = new L2State();
    for (let i = 0; i < count && i <= bi; i++) {
      const b = await c.batch(i);
      if (b.status === "rejected") continue;
      const ops = decodeBatch((await c.batchData(i)).data);
      if (i < bi) {
        const r = await replayBatch(state, ops, ctx);
        if (!r.ok) throw new Error(`batch ${i} does not replay`);
        state = r.state;
        continue;
      }
      for (const [k, op] of ops.entries()) {
        const r = await state.apply(stepOf(op), ctx);
        if (k < oi) continue;
        const { data } = await c.batchData(i);
        try {
          await c.pub.simulateContract({ address: c.rollup, abi: agentRollupAbi, functionName: "challenge", args: [BigInt(i), data, BigInt(k), r.witnesses], account: getAddress(o.evm) });
          console.log(`batch ${i} step ${k} (${op.kind}): the challenge WOULD be upheld (unexpected for an honest step)`);
        } catch (e) {
          const why = shortError(e);
          console.log(`batch ${i} step ${k} (${op.kind}, signature ${(op as { sig?: string }).sig ? `${((op as { sig: string }).sig.length - 2) / 2} B` : "-"}): ${why}`);
          evidence("probe", { batch: i, op: k, kind: op.kind, result: why });
        }
        return;
      }
    }
    throw new Error("no such step");
  },

  async unbond(args) {
    const label = flag(args, "--key", "honest")!;
    const id = keccak256(sequencerKey(label).publicKey);
    const tx = await l1().writer(await owner()).unbond(id);
    evidence(`unbond-${label}`, { sequencerId: id, tx: tx.hash, url: tx.url });
    console.log(`unbonded sequencer "${label}" ${id}  ${tx.url}`);
  },

  async status() {
    const c = l1();
    const [count, tip, deps, window, now] = await Promise.all([c.batchCount(), c.tip(), c.depositCount(), c.challengeWindow(), c.time()]);
    const batches = [];
    for (let i = 0; i < count; i++) {
      const b = await c.batch(i);
      batches.push({ index: i, status: b.status === "rejected" ? "rejected" : now >= b.finalAt ? "final" : `pending (${b.finalAt - now} s left)`, ops: b.opCount, withdrawals: b.withdrawalCount, sequencer: b.sequencer.slice(0, 10) });
    }
    const seqs = await Promise.all(["honest", "test"].map(async (l) => ({ label: l, id: keccak256(sequencerKey(l).publicKey), ...(await c.sequencer(keccak256(sequencerKey(l).publicKey))) })));
    console.log(JSON.stringify({ rollup: c.domain.rollup, challengeWindow: window, batches, tip, deposits: deps, sequencers: seqs }, big, 2));
  },

  async bench(args) {
    const { runL2Bench } = await import("./l2-bench.ts");
    const r = await runL2Bench({ net, rollup: flag(args, "--rollup") ? getAddress(flag(args, "--rollup")!) : deployment().rollup, dataDir, log: (s) => console.log(s) });
    console.log(`saved ${save(`l2-bench-${Date.now()}.json`, r)}`);
  },
};

export async function runL2(argv: string[]): Promise<void> {
  const [cmd, ...args] = argv;
  const run = cmd ? cmds[cmd] : undefined;
  if (!run) {
    console.log("pnpm rollup l2 deploy | window | register | deposit | serve | load | flush | withdraw | claim | cheat | watch | unbond | status | bench");
    process.exitCode = cmd ? 1 : 0;
    return;
  }
  // deploy, window, register, deposit, claim, cheat, unbond and watch --challenge sign here:
  // run them under the shared chain-lock script (or with QORAX_CHAIN_LOCK set). withdraw and
  // flush make the running sequencer post, which takes the lock itself: never wrap those.
  const signs = ["deploy", "window", "register", "deposit", "claim", "cheat", "unbond"].includes(cmd!) || (cmd === "watch" && args.includes("--challenge"));
  if (signs && process.env.QORAX_CHAIN_LOCK?.trim()) {
    await withChainLock(() => run(args));
    return;
  }
  await run(args);
}
