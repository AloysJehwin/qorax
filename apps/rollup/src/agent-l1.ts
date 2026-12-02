/**
 * The settlement layer of the QoreAgent L2, as the sequencer and the watchtower see it.
 *
 * Two implementations sit behind the same interface, like `RdkL1` and `SimulatedL1` for
 * the qledger-v1 path (l1.ts):
 * - `ContractL1`: the real AgentRollup contract on QoreChain's EVM lane, through viem.
 *   Writes take the shared chain lock (QORAX_CHAIN_LOCK) and the account's EVM window.
 * - `SimulatedAgentL1`: a LOCAL SIMULATION of the same contract for unit tests and the
 *   offline demo. It mirrors AgentRollup's checks (including the per-step re-execution on
 *   witnesses) and every hash it returns starts with "SIM-".
 */
import { createPublicClient, decodeFunctionData, getAddress, hexToBytes, http, keccak256, type Address, type Hex, type PublicClient } from "viem";
import {
  L2State,
  ZERO32,
  accountKey,
  agentRollupAbi,
  batchMessage,
  batchWithdrawals,
  channelKey,
  computeRoot,
  decodeBatch,
  evmChain,
  leafHash,
  PQC_KEYS_ADDRESS,
  stepOf,
  sendRollupTx,
  sequencerMessage,
  verifyAuthorization,
  verifyMlDsa,
  voucherMessage,
  withdrawMessage,
  withdrawalLeaf,
  withdrawalsRoot,
  type L2Deposit,
  type QoreNetwork,
  type RollupDomain,
  type UnifiedAccount,
  type Witness,
} from "@qorax/core";
import { withChainLock } from "./chain-lock.ts";
import { L1Refusal, type TxRef } from "./l1.ts";

export interface BatchRecord {
  index: number;
  prevStateRoot: Hex;
  stateRoot: Hex;
  dataHash: Hex;
  withdrawalsRoot: Hex;
  sequencer: Hex;
  postedAt: number;
  finalAt: number;
  postedBlock: number;
  depositsFrom: number;
  depositsTo: number;
  opCount: number;
  withdrawalCount: number;
  status: "pending" | "rejected";
}

export interface SequencerRecord {
  owner: Address;
  bond: bigint;
  lastFinalAt: number;
  slashed: boolean;
}

export interface PqcKey {
  registered: boolean;
  proven: boolean;
  pubkey: Hex;
}

/** Reads only: all a watchtower needs. */
export interface AgentRollupReader {
  readonly kind: "testnet" | "simulated";
  readonly domain: RollupDomain;
  challengeWindow(): Promise<number>;
  minBond(): Promise<bigint>;
  batchCount(): Promise<number>;
  batch(index: number): Promise<BatchRecord>;
  /** The batch data, read back from the calldata of the transaction that posted it. */
  batchData(index: number): Promise<{ data: Hex; txHash: Hex; gasUsed?: bigint; feeWei?: bigint }>;
  depositCount(): Promise<number>;
  deposit(index: number): Promise<L2Deposit & { at: number }>;
  tip(): Promise<number>;
  nextDeposit(): Promise<number>;
  sequencer(id: Hex): Promise<SequencerRecord>;
  claimed(batchIndex: number, withdrawalIndex: number): Promise<boolean>;
  /** Block time of the latest block, Unix seconds. */
  time(): Promise<number>;
  /** pqcKeyStatus: the ML-DSA-87 key the chain holds for an address. */
  pqcKey(account: Address): Promise<PqcKey>;
}

export interface ClaimInput {
  batchIndex: number;
  withdrawalIndex: number;
  account: Address;
  recipient: Address;
  amount: bigint;
  nonce: bigint;
  proof: Hex[];
}

