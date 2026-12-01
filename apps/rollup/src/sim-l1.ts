/**
 * LOCAL SIMULATION of QoreChain's `x/rdk` module for one qledger-v1, based rollup.
 *
 * Why it exists: registering a rollup on the testnet needs a 10,000 QOR stake and each
 * batch submitter a 1,000 QOR bond (live params, 2026-12-01); the Qorax demo wallet has
 * ~51 QOR. Everything that needs a registered rollup (deposit, post, submitBatch,
 * challengeBatch, executeWithdrawal) therefore runs here instead, behind the same
 * `RollupReader` / `RollupWriter` interface as the real `RdkL1`.
 *
 * What is real inside it: the RDK's own code for every rule the chain applies to
 * qledger-v1 (the executor, the SMT state root, the inbox accumulator and range hash,
 * the batch admission rules, `checkQledgerFraud`, the withdrawal leaves), ML-DSA-44
 * signatures on L2 transactions and ML-DSA-87 anchor signatures. What is simulated:
 * blocks, time, balances, fees and the module's bookkeeping. Nothing here touches a
 * network, and every TxRef it returns says `simulated: true`.
 */
import { createHash } from "node:crypto";
import {
  EMPTY_INBOX_ACC,
  QLEDGER_DEPOSIT_POSTER_PREFIX,
  QLEDGER_MAX_POST_BYTES,
  QLEDGER_SLASH_BURN_PERCENT,
  anchorSignBytesForBatch,
  bytesToHex,
  checkQledgerFraud,
  encodeQledgerDeposit,
  inboxAccumulate,
  inboxRangeHash,
  qledgerBatchErrors,
  qledgerEmptyRoot,
  qledgerWithdrawalLeaf,
  qorehash,
  type BatchView,
  type InboxView,
  type ParamsView,
  type QledgerEntry,
  type RollupView,
} from "@qorechain/rdk";
import { pqcVerify } from "@qorechain/sdk";
import {
  L1Refusal,
  type CreateRollupInput,
  type ExecuteWithdrawalInput,
  type RollupReader,
  type RollupWriter,
  type SubmitBatchInput,
  type SubmitterBond,
  type TxRef,
} from "./l1.ts";

/** The testnet's live `x/rdk` params on 2026-12-01 (GET /qorechain/rdk/v1/params). */
export const TESTNET_PARAMS_2026_12_01: ParamsView = {
  maxRollups: 200,
  minStakeForRollup: "10000000000",
  rollupCreationBurnRate: "0.01",
  defaultChallengeWindow: 3600,
  maxDaBlobSize: 2097152,
  blobRetentionBlocks: 432000,
  maxBatchesPerBlock: 10,
  finalizedBatchRetentionBlocks: 432000,
  maxPostedDataBytes: 131072,
  maxPostedDataBytesPerBlock: 524288,
  postedDataFeePerByte: 10,
  postedDataRetentionBlocks: 648000,
  minSubmitterBond: "1000000000",
};

/**
 * Gas the testnet actually used per message (median of the latest successful txs,
 * queried 2026-12-01 with `message.action=...`), and the uqor per gas the RDK's
 * "auto" fee ends up paying (gas price 0.15 uqor x the ~1.44 simulate multiplier).
 * Used only to charge plausible fees inside the simulation.
 */
export const OBSERVED_GAS = {
  createRollup: 464_480,
  bondSubmitter: 178_566,
  deposit: 240_451,
  post: 329_889,
  submitBatch: 737_091,
  challengeBatch: 453_577,
  executeWithdrawal: 231_712,
} as const;
export const UQOR_PER_GAS_AUTO = 0.2164;

const MIN_DEPOSIT = 1_000_000n;
const MIN_BILLED_POST_BYTES = 1024;

interface Post {
  sequence: number;
  height: number;
  poster: string;
  payload: Uint8Array;
  acc: Uint8Array;
}

interface SimBatch extends BatchView {
  submitter: string;
  /** The inbox accumulator at `inboxStart`, kept to roll the inbox back on rejection. */
  accStart: Uint8Array;
  anchored: boolean;
}

interface SimRollup {
  view: RollupView;
  depositPool: bigint;
  posts: Post[];
  consumed: number;
  consumedAcc: Uint8Array;
  batches: SimBatch[];
  bonds: Map<string, { amount: bigint; lastBatchTime: number }>;
  paidWithdrawals: Set<string>;
}

