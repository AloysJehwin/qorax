/**
 * The settlement layer as Qorax's rollup sees it: the subset of QoreChain's `x/rdk`
 * module (chain v3.2.8, qledger-v1, based sequencing) that the sequencer, the batch
 * builder and the watchtower use.
 *
 * Two implementations sit behind it:
 * - `RdkL1` (rdk-l1.ts): the real chain, through `@qorechain/rdk` 0.9.0.
 * - `SimulatedL1` (sim-l1.ts): a LOCAL SIMULATION of the module's rules, for the parts
 *   the testnet budget cannot reach (registration needs 10,000 QOR + a 1,000 QOR bond).
 *
 * The method names and shapes follow the RDK's `RdkTxClient` / `RestClient`, so swapping
 * the simulation for the real chain is a constructor change.
 */
import type { BatchView, InboxView, ParamsView, QledgerEntry, RollupView } from "@qorechain/rdk";

export type { BatchView, InboxView, ParamsView, QledgerEntry, RollupView };

/** Where a transaction ran. `simulated` results have no explorer link and moved no real funds. */
export interface TxRef {
  hash: string;
  height: number;
  simulated: boolean;
  /** Explorer link, for real transactions only. */
  url?: string;
  gasUsed?: number;
  /** Total uqor the signer paid: tx fee plus any module fee (e.g. posted-data fee). */
  feeUqor?: bigint;
  /** For a post or deposit: the inbox sequence the chain assigned. */
  inboxSequence?: number;
}

/** Thrown when the settlement layer refuses a transaction. */
export class L1Refusal extends Error {
  constructor(
    readonly op: string,
    readonly reason: string,
    readonly tx?: TxRef,
  ) {
    super(`${op} refused: ${reason}`);
  }
}

export interface SubmitterBond {
  amount: bigint;
  pending: number;
}

/** Everything a watchtower needs. Nothing here signs. */
export interface RollupReader {
  readonly kind: "testnet" | "simulated";
  readonly chainId: string;
  params(): Promise<ParamsView>;
  getRollup(rollupId: string): Promise<RollupView>;
  /** Every batch the layer still lists, in index order (rejected ones may be absent). */
  listBatches(rollupId: string): Promise<BatchView[]>;
  getInbox(rollupId: string): Promise<InboxView>;
  /**
   * Inbox entries `from + 1 .. to`, read back from the data the layer published
   * (QoreChain: the transactions that posted them and the deposit events). Not checked
   * here: the caller checks them against a batch's `dataHash`.
   */
  readEntries(rollupId: string, from: number, to: number): Promise<QledgerEntry[]>;
  submitterBond(rollupId: string, submitter: string): Promise<SubmitterBond>;
  /** The ML-DSA-87 key `address` registered on the layer, if any. */
  pqcPublicKey(address: string): Promise<Uint8Array | undefined>;
  balance(address: string): Promise<bigint>;
  height(): Promise<number>;
  /** Block time of the latest block, Unix seconds (challenge windows are time-based). */
  time(): Promise<number>;
  /**
   * Every batch ever submitted, including ones later rejected (which the batch list no
   * longer shows), read from L1 history. Optional: the real chain has it, the simulation
   * keeps rejected batches in its own log.
   */
  pastSubmissions?(rollupId: string): Promise<PastSubmission[]>;
  /** Upheld challenges, read from L1 history. */
  pastChallenges?(rollupId: string): Promise<PastChallenge[]>;
}

/** A MsgSubmitBatch as it appeared on L1. Roots and hashes are lowercase hex. */
export interface PastSubmission {
  batchIndex: number;
  stateRoot: string;
  prevStateRoot: string;
  dataHash: string;
  withdrawalsRoot: string;
  inboxEnd: number;
  txCount: number;
  submitter: string;
  anchored: boolean;
  txHash: string;
  height: number;
}

export interface PastChallenge {
  batchIndex: number;
  challenger: string;
  slashedUqor: string;
  rewardUqor: string;
  burnedUqor: string;
  txHash: string;
  height: number;
}

export interface CreateRollupInput {
  rollupId: string;
  stakeUqor: bigint;
}

export interface SubmitBatchInput {
  rollupId: string;
  batchIndex: bigint;
  prevStateRoot: Uint8Array;
  stateRoot: Uint8Array;
  txCount: bigint;
  dataHash: Uint8Array;
  withdrawalsRoot: Uint8Array;
  inboxEnd: bigint;
  /** The creator's ML-DSA-87 signature over `anchorSignBytesForBatch`; absent = unanchored. */
  anchorSignature?: Uint8Array;
}

export interface ExecuteWithdrawalInput {
  rollupId: string;
  batchIndex: bigint;
  withdrawalIndex: bigint;
  recipient: string;
  amount: bigint;
  proof: Uint8Array[];
}

/** The writes, bound to one signer. Every call is one L1 transaction. */
export interface RollupWriter {
  readonly address: string;
  createRollup(input: CreateRollupInput): Promise<TxRef>;
  bondSubmitter(rollupId: string, amountUqor: bigint): Promise<TxRef>;
  /** Credit a 32-byte qledger-v1 account (at least 1 QOR). */
  deposit(rollupId: string, account: Uint8Array, amountUqor: bigint): Promise<TxRef>;
  /** One inbox post (one qledger-v1 transaction). */
  post(rollupId: string, payload: Uint8Array): Promise<TxRef>;
  submitBatch(input: SubmitBatchInput): Promise<TxRef>;
  challengeBatch(rollupId: string, batchIndex: bigint, proof: Uint8Array): Promise<TxRef>;
  executeWithdrawal(input: ExecuteWithdrawalInput): Promise<TxRef>;
}

export const isFinal = (b: BatchView): boolean => b.status.toLowerCase().includes("final");
export const isRejected = (b: BatchView): boolean => b.status.toLowerCase().includes("reject");