/** Writes from one L1 account. Every call is one L1 transaction. */
export interface AgentRollupWriter {
  readonly address: Address;
  registerSequencer(pubkey: Hex, possession: Hex, bondWei: bigint): Promise<TxRef>;
  submitBatch(data: Hex, pubkey: Hex, signature: Hex): Promise<TxRef>;
  challenge(index: number, data: Hex, opIndex: number, witnesses: Witness[]): Promise<TxRef>;
  deposit(account: Address, amountWei: bigint): Promise<TxRef>;
  claim(input: ClaimInput): Promise<TxRef>;
  unbond(sequencerId: Hex): Promise<TxRef>;
}

const STATUS = ["?", "pending", "rejected"] as const;

/** `account` authorized `message`: registered + proven key, valid ML-DSA-87 signature (what `_signedBy` checks). */
export type Verifier = (account: Address, sig: Hex, message: Hex) => Promise<boolean>;

export function chainVerifier(reader: Pick<AgentRollupReader, "pqcKey" | "domain">, ttlMs = 60_000): Verifier {
  const cache = new Map<string, { at: number; key: PqcKey }>();
  return async (account, sig, message) => {
    const k = account.toLowerCase();
    let hit = cache.get(k);
    if (!hit || Date.now() - hit.at > ttlMs) {
      hit = { at: Date.now(), key: await reader.pqcKey(account) };
      cache.set(k, hit);
    }
    const key = hit.key;
    if (!key.registered || !key.proven || key.pubkey === "0x") return false;
    return verifyAuthorization(hexToBytes(key.pubkey), message, sig, reader.domain.cosmosChainId);
  };
}

// ------------------------------------------------------------------ the real contract

const toRef = (net: QoreNetwork, r: { txHash: Hex; url: string; gasUsed: bigint; feeWei: bigint; blockNumber: bigint }): TxRef => ({
  hash: r.txHash,
  height: Number(r.blockNumber),
  simulated: false,
  url: r.url,
  gasUsed: Number(r.gasUsed),
  feeUqor: r.feeWei / 1_000_000_000_000n,
});

export class ContractL1 implements AgentRollupReader {
  readonly kind = "testnet" as const;
  readonly domain: RollupDomain;
  readonly pub: PublicClient;
  private readonly dataCache = new Map<number, { data: Hex; txHash: Hex; gasUsed?: bigint; feeWei?: bigint }>();
  private readonly depositCache = new Map<number, L2Deposit & { at: number }>();

  constructor(
    readonly net: QoreNetwork,
    readonly rollup: Address,
    o: { pub?: PublicClient; qoreSignChainId?: string } = {},
  ) {
    this.domain = { chainId: net.evmChainId, rollup: getAddress(rollup), ...(o.qoreSignChainId ? { cosmosChainId: o.qoreSignChainId } : {}) };
    this.pub = o.pub ?? (createPublicClient({ chain: evmChain(net), transport: http(net.evmRpc, { retryCount: 4, retryDelay: 1500 }) }) as PublicClient);
  }

  private read<T>(functionName: string, args: readonly unknown[] = []): Promise<T> {
    return this.pub.readContract({ address: this.rollup, abi: agentRollupAbi, functionName, args } as Parameters<PublicClient["readContract"]>[0]) as Promise<T>;
  }

  async challengeWindow() {
    return Number(await this.read<bigint>("challengeWindow"));
  }
  minBond() {
    return this.read<bigint>("minBond");
  }
  async batchCount() {
    return Number(await this.read<bigint>("batchCount"));
  }
  async tip() {
    return Number(await this.read<bigint>("tip"));
  }
  async nextDeposit() {
    return Number(await this.read<bigint>("nextDeposit"));
  }
  async depositCount() {
    return Number(await this.read<bigint>("depositCount"));
  }