export interface SimTx {
  hash: string;
  height: number;
  time: number;
  op: string;
  signer: string;
  ok: boolean;
  feeUqor: bigint;
  detail?: string;
}

export interface SimulatedL1Options {
  chainId?: string;
  params?: ParamsView;
  /** Seconds per simulated block. Testnet: ~1.43 s (2,520 blocks per 3,600 s window). */
  blockTimeSec?: number;
  startHeight?: number;
  startTime?: number;
}

const hex = (b: Uint8Array) => bytesToHex(b);
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const unhex = (s: string) => Uint8Array.from(Buffer.from(s.replace(/^0x/, ""), "hex"));

export class SimulatedL1 implements RollupReader {
  readonly kind = "simulated" as const;
  readonly chainId: string;
  readonly paramsView: ParamsView;
  private heightNow: number;
  private timeNow: number;
  private readonly blockTimeSec: number;
  private readonly balances = new Map<string, bigint>();
  private readonly pqcKeys = new Map<string, Uint8Array>();
  private readonly rollups = new Map<string, SimRollup>();
  /** Uqor destroyed (creation burn, slashing burn). */
  burnedUqor = 0n;
  /** Uqor paid as fees (simulated). */
  feesUqor = 0n;
  readonly log: SimTx[] = [];

  constructor(o: SimulatedL1Options = {}) {
    this.chainId = o.chainId ?? "qorechain-diana";
    this.paramsView = o.params ?? TESTNET_PARAMS_2026_12_01;
    this.blockTimeSec = o.blockTimeSec ?? 1.43;
    this.heightNow = o.startHeight ?? 11_100_000;
    this.timeNow = o.startTime ?? Math.floor(Date.now() / 1000);
  }

  // ---- test controls (no chain equivalent) ----

  /** Give an address simulated uqor (stands in for the faucet / a funded account). */
  fund(address: string, uqor: bigint): void {
    this.balances.set(address, (this.balances.get(address) ?? 0n) + uqor);
  }

  /** Register an address's ML-DSA-87 public key (stands in for x/pqc registration). */
  registerPqcKey(address: string, publicKey: Uint8Array): void {
    this.pqcKeys.set(address, publicKey);
  }

  /** Let simulated time pass (e.g. the one hour challenge window). */
  advance(seconds: number): void {
    const blocks = Math.max(1, Math.ceil(seconds / this.blockTimeSec));
    this.heightNow += blocks;
    this.timeNow += seconds;
    for (const r of this.rollups.values()) this.finalize(r);
  }

  /** A writer bound to one signer. */
  as(address: string): RollupWriter {
    return new SimWriter(this, address);
  }

  // ---- RollupReader ----

  async params(): Promise<ParamsView> {
    return this.paramsView;
  }

  async getRollup(rollupId: string): Promise<RollupView> {
    const r = this.rollup(rollupId);
    return { ...r.view, escrowBalance: String(BigInt(r.view.stakeAmount) - this.burnOf(r) + r.depositPool) };
  }

  async listBatches(rollupId: string): Promise<BatchView[]> {
    const r = this.rollup(rollupId);
    this.finalize(r);
    // Like the chain: a rejected batch is no longer listed.
    return r.batches.filter((b) => !b.status.includes("reject")).map((b) => this.batchView(b));
  }

  async getInbox(rollupId: string): Promise<InboxView> {
    const r = this.rollup(rollupId);
    const head = r.posts.length;
    const headAcc = head === 0 ? EMPTY_INBOX_ACC : r.posts[head - 1]!.acc;
    return {
      rollupId,
      sequencing: "based",
      headSequence: head,
      headAcc: hex(headAcc),
      consumedSequence: r.consumed,
      consumedAcc: hex(r.consumedAcc),
      rangeEnd: head,
      rangeDataHash:
        head > r.consumed
          ? hex(inboxRangeHash({ chainId: this.chainId, rollupId, from: r.consumed, to: head, accFrom: r.consumedAcc, accTo: headAcc }))
          : "",
    };
  }

  async readEntries(rollupId: string, from: number, to: number): Promise<QledgerEntry[]> {
    const r = this.rollup(rollupId);
    if (to > r.posts.length) throw new Error(`entry ${to} not posted yet`);
    return r.posts.slice(from, to).map((p) => ({ height: BigInt(p.height), poster: p.poster, payload: p.payload.slice() }));
  }