  async batch(index: number): Promise<BatchRecord> {
    const b = await this.read<{
      prevStateRoot: Hex;
      stateRoot: Hex;
      dataHash: Hex;
      withdrawalsRoot: Hex;
      sequencer: Hex;
      postedAt: bigint;
      finalAt: bigint;
      postedBlock: bigint;
      depositsFrom: bigint;
      depositsTo: bigint;
      opCount: number;
      withdrawalCount: number;
      status: number;
    }>("getBatch", [BigInt(index)]);
    return {
      index,
      prevStateRoot: b.prevStateRoot,
      stateRoot: b.stateRoot,
      dataHash: b.dataHash,
      withdrawalsRoot: b.withdrawalsRoot,
      sequencer: b.sequencer,
      postedAt: Number(b.postedAt),
      finalAt: Number(b.finalAt),
      postedBlock: Number(b.postedBlock),
      depositsFrom: Number(b.depositsFrom),
      depositsTo: Number(b.depositsTo),
      opCount: Number(b.opCount),
      withdrawalCount: Number(b.withdrawalCount),
      status: STATUS[b.status] === "rejected" ? "rejected" : "pending",
    };
  }

  /** Data availability: the batch data is the `data` argument of the submitBatch call that posted it. */
  async batchData(index: number) {
    const hit = this.dataCache.get(index);
    if (hit) return hit;
    const b = await this.batch(index);
    const logs = await this.pub.getContractEvents({
      address: this.rollup,
      abi: agentRollupAbi,
      eventName: "BatchSubmitted",
      args: { index: BigInt(index) },
      fromBlock: BigInt(b.postedBlock),
      toBlock: BigInt(b.postedBlock),
    });
    const log = logs[0];
    if (!log?.transactionHash) throw new Error(`no BatchSubmitted event for batch ${index} at block ${b.postedBlock}`);
    const [tx, receipt] = await Promise.all([this.pub.getTransaction({ hash: log.transactionHash }), this.pub.getTransactionReceipt({ hash: log.transactionHash })]);
    const decoded = decodeFunctionData({ abi: agentRollupAbi, data: tx.input });
    if (decoded.functionName !== "submitBatch") throw new Error(`batch ${index} was not posted by a direct submitBatch call`);
    const data = (decoded.args as readonly [Hex, Hex, Hex])[0];
    if (keccak256(data) !== b.dataHash) throw new Error(`batch ${index}: calldata does not hash to the stored dataHash`);
    const out = { data, txHash: log.transactionHash, gasUsed: receipt.gasUsed, feeWei: receipt.gasUsed * receipt.effectiveGasPrice };
    this.dataCache.set(index, out);
    return out;
  }

  async deposit(index: number) {
    const hit = this.depositCache.get(index);
    if (hit) return hit;
    const [account, amount, at] = await this.read<readonly [Address, bigint, bigint]>("deposits", [BigInt(index)]);
    const d = { account: getAddress(account), amount, at: Number(at) };
    this.depositCache.set(index, d);
    return d;
  }

  async sequencer(id: Hex): Promise<SequencerRecord> {
    const [owner, bond, lastFinalAt, slashed] = await this.read<readonly [Address, bigint, bigint, boolean]>("sequencers", [id]);
    return { owner, bond, lastFinalAt: Number(lastFinalAt), slashed };
  }

  claimed(batchIndex: number, withdrawalIndex: number) {
    return this.read<boolean>("claimed", [BigInt(batchIndex), BigInt(withdrawalIndex)]);
  }

  async time() {
    return Number((await this.pub.getBlock({ blockTag: "latest" })).timestamp);
  }

  async pqcKey(account: Address): Promise<PqcKey> {
    const [registered, , pubkey, proven] = await this.pub.readContract({ address: PQC_KEYS_ADDRESS, abi: PQC_KEYS_ABI, functionName: "pqcKeyStatus", args: [account] });
    return { registered, proven, pubkey };
  }

  /** A writer that signs as `account`. */
  writer(account: UnifiedAccount, log?: (s: string) => void): AgentRollupWriter {
    const send = (fn: string, args: readonly unknown[], value?: bigint) =>
      withChainLock(async () => {
        try {
          return toRef(this.net, await sendRollupTx(this.net, account, this.rollup, fn, args, { value, pub: this.pub }));
        } catch (e) {
          throw new L1Refusal(fn, shortError(e));
        }
      }, undefined, log);
    return {
      address: getAddress(account.evm),
      registerSequencer: (pubkey, pop, bond) => send("registerSequencer", [pubkey, pop], bond),
      submitBatch: (data, pubkey, sig) => send("submitBatch", [data, pubkey, sig]),
      challenge: (index, data, opIndex, ws) => send("challenge", [BigInt(index), data, BigInt(opIndex), ws]),
      deposit: (acc, amount) => send("deposit", [acc], amount),
      claim: (c) => send("claim", [BigInt(c.batchIndex), BigInt(c.withdrawalIndex), c.account, c.recipient, c.amount, c.nonce, c.proof]),
      unbond: (id) => send("unbond", [id]),
    };
  }
}

const PQC_KEYS_ABI = [
  {
    type: "function",
    name: "pqcKeyStatus",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [
      { name: "registered", type: "bool" },
      { name: "algorithmId", type: "uint8" },
      { name: "pubkey", type: "bytes" },
      { name: "possessionProven", type: "bool" },
    ],
  },
] as const;

export function shortError(e: unknown): string {
  const full = e instanceof Error ? e.message : String(e);
  const short = e instanceof Error ? ((e as { shortMessage?: string }).shortMessage ?? e.message) : String(e);
  const custom = /Error: ([A-Za-z]+\([^)]*\))/.exec(full) ?? /reverted with (?:the following reason|custom error)[^\n]*\n?\s*([^\n]+)/.exec(full);
  return (custom ? `${custom[1]} (${short.split("\n")[0]})` : short).split("\n")[0]!.slice(0, 300);
}

// ------------------------------------------------------------------ the local simulation

interface SimBatch extends BatchRecord {
  data: Hex;
  txHash: Hex;
}

/**
 * A LOCAL SIMULATION of AgentRollup: same rules, no chain. For tests and the offline demo
 * only; every transaction hash starts with "SIM-" and no funds move anywhere.
 */
export class SimulatedAgentL1 implements AgentRollupReader {
  readonly kind = "simulated" as const;
  readonly domain: RollupDomain;
  now: number;
  private height = 1;
  private readonly batches: SimBatch[] = [];
  private readonly deposits: (L2Deposit & { at: number })[] = [];
  private readonly sequencers = new Map<string, SequencerRecord>();
  private readonly keys = new Map<string, Hex>();
  private readonly claims = new Set<string>();
  private tipN = 0;
  private nextDep = 0;
  slashedKept = 0n;
  readonly balances = new Map<string, bigint>();

  constructor(o: { chainId?: number; rollup?: Address; challengeWindow?: number; minBond?: bigint; now?: number; qoreSignChainId?: string } = {}) {
    this.domain = { chainId: o.chainId ?? 9800, rollup: o.rollup ?? "0x000000000000000000000000000000000000a9e7", cosmosChainId: o.qoreSignChainId ?? "qorechain-diana" };
    this.window = o.challengeWindow ?? 600;
    this.bondMin = o.minBond ?? 10n ** 18n;
    this.now = o.now ?? 1_800_000_000;
  }
  private readonly window: number;
  private readonly bondMin: bigint;

  /** Register an ML-DSA-87 key in the simulated pqcKeyStatus registry. */
  setKey(account: Address, pubkey: Hex): void {
    this.keys.set(account.toLowerCase(), pubkey);
  }
  advance(seconds: number): void {
    this.now += seconds;
    this.height += Math.ceil(seconds / 1.43);
  }