  async submitterBond(rollupId: string, submitter: string): Promise<SubmitterBond> {
    const r = this.rollup(rollupId);
    this.finalize(r);
    const pending = r.batches.filter((b) => b.submitter === submitter && b.status === "submitted").length;
    return { amount: r.bonds.get(submitter)?.amount ?? 0n, pending };
  }

  async pqcPublicKey(address: string): Promise<Uint8Array | undefined> {
    return this.pqcKeys.get(address);
  }

  async balance(address: string): Promise<bigint> {
    return this.balances.get(address) ?? 0n;
  }

  async height(): Promise<number> {
    return this.heightNow;
  }

  async time(): Promise<number> {
    return this.timeNow;
  }

  /** Total uqor the simulated module holds for a rollup (stake net of burn, bonds, deposit pool). */
  moduleHoldings(rollupId: string): bigint {
    const r = this.rollup(rollupId);
    let bonds = 0n;
    for (const b of r.bonds.values()) bonds += b.amount;
    return BigInt(r.view.stakeAmount) - this.burnOf(r) + bonds + r.depositPool;
  }

  // ---- the module's rules (called by SimWriter) ----

  /** One simulated transaction: a new block, a fee, and either a state change or a refusal. */
  async tx(op: keyof typeof OBSERVED_GAS, signer: string, extraFee: bigint, apply: () => string | void): Promise<TxRef> {
    this.heightNow += 1;
    this.timeNow += this.blockTimeSec;
    for (const r of this.rollups.values()) this.finalize(r);
    const gas = OBSERVED_GAS[op];
    const fee = BigInt(Math.round(gas * UQOR_PER_GAS_AUTO));
    const hash = createHash("sha256").update(`sim|${this.heightNow}|${op}|${signer}|${this.log.length}`).digest("hex").toUpperCase();
    const ref: TxRef = { hash: `SIM-${hash}`, height: this.heightNow, simulated: true, gasUsed: gas, feeUqor: fee };
    // The fee is paid even when the message fails, as on the chain.
    this.debit(signer, fee, op);
    this.feesUqor += fee;
    try {
      if ((this.balances.get(signer) ?? 0n) < extraFee) throw new L1Refusal(op, "insufficient funds for the module fee");
      this.debit(signer, extraFee, op);
      this.feesUqor += extraFee;
      const detail = apply() ?? undefined;
      ref.feeUqor = fee + extraFee;
      const seq = detail?.match(/^inbox sequence (\d+)$/);
      if (seq) ref.inboxSequence = Number(seq[1]);
      this.log.push({ hash: ref.hash, height: ref.height, time: this.timeNow, op, signer, ok: true, feeUqor: fee + extraFee, detail });
      return ref;
    } catch (e) {
      const reason = e instanceof L1Refusal ? e.reason : (e as Error).message;
      this.log.push({ hash: ref.hash, height: ref.height, time: this.timeNow, op, signer, ok: false, feeUqor: fee, detail: reason });
      throw new L1Refusal(op, reason, ref);
    }
  }

  createRollup(signer: string, input: CreateRollupInput): void {
    const p = this.paramsView;
    if (this.rollups.has(input.rollupId)) throw new L1Refusal("createRollup", "rollup id taken");
    if (input.stakeUqor < BigInt(p.minStakeForRollup)) {
      throw new L1Refusal("createRollup", `stake ${input.stakeUqor} uqor below min_stake_for_rollup ${p.minStakeForRollup}`);
    }
    if (!this.pqcKeys.has(signer)) throw new L1Refusal("createRollup", "creator has no ML-DSA-87 key registered");
    this.debit(signer, input.stakeUqor, "createRollup");
    const burn = BigInt(Math.round(Number(input.stakeUqor) * Number(p.rollupCreationBurnRate)));
    this.burnedUqor += burn;
    this.rollups.set(input.rollupId, {
      view: {
        rollupId: input.rollupId,
        creator: signer,
        profile: "nft",
        settlementMode: "optimistic",
        daBackend: "native",
        blockTimeMs: 1000,
        maxTxPerBlock: 10000,
        vmType: "native",
        status: "active",
        stakeAmount: String(input.stakeUqor),
        layerId: input.rollupId,
        createdHeight: this.heightNow,
        escrowBalance: String(input.stakeUqor - burn),
        challengeWindowSec: p.defaultChallengeWindow,
        challengeBond: p.minSubmitterBond,
        proofSystem: "fraud",
        sequencing: "based",
        executionVm: "qledger-v1",
      } as RollupView,
      depositPool: 0n,
      posts: [],
      consumed: 0,
      consumedAcc: EMPTY_INBOX_ACC,
      batches: [],
      bonds: new Map(),
      paidWithdrawals: new Set(),
    });
  }