  private ref(op: string): TxRef {
    this.height++;
    return { hash: `SIM-${op}-${this.height}-${Math.random().toString(16).slice(2, 10)}`, height: this.height, simulated: true };
  }
  private credit(a: Address, v: bigint): void {
    this.balances.set(a.toLowerCase(), (this.balances.get(a.toLowerCase()) ?? 0n) + v);
  }

  async challengeWindow() {
    return this.window;
  }
  async minBond() {
    return this.bondMin;
  }
  async batchCount() {
    return this.batches.length;
  }
  async batch(i: number): Promise<BatchRecord> {
    const b = this.batches[i];
    if (!b) throw new Error("UnknownBatch()");
    const { data: _d, txHash: _t, ...rec } = b;
    return { ...rec };
  }
  async batchData(i: number) {
    const b = this.batches[i];
    if (!b) throw new Error("UnknownBatch()");
    return { data: b.data, txHash: b.txHash as Hex };
  }
  async depositCount() {
    return this.deposits.length;
  }
  async deposit(i: number) {
    const d = this.deposits[i];
    if (!d) throw new Error("no deposit");
    return d;
  }
  async tip() {
    return this.tipN;
  }
  async nextDeposit() {
    return this.nextDep;
  }
  async sequencer(id: Hex) {
    return this.sequencers.get(id.toLowerCase()) ?? { owner: ZERO_ADDR, bond: 0n, lastFinalAt: 0, slashed: false };
  }
  async claimed(b: number, w: number) {
    return this.claims.has(`${b}:${w}`);
  }
  async time() {
    return this.now;
  }
  async pqcKey(account: Address): Promise<PqcKey> {
    const k = this.keys.get(account.toLowerCase());
    return { registered: Boolean(k), proven: Boolean(k), pubkey: k ?? "0x" };
  }

  private async signedBy(account: Address, sig: Hex, message: Hex): Promise<boolean> {
    const k = this.keys.get(account.toLowerCase());
    return Boolean(k) && verifyAuthorization(hexToBytes(k!), message, sig, this.domain.cosmosChainId);
  }

  writer(address: Address): AgentRollupWriter {
    const fail = (op: string, reason: string): never => {
      throw new L1Refusal(op, reason);
    };
    return {
      address,
      registerSequencer: async (pubkey, pop, bond) => {
        const id = keccak256(pubkey).toLowerCase();
        const s = this.sequencers.get(id);
        if (s?.slashed) fail("registerSequencer", "SequencerSlashed()");
        if (s && s.owner.toLowerCase() !== address.toLowerCase()) fail("registerSequencer", "NotSequencerOwner()");
        if (!verifyMlDsa(hexToBytes(pubkey), sequencerMessage(this.domain, address, id as Hex), pop)) fail("registerSequencer", "BadProofOfPossession()");
        const total = (s?.bond ?? 0n) + bond;
        if (total < this.bondMin) fail("registerSequencer", "BondTooSmall()");
        this.sequencers.set(id, { owner: address, bond: total, lastFinalAt: s?.lastFinalAt ?? 0, slashed: false });
        return this.ref("register");
      },
      submitBatch: async (data, pubkey, sig) => {
        const id = keccak256(pubkey).toLowerCase();
        const s = this.sequencers.get(id);
        if (s?.slashed) fail("submitBatch", "SequencerSlashed()");
        if (!s || s.bond < this.bondMin) fail("submitBatch", "NotBonded()");
        const index = this.batches.length;
        const prev = this.tipN === 0 ? ZERO32 : this.batches[this.tipN - 1]!.stateRoot;
        const dataHash = keccak256(data);
        if (!verifyMlDsa(hexToBytes(pubkey), batchMessage(this.domain, BigInt(index), prev, dataHash), sig)) fail("submitBatch", "BadSequencerSignature()");
        let ops;
        try {
          ops = decodeBatch(data);
        } catch (e) {
          return fail("submitBatch", `MalformedBatch: ${(e as Error).message}`);
        }
        if (ops.length === 0) fail("submitBatch", "EmptyBatch()");
        let dep = this.nextDep;
        for (const op of ops) {
          if (op.kind === "deposit") {
            if (Number(op.index) !== dep || dep >= this.deposits.length) fail("submitBatch", `DepositOutOfOrder(${dep}, ${op.index})`);
            dep++;
          }
        }
        if (dep < this.deposits.length && this.deposits[dep]!.at + this.window < this.now) fail("submitBatch", `DepositOutOfOrder(${dep}, ${this.deposits.length})`);
        let finalAt = this.now + this.window;
        if (this.tipN > 0) finalAt = Math.max(finalAt, this.batches[this.tipN - 1]!.finalAt);
        const ref = this.ref("submitBatch");
        this.batches.push({
          index,
          prevStateRoot: prev,
          stateRoot: ops[ops.length - 1]!.postRoot,
          dataHash,
          withdrawalsRoot: withdrawalsRoot(batchWithdrawals(ops)),
          sequencer: id as Hex,
          postedAt: this.now,
          finalAt,
          postedBlock: ref.height,
          depositsFrom: this.nextDep,
          depositsTo: dep,
          opCount: ops.length,
          withdrawalCount: batchWithdrawals(ops).length,
          status: "pending",
          data,
          txHash: ref.hash as Hex,
        });
        this.tipN = index + 1;
        this.nextDep = dep;
        s!.lastFinalAt = finalAt;
        return ref;
      },
      challenge: async (index, data, opIndex, ws) => {
        const b = this.batches[index];
        if (!b) return fail("challenge", "UnknownBatch()");
        if (b.status !== "pending") fail("challenge", "NotChallengeable()");
        if (this.now >= b.finalAt) fail("challenge", "WindowClosed()");
        if (keccak256(data) !== b.dataHash) fail("challenge", "WrongData()");
        const ops = decodeBatch(data);
        const op = ops[opIndex];
        if (!op) return fail("challenge", "BadOpIndex()");
        const pre = opIndex === 0 ? b.prevStateRoot : ops[opIndex - 1]!.postRoot;
        const r = await this.execute(op, pre, ws);
        if ("revert" in r) return fail("challenge", r.revert);
        if (r.valid && r.post === op.postRoot) fail("challenge", "NoFraud()");
        for (const later of this.batches.slice(index)) if (later.status === "pending") later.status = "rejected";
        let t = index;
        while (t > 0 && this.batches[t - 1]!.status === "rejected") t--;
        this.tipN = t;
        this.nextDep = b.depositsFrom;
        const s = this.sequencers.get(b.sequencer.toLowerCase())!;
        const reward = s.bond / 2n;
        this.slashedKept += s.bond - reward;
        s.bond = 0n;
        s.slashed = true;
        this.credit(address, reward);
        return this.ref("challenge");
      },
      deposit: async (account, amount) => {
        if (amount <= 0n) fail("deposit", "ZeroAmount()");
        this.deposits.push({ account: getAddress(account), amount, at: this.now });
        return this.ref("deposit");
      },
      claim: async (c) => {
        const b = this.batches[c.batchIndex];
        if (!b || b.status !== "pending" || this.now < b.finalAt) fail("claim", "NotFinal()");
        if (c.withdrawalIndex >= b!.withdrawalCount) fail("claim", "BadWithdrawalProof()");
        if (this.claims.has(`${c.batchIndex}:${c.withdrawalIndex}`)) fail("claim", "AlreadyClaimed()");
        let node = withdrawalLeaf({ index: c.withdrawalIndex, account: c.account, recipient: c.recipient, amount: c.amount, nonce: c.nonce });
        let pos = c.withdrawalIndex;
        for (const p of c.proof) {
          node = pos & 1 ? keccak256(`0x${p.slice(2)}${node.slice(2)}`) : keccak256(`0x${node.slice(2)}${p.slice(2)}`);
          pos >>= 1;
        }
        if (node !== b!.withdrawalsRoot) fail("claim", "BadWithdrawalProof()");
        this.claims.add(`${c.batchIndex}:${c.withdrawalIndex}`);
        this.credit(c.recipient, c.amount);
        return this.ref("claim");
      },
      unbond: async (id) => {
        const s = this.sequencers.get(id.toLowerCase());
        if (!s || s.owner.toLowerCase() !== address.toLowerCase()) fail("unbond", "NotSequencerOwner()");
        if (s!.slashed) fail("unbond", "SequencerSlashed()");
        if (this.now < s!.lastFinalAt) fail("unbond", "StillChallengeable()");
        this.credit(address, s!.bond);
        s!.bond = 0n;
        return this.ref("unbond");
      },
    };
  }