  bond(signer: string, rollupId: string, amount: bigint): void {
    const r = this.rollup(rollupId);
    if (amount <= 0n) throw new L1Refusal("bondSubmitter", "amount must be positive");
    this.debit(signer, amount, "bondSubmitter");
    const b = r.bonds.get(signer) ?? { amount: 0n, lastBatchTime: 0 };
    r.bonds.set(signer, { ...b, amount: b.amount + amount });
  }

  deposit(signer: string, rollupId: string, account: Uint8Array, amount: bigint): string {
    const r = this.rollup(rollupId);
    if (account.length !== 32 || account.every((x) => x === 0)) throw new L1Refusal("deposit", "account must be a non-zero 32-byte id");
    if (amount < MIN_DEPOSIT) throw new L1Refusal("deposit", "a deposit is at least 1 QOR");
    this.debit(signer, amount, "deposit");
    r.depositPool += amount;
    const seq = this.append(r, QLEDGER_DEPOSIT_POSTER_PREFIX + signer, encodeQledgerDeposit(account, amount));
    return `inbox sequence ${seq}`;
  }

  postFee(payload: Uint8Array): bigint {
    return BigInt(Math.max(MIN_BILLED_POST_BYTES, payload.length)) * BigInt(this.paramsView.postedDataFeePerByte ?? 10);
  }

  post(signer: string, rollupId: string, payload: Uint8Array): string {
    const r = this.rollup(rollupId);
    if (payload.length === 0 || payload.length > Math.min(QLEDGER_MAX_POST_BYTES, this.paramsView.maxPostedDataBytes ?? 131072)) {
      throw new L1Refusal("post", `payload of ${payload.length} bytes is outside 1..${QLEDGER_MAX_POST_BYTES}`);
    }
    const seq = this.append(r, signer, payload);
    return `inbox sequence ${seq}`;
  }

  submitBatch(signer: string, input: SubmitBatchInput): string {
    const r = this.rollup(input.rollupId);
    this.finalize(r);
    const live = r.batches.filter((b) => !b.status.includes("reject"));
    const latest = live[live.length - 1];
    const expectedIndex = latest ? latest.batchIndex + 1 : 0;
    if (Number(input.batchIndex) !== expectedIndex) throw new L1Refusal("submitBatch", `batch index ${input.batchIndex}, expected ${expectedIndex}`);
    const prev = latest ? unhex(latest.stateRoot) : qledgerEmptyRoot();
    if (!eq(input.prevStateRoot, prev)) throw new L1Refusal("submitBatch", "prev_state_root is not the latest state root");
    if (input.stateRoot.length !== 32) throw new L1Refusal("submitBatch", "state root must be 32 bytes");
    if (input.withdrawalsRoot.length !== 0 && input.withdrawalsRoot.length !== 32) throw new L1Refusal("submitBatch", "withdrawals root must be empty or 32 bytes");
    const bond = r.bonds.get(signer);
    const pending = r.batches.filter((b) => b.submitter === signer && b.status === "submitted").length;
    const head = r.posts.length;
    const end = Number(input.inboxEnd);
    const errors = qledgerBatchErrors({
      consumed: r.consumed,
      head,
      end,
      bond: bond?.amount ?? 0n,
      minBond: this.paramsView.minSubmitterBond ?? "1000000000",
      pending,
      endRetained: true,
      nextRetained: end < head,
      nextHeight: end < head ? r.posts[end]!.height : undefined,
      inclusionHeight: this.heightNow,
    });
    if (errors.length > 0) throw new L1Refusal("submitBatch", errors.join("; "));
    const accTo = r.posts[end - 1]!.acc;
    const dataHash = inboxRangeHash({ chainId: this.chainId, rollupId: input.rollupId, from: r.consumed, to: end, accFrom: r.consumedAcc, accTo });
    if (!eq(dataHash, input.dataHash)) throw new L1Refusal("submitBatch", "data_hash is not the inbox range commitment");
    if (Number(input.txCount) !== end - r.consumed) throw new L1Refusal("submitBatch", "tx_count does not match the inbox range");
    let anchored = false;
    if (input.anchorSignature) {
      // The chain checks the anchor against the CREATOR's registered ML-DSA-87 key; a refused anchor refuses the batch.
      const key = this.pqcKeys.get(r.view.creator);
      const msg = anchorSignBytesForBatch({
        chainId: this.chainId,
        layerId: r.view.layerId,
        batchIndex: input.batchIndex,
        stateRoot: input.stateRoot,
        txCount: input.txCount,
      });
      if (!key || !pqcVerify(key, msg, input.anchorSignature)) throw new L1Refusal("submitBatch", "anchor signature does not verify against the creator's ML-DSA-87 key");
      anchored = true;
    }
    r.batches.push({
      rollupId: input.rollupId,
      batchIndex: expectedIndex,
      stateRoot: hex(input.stateRoot),
      prevStateRoot: hex(input.prevStateRoot),
      txCount: Number(input.txCount),
      dataHash: hex(input.dataHash),
      proofType: "fraud",
      status: "submitted",
      submittedAt: this.heightNow,
      finalizedAt: 0,
      withdrawalsRoot: hex(input.withdrawalsRoot),
      withdrawalsBound: true,
      submittedTime: this.timeNow,
      inboxStart: r.consumed,
      inboxEnd: end,
      withdrawalsRootReduced: false,
      submitter: signer,
      accStart: r.consumedAcc,
      anchored,
    });
    r.bonds.set(signer, { amount: bond!.amount, lastBatchTime: this.timeNow });
    r.consumed = end;
    r.consumedAcc = accTo;
    return `batch ${expectedIndex}${anchored ? " (anchored, ML-DSA-87)" : " (unanchored)"}`;
  }

  challenge(signer: string, rollupId: string, batchIndex: number, proof: Uint8Array): string {
    const r = this.rollup(rollupId);
    this.finalize(r);
    const b = r.batches.find((x) => x.batchIndex === batchIndex && !x.status.includes("reject"));
    if (!b) throw new L1Refusal("challengeBatch", `no live batch ${batchIndex}`);
    if (b.status !== "submitted") throw new L1Refusal("challengeBatch", `batch ${batchIndex} is ${b.status}: outside its challenge window`);
    let fraud: boolean;
    try {
      fraud = checkQledgerFraud(
        { chainId: this.chainId, rollupId },
        {
          inboxStart: b.inboxStart,
          inboxEnd: b.inboxEnd,
          dataHash: b.dataHash,
          prevStateRoot: b.prevStateRoot,
          stateRoot: b.stateRoot,
          withdrawalsRoot: b.withdrawalsRoot,
        },
        proof,
      );
    } catch (e) {
      throw new L1Refusal("challengeBatch", `fraud proof does not apply: ${(e as Error).message}`);
    }
    if (!fraud) throw new L1Refusal("challengeBatch", "re-execution matches the batch: challenge dismissed");
    // Upheld: reject this batch and every batch built on it, roll the inbox back, slash.
    const rejected = r.batches.filter((x) => x.batchIndex >= batchIndex && !x.status.includes("reject"));
    for (const x of rejected) x.status = "rejected";
    r.consumed = b.inboxStart;
    r.consumedAcc = b.accStart;
    const bond = r.bonds.get(b.submitter)!;
    const slashed = bond.amount;
    const burn = (slashed * BigInt(QLEDGER_SLASH_BURN_PERCENT)) / 100n;
    bond.amount = 0n;
    this.burnedUqor += burn;
    this.balances.set(signer, (this.balances.get(signer) ?? 0n) + (slashed - burn));
    return `batches ${rejected.map((x) => x.batchIndex).join(",")} rejected; bond ${slashed} uqor slashed: ${burn} burned, ${slashed - burn} to the challenger`;
  }

  withdraw(signer: string, input: ExecuteWithdrawalInput): string {
    const r = this.rollup(input.rollupId);
    this.finalize(r);
    const b = r.batches.find((x) => x.batchIndex === Number(input.batchIndex) && !x.status.includes("reject"));
    if (!b) throw new L1Refusal("executeWithdrawal", `no live batch ${input.batchIndex}`);
    if (!b.status.includes("final")) throw new L1Refusal("executeWithdrawal", `batch ${input.batchIndex} is not final: withdrawals are paid only after the challenge window`);
    const key = `${input.batchIndex}:${input.withdrawalIndex}`;
    if (r.paidWithdrawals.has(String(input.withdrawalIndex))) throw new L1Refusal("executeWithdrawal", `withdrawal ${input.withdrawalIndex} already paid`);
    let node = qledgerWithdrawalLeaf(this.chainId, input.rollupId, input.withdrawalIndex, input.recipient, input.amount);
    let idx = input.withdrawalIndex % (1n << BigInt(input.proof.length));
    for (const sib of input.proof) {
      node = idx & 1n ? qorehash(sib, node) : qorehash(node, sib);
      idx >>= 1n;
    }
    if (hex(node) !== b.withdrawalsRoot) throw new L1Refusal("executeWithdrawal", "Merkle proof does not match the batch's withdrawals root");
    if (r.depositPool < input.amount) throw new L1Refusal("executeWithdrawal", "deposit pool too small");
    r.depositPool -= input.amount;
    r.paidWithdrawals.add(String(input.withdrawalIndex));
    this.balances.set(input.recipient, (this.balances.get(input.recipient) ?? 0n) + input.amount);
    return `withdrawal ${key} paid ${input.amount} uqor to ${input.recipient}`;
  }