  /** AgentRollup._execute, in TypeScript: re-run one step on witnesses. */
  private async execute(op: ReturnType<typeof decodeBatch>[number], pre: Hex, ws: Witness[]): Promise<{ valid: boolean; post: Hex } | { revert: string }> {
    let root = pre;
    const check = (key: Hex, i: number): Witness | { revert: string } => {
      const w = ws[i];
      if (!w) return { revert: "MissingWitness()" };
      if (computeRoot(key, leafHash(key, w.a, w.b), w.bitmap, w.siblings) !== root) return { revert: `BadWitness(${i})` };
      return w;
    };
    const set = (key: Hex, w: Witness, a: bigint, b: bigint) => computeRoot(key, leafHash(key, a, b), w.bitmap, w.siblings);
    const invalid = { valid: false, post: ZERO32 };
    if (op.kind === "deposit") {
      const d = this.deposits[Number(op.index)]!;
      const w = check(accountKey(d.account), 0);
      if ("revert" in w) return w;
      return { valid: true, post: set(accountKey(d.account), w, w.a + d.amount, w.b) };
    }
    if (op.kind === "voucher") {
      if (op.payer.toLowerCase() === op.payee.toLowerCase()) return invalid;
      if (!(await this.signedBy(op.payer, op.sig, voucherMessage(this.domain, op.payer, op.payee, op.cumulative)))) return invalid;
      const ck = channelKey(op.payer, op.payee);
      const w0 = check(ck, 0);
      if ("revert" in w0) return w0;
      if (op.cumulative <= w0.a) return invalid;
      const delta = op.cumulative - w0.a;
      root = set(ck, w0, op.cumulative, 0n);
      const w1 = check(accountKey(op.payer), 1);
      if ("revert" in w1) return w1;
      if (w1.a < delta) return invalid;
      root = set(accountKey(op.payer), w1, w1.a - delta, w1.b);
      const w2 = check(accountKey(op.payee), 2);
      if ("revert" in w2) return w2;
      return { valid: true, post: set(accountKey(op.payee), w2, w2.a + delta, w2.b) };
    }
    if (op.amount === 0n) return invalid;
    if (!(await this.signedBy(op.account, op.sig, withdrawMessage(this.domain, op.account, op.recipient, op.amount, op.nonce)))) return invalid;
    const w = check(accountKey(op.account), 0);
    if ("revert" in w) return w;
    if (op.nonce !== w.b || op.amount > w.a) return invalid;
    return { valid: true, post: set(accountKey(op.account), w, w.a - op.amount, w.b + 1n) };
  }

  /** The honest state after the live batches (for tests). */
  async liveState(): Promise<L2State> {
    const s = new L2State();
    for (const b of this.batches.slice(0, this.tipN)) {
      if (b.status !== "pending") continue;
      for (const op of decodeBatch(b.data)) {
        await s.apply(stepOf(op), {
          domain: this.domain,
          deposit: (i) => this.deposits[Number(i)],
          verify: async () => true,
        });
      }
    }
    return s;
  }
}

const ZERO_ADDR: Address = "0x0000000000000000000000000000000000000000";