  // ---- internals ----

  private rollup(id: string): SimRollup {
    const r = this.rollups.get(id);
    if (!r) throw new L1Refusal("query", `rollup ${id} not found`);
    return r;
  }

  private burnOf(r: SimRollup): bigint {
    return BigInt(Math.round(Number(r.view.stakeAmount) * Number(this.paramsView.rollupCreationBurnRate)));
  }

  private debit(address: string, amount: bigint, op: string): void {
    const have = this.balances.get(address) ?? 0n;
    if (have < amount) throw new L1Refusal(op, `insufficient funds: ${address} has ${have} uqor, needs ${amount}`);
    this.balances.set(address, have - amount);
  }

  private append(r: SimRollup, poster: string, payload: Uint8Array): number {
    const sequence = r.posts.length + 1;
    const prev = sequence === 1 ? EMPTY_INBOX_ACC : r.posts[sequence - 2]!.acc;
    const acc = inboxAccumulate({
      chainId: this.chainId,
      rollupId: r.view.rollupId,
      prevAcc: prev,
      sequence,
      height: this.heightNow,
      poster,
      dataHash: createHash("sha256").update(payload).digest(),
    });
    r.posts.push({ sequence, height: this.heightNow, poster, payload: payload.slice(), acc });
    return sequence;
  }

  /** In-order finality: a batch is final once its window passed and every earlier batch is final. */
  private finalize(r: SimRollup): void {
    const window = r.view.challengeWindowSec ?? this.paramsView.defaultChallengeWindow;
    for (const b of r.batches) {
      if (b.status.includes("reject") || b.status.includes("final")) continue;
      if (this.timeNow < b.submittedTime + window) break;
      b.status = "finalized";
      b.finalizedAt = this.heightNow;
    }
  }

  private batchView(b: SimBatch): BatchView {
    const { submitter: _s, accStart: _a, anchored: _n, ...view } = b;
    return { ...view };
  }
}

class SimWriter implements RollupWriter {
  constructor(
    private readonly l1: SimulatedL1,
    readonly address: string,
  ) {}

  createRollup(input: CreateRollupInput): Promise<TxRef> {
    return this.l1.tx("createRollup", this.address, 0n, () => this.l1.createRollup(this.address, input));
  }
  bondSubmitter(rollupId: string, amountUqor: bigint): Promise<TxRef> {
    return this.l1.tx("bondSubmitter", this.address, 0n, () => this.l1.bond(this.address, rollupId, amountUqor));
  }
  deposit(rollupId: string, account: Uint8Array, amountUqor: bigint): Promise<TxRef> {
    return this.l1.tx("deposit", this.address, 0n, () => this.l1.deposit(this.address, rollupId, account, amountUqor));
  }
  post(rollupId: string, payload: Uint8Array): Promise<TxRef> {
    return this.l1.tx("post", this.address, this.l1.postFee(payload), () => this.l1.post(this.address, rollupId, payload));
  }
  submitBatch(input: SubmitBatchInput): Promise<TxRef> {
    return this.l1.tx("submitBatch", this.address, 0n, () => this.l1.submitBatch(this.address, input));
  }
  challengeBatch(rollupId: string, batchIndex: bigint, proof: Uint8Array): Promise<TxRef> {
    return this.l1.tx("challengeBatch", this.address, 0n, () => this.l1.challenge(this.address, rollupId, Number(batchIndex), proof));
  }
  executeWithdrawal(input: ExecuteWithdrawalInput): Promise<TxRef> {
    return this.l1.tx("executeWithdrawal", this.address, 0n, () => this.l1.withdraw(this.address, input));
  }
}
