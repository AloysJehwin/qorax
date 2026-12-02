/**
 * The QoreAgent L2 wire format and state machine, byte for byte what AgentRollup.sol
 * checks on chain. Shared by the sequencer, the watchtower, the client and the contract
 * tests, so there is exactly one definition of every hash, message and layout.
 *
 * State: a depth-256 sparse Merkle tree (keccak256; a node whose children are both zero is
 * zero) with two kinds of leaves:
 *   account(address)        -> (balance, withdrawal nonce)
 *   channel(payer, payee)   -> (cumulative amount settled, 0)
 *
 * Batch data: packed operations, each followed by the state root after it:
 *   DEPOSIT  0x01 | index u64
 *   VOUCHER  0x02 | payer | payee | cumulative u128 | sigLen u16 | sig
 *   WITHDRAW 0x03 | account | recipient | amount u128 | nonce u64 | sigLen u16 | sig
 */
import { concatHex, encodePacked, getAddress, keccak256, numberToHex, sliceHex, hexToBigInt, size, toBytes, toHex, type Address, type Hex } from "viem";

export const ZERO32: Hex = `0x${"00".repeat(32)}`;
export const OP_DEPOSIT = 1;
export const OP_VOUCHER = 2;
export const OP_WITHDRAW = 3;
export const MAX_U128 = (1n << 128n) - 1n;

const lc = (a: string) => a.toLowerCase() as Address;

// ------------------------------------------------------------------ keys and leaves

export const accountKey = (account: Address): Hex => keccak256(encodePacked(["uint8", "address"], [1, account]));
export const channelKey = (payer: Address, payee: Address): Hex => keccak256(encodePacked(["uint8", "address", "address"], [2, payer, payee]));

export function leafHash(key: Hex, a: bigint, b: bigint): Hex {
  if (a === 0n && b === 0n) return ZERO32;
  return keccak256(encodePacked(["bytes32", "uint256", "uint256"], [key, a, b]));
}

function node(l: Hex, r: Hex): Hex {
  if (l === ZERO32 && r === ZERO32) return ZERO32;
  return keccak256(concatHex([l, r]));
}

/** A leaf as it is before a step, with its compressed siblings: what `challenge` takes. */
export interface Witness {
  a: bigint;
  b: bigint;
  bitmap: bigint;
  siblings: Hex[];
}

/** Root from a leaf and its witness path, exactly as AgentRollup.computeRoot. */
export function computeRoot(key: Hex, leaf: Hex, bitmap: bigint, siblings: Hex[]): Hex {
  let n = leaf;
  const k = hexToBigInt(key);
  let j = 0;
  for (let d = 0n; d < 256n; d++) {
    let sib = ZERO32;
    if ((bitmap >> d) & 1n) {
      const s = siblings[j++];
      if (!s) throw new Error("missing sibling");
      sib = s;
    }
    n = (k >> d) & 1n ? node(sib, n) : node(n, sib);
  }
  if (j !== siblings.length) throw new Error("extra siblings");
  return n;
}

/** Sparse Merkle tree with only non-zero nodes stored. */
export class SparseMerkleTree {
  private nodes: Map<string, Hex>;

  constructor(nodes?: Map<string, Hex>) {
    this.nodes = nodes ?? new Map();
  }

  private get(level: number, prefix: bigint): Hex {
    return this.nodes.get(`${level}:${prefix.toString(16)}`) ?? ZERO32;
  }

  private put(level: number, prefix: bigint, v: Hex): void {
    const k = `${level}:${prefix.toString(16)}`;
    if (v === ZERO32) this.nodes.delete(k);
    else this.nodes.set(k, v);
  }

  root(): Hex {
    return this.get(256, 0n);
  }

  set(key: Hex, leaf: Hex): void {
    const k = hexToBigInt(key);
    let n = leaf;
    this.put(0, k, n);
    for (let d = 0; d < 256; d++) {
      const prefix = k >> BigInt(d);
      const sib = this.get(d, prefix ^ 1n);
      n = prefix & 1n ? node(sib, n) : node(n, sib);
      this.put(d + 1, prefix >> 1n, n);
    }
  }

  proof(key: Hex): { bitmap: bigint; siblings: Hex[] } {
    const k = hexToBigInt(key);
    let bitmap = 0n;
    const siblings: Hex[] = [];
    for (let d = 0; d < 256; d++) {
      const sib = this.get(d, (k >> BigInt(d)) ^ 1n);
      if (sib !== ZERO32) {
        bitmap |= 1n << BigInt(d);
        siblings.push(sib);
      }
    }
    return { bitmap, siblings };
  }

  clone(): SparseMerkleTree {
    return new SparseMerkleTree(new Map(this.nodes));
  }
}

// ------------------------------------------------------------------ signed messages

export interface RollupDomain {
  /** EVM chain id (9800 on the testnet). */
  chainId: number;
  rollup: Address;
  /**
   * Cosmos chain id ("qorechain-diana"), set when the rollup also accepts the QoreSign form
   * QoreX's signArbitrary makes (AgentRollup.qoreSignChainId).
   */
  cosmosChainId?: string;
}

/** QoreSign's messagePqSignBytes: what QoreX signs with ML-DSA-87 for `message`. */
export const qoreSignBytes = (cosmosChainId: string, message: Hex): Hex => concatHex([toHex(`qorechain-msg-v1|${cosmosChainId}|`), message]);

export const voucherMessage = (d: RollupDomain, payer: Address, payee: Address, cumulative: bigint): Hex =>
  encodePacked(["string", "uint256", "address", "address", "address", "uint128"], ["Qorax:l2voucher:v1", BigInt(d.chainId), d.rollup, payer, payee, cumulative]);

export const withdrawMessage = (d: RollupDomain, account: Address, recipient: Address, amount: bigint, nonce: bigint): Hex =>
  encodePacked(
    ["string", "uint256", "address", "address", "address", "uint128", "uint64"],
    ["Qorax:l2withdraw:v1", BigInt(d.chainId), d.rollup, account, recipient, amount, nonce],
  );

export const batchMessage = (d: RollupDomain, index: bigint, prevStateRoot: Hex, dataHash: Hex): Hex =>
  encodePacked(["string", "uint256", "address", "uint256", "bytes32", "bytes32"], ["Qorax:l2batch:v1", BigInt(d.chainId), d.rollup, index, prevStateRoot, dataHash]);

export const sequencerMessage = (d: RollupDomain, owner: Address, sequencerId: Hex): Hex =>
  encodePacked(["string", "uint256", "address", "address", "bytes32"], ["Qorax:l2sequencer:v1", BigInt(d.chainId), d.rollup, owner, sequencerId]);

/** The sequencer's instant receipt for one payment (off chain; see l2.ts). */
export const paymentReceiptMessage = (
  d: RollupDomain,
  r: { txId: Hex; payer: Address; payee: Address; amount: bigint; cumulative: bigint; memo: string; sequencedAt: number },
): Hex =>
  encodePacked(
    ["string", "uint256", "address", "bytes32", "address", "address", "uint128", "uint128", "bytes32", "uint64"],
    ["Qorax:l2receipt:v1", BigInt(d.chainId), d.rollup, r.txId, r.payer, r.payee, r.amount, r.cumulative, keccak256(toBytes(r.memo)), BigInt(r.sequencedAt)],
  );

// ------------------------------------------------------------------ withdrawals tree

export interface WithdrawalLeaf {
  index: number;
  account: Address;
  recipient: Address;
  amount: bigint;
  nonce: bigint;
}

export const withdrawalLeaf = (w: WithdrawalLeaf): Hex =>
  keccak256(encodePacked(["string", "uint32", "address", "address", "uint128", "uint64"], ["Qorax:l2exit:v1", w.index, w.account, w.recipient, w.amount, w.nonce]));

function merkleLevels(leaves: Hex[]): Hex[][] {
  const levels: Hex[][] = [leaves];
  let cur = leaves;
  while (cur.length > 1) {
    const next: Hex[] = [];
    for (let i = 0; i < cur.length; i += 2) next.push(keccak256(concatHex([cur[i]!, cur[i + 1] ?? ZERO32])));
    levels.push(next);
    cur = next;
  }
  return levels;
}

export function withdrawalsRoot(ws: WithdrawalLeaf[]): Hex {
  if (ws.length === 0) return ZERO32;
  const levels = merkleLevels(ws.map(withdrawalLeaf));
  return levels[levels.length - 1]![0]!;
}

export function withdrawalProof(ws: WithdrawalLeaf[], index: number): Hex[] {
  const levels = merkleLevels(ws.map(withdrawalLeaf));
  const proof: Hex[] = [];
  let pos = index;
  for (let l = 0; l < levels.length - 1; l++) {
    proof.push(levels[l]![pos ^ 1] ?? ZERO32);
    pos >>= 1;
  }
  return proof;
}

// ------------------------------------------------------------------ operations

export type L2Op =
  | { kind: "deposit"; index: bigint; postRoot: Hex }
  | { kind: "voucher"; payer: Address; payee: Address; cumulative: bigint; sig: Hex; postRoot: Hex }
  | { kind: "withdraw"; account: Address; recipient: Address; amount: bigint; nonce: bigint; sig: Hex; postRoot: Hex };

const u = (v: bigint | number, bytes: number): Hex => numberToHex(BigInt(v), { size: bytes });

export function encodeOp(op: L2Op): Hex {
  if (op.kind === "deposit") return concatHex([u(OP_DEPOSIT, 1), u(op.index, 8), op.postRoot]);
  if (op.kind === "voucher") {
    return concatHex([u(OP_VOUCHER, 1), op.payer, op.payee, u(op.cumulative, 16), u(size(op.sig), 2), op.sig, op.postRoot]);
  }
  return concatHex([u(OP_WITHDRAW, 1), op.account, op.recipient, u(op.amount, 16), u(op.nonce, 8), u(size(op.sig), 2), op.sig, op.postRoot]);
}

export const encodeBatch = (ops: L2Op[]): Hex => concatHex(ops.map(encodeOp));

/** Decode batch data; throws on anything AgentRollup would refuse as malformed. */
export function decodeBatch(data: Hex): L2Op[] {
  const n = size(data);
  const ops: L2Op[] = [];
  let o = 0;
  const at = (start: number, len: number) => sliceHex(data, start, start + len);
  const num = (start: number, len: number) => hexToBigInt(at(start, len));
  const addr = (start: number) => getAddress(at(start, 20));
  while (o < n) {
    const kind = Number(num(o, 1));
    if (kind === OP_DEPOSIT) {
      if (o + 41 > n) throw new Error(`malformed batch at ${o}`);
      ops.push({ kind: "deposit", index: num(o + 1, 8), postRoot: at(o + 9, 32) });
      o += 41;
    } else if (kind === OP_VOUCHER) {
      if (o + 59 > n) throw new Error(`malformed batch at ${o}`);
      const sl = Number(num(o + 57, 2));
      if (o + 91 + sl > n) throw new Error(`malformed batch at ${o}`);
      ops.push({ kind: "voucher", payer: addr(o + 1), payee: addr(o + 21), cumulative: num(o + 41, 16), sig: sl ? at(o + 59, sl) : "0x", postRoot: at(o + 59 + sl, 32) });
      o += 91 + sl;
    } else if (kind === OP_WITHDRAW) {
      if (o + 67 > n) throw new Error(`malformed batch at ${o}`);
      const sl = Number(num(o + 65, 2));
      if (o + 99 + sl > n) throw new Error(`malformed batch at ${o}`);
      ops.push({
        kind: "withdraw",
        account: addr(o + 1),
        recipient: addr(o + 21),
        amount: num(o + 41, 16),
        nonce: num(o + 57, 8),
        sig: sl ? at(o + 67, sl) : "0x",
        postRoot: at(o + 67 + sl, 32),
      });
      o += 99 + sl;
    } else {
      throw new Error(`malformed batch at ${o}: unknown op ${kind}`);
    }
  }
  return ops;
}

/** The withdrawals a batch commits to, in order (what `_scan` hashes). */
export function batchWithdrawals(ops: L2Op[]): WithdrawalLeaf[] {
  return ops.flatMap((op) => (op.kind === "withdraw" ? [op] : [])).map((op, index) => ({ index, account: op.account, recipient: op.recipient, amount: op.amount, nonce: op.nonce }));
}

// ------------------------------------------------------------------ state machine

export interface L2Deposit {
  account: Address;
  amount: bigint;
}

export interface StepContext {
  deposit(index: bigint): L2Deposit | undefined;
  /** `account` authorized `message` with its registered ML-DSA-87 key (pqcKeyStatus + pqcVerify on chain). */
  verify(account: Address, sig: Hex, message: Hex): Promise<boolean>;
  domain: RollupDomain;
}

export type StepResult = { valid: true; root: Hex; witnesses: Witness[] } | { valid: false; reason: string; witnesses: Witness[] };

/** Unsigned operation, before the root after it is known. */
export type L2Step =
  | { kind: "deposit"; index: bigint }
  | { kind: "voucher"; payer: Address; payee: Address; cumulative: bigint; sig: Hex }
  | { kind: "withdraw"; account: Address; recipient: Address; amount: bigint; nonce: bigint; sig: Hex };

/**
 * The L2 ledger. `apply` runs one operation with exactly AgentRollup's rules and returns
 * the witnesses the contract would need to re-execute it, so the same code serves the
 * sequencer (to build batches), the watchtower (to judge them) and the challenger.
 */
export class L2State {
  readonly accounts: Map<string, { balance: bigint; nonce: bigint }>;
  readonly channels: Map<string, bigint>;
  private tree: SparseMerkleTree;

  constructor(from?: L2State) {
    this.accounts = new Map(from ? [...from.accounts].map(([k, v]) => [k, { ...v }]) : []);
    this.channels = new Map(from?.channels ?? []);
    this.tree = from ? from.tree.clone() : new SparseMerkleTree();
  }

  clone(): L2State {
    return new L2State(this);
  }

  root(): Hex {
    return this.tree.root();
  }

  account(a: Address): { balance: bigint; nonce: bigint } {
    return this.accounts.get(lc(a)) ?? { balance: 0n, nonce: 0n };
  }

  channel(payer: Address, payee: Address): bigint {
    return this.channels.get(`${lc(payer)}|${lc(payee)}`) ?? 0n;
  }

  private witness(key: Hex, a: bigint, b: bigint): Witness {
    return { a, b, ...this.tree.proof(key) };
  }

  private setAccount(a: Address, v: { balance: bigint; nonce: bigint }): void {
    this.accounts.set(lc(a), v);
    this.tree.set(accountKey(a), leafHash(accountKey(a), v.balance, v.nonce));
  }

  private setChannel(payer: Address, payee: Address, cumulative: bigint): void {
    this.channels.set(`${lc(payer)}|${lc(payee)}`, cumulative);
    this.tree.set(channelKey(payer, payee), leafHash(channelKey(payer, payee), cumulative, 0n));
  }

  /** Apply one operation. An invalid one leaves the state untouched (a batch holding it is fraudulent). */
  async apply(step: L2Step, ctx: StepContext): Promise<StepResult> {
    const ws: Witness[] = [];
    if (step.kind === "deposit") {
      const d = ctx.deposit(step.index);
      if (!d) return { valid: false, reason: `unknown deposit ${step.index}`, witnesses: ws };
      const acc = this.account(d.account);
      ws.push(this.witness(accountKey(d.account), acc.balance, acc.nonce));
      if (acc.balance + d.amount > MAX_U128) return { valid: false, reason: "balance overflow", witnesses: ws };
      this.setAccount(d.account, { balance: acc.balance + d.amount, nonce: acc.nonce });
      return { valid: true, root: this.root(), witnesses: ws };
    }
    if (step.kind === "voucher") {
      if (lc(step.payer) === lc(step.payee)) return { valid: false, reason: "payer is the payee", witnesses: ws };
      if (!(await ctx.verify(step.payer, step.sig, voucherMessage(ctx.domain, step.payer, step.payee, step.cumulative)))) {
        return { valid: false, reason: "bad payer signature on the voucher", witnesses: ws };
      }
      const prev = this.channel(step.payer, step.payee);
      ws.push(this.witness(channelKey(step.payer, step.payee), prev, 0n));
      if (step.cumulative <= prev) return { valid: false, reason: `voucher total ${step.cumulative} does not exceed the settled ${prev}`, witnesses: ws };
      const delta = step.cumulative - prev;
      const payer = this.account(step.payer);
      const payee = this.account(step.payee);
      // Witnesses in the contract's order, each taken after the previous update; an invalid
      // step is rolled back (the tree is deterministic, so re-setting restores it exactly).
      this.setChannel(step.payer, step.payee, step.cumulative);
      ws.push(this.witness(accountKey(step.payer), payer.balance, payer.nonce));
      if (payer.balance < delta) {
        this.setChannel(step.payer, step.payee, prev);
        return { valid: false, reason: `payer balance ${payer.balance} below ${delta}`, witnesses: ws };
      }
      this.setAccount(step.payer, { balance: payer.balance - delta, nonce: payer.nonce });
      ws.push(this.witness(accountKey(step.payee), payee.balance, payee.nonce));
      if (payee.balance + delta > MAX_U128) {
        this.setAccount(step.payer, payer);
        this.setChannel(step.payer, step.payee, prev);
        return { valid: false, reason: "balance overflow", witnesses: ws };
      }
      this.setAccount(step.payee, { balance: payee.balance + delta, nonce: payee.nonce });
      return { valid: true, root: this.root(), witnesses: ws };
    }
    if (step.amount === 0n) return { valid: false, reason: "zero withdrawal", witnesses: ws };
    if (!(await ctx.verify(step.account, step.sig, withdrawMessage(ctx.domain, step.account, step.recipient, step.amount, step.nonce)))) {
      return { valid: false, reason: "bad signature on the withdrawal", witnesses: ws };
    }
    const acc = this.account(step.account);
    ws.push(this.witness(accountKey(step.account), acc.balance, acc.nonce));
    if (step.nonce !== acc.nonce) return { valid: false, reason: `withdrawal nonce ${step.nonce}, expected ${acc.nonce}`, witnesses: ws };
    if (step.amount > acc.balance) return { valid: false, reason: `withdrawal of ${step.amount} over the balance ${acc.balance}`, witnesses: ws };
    this.setAccount(step.account, { balance: acc.balance - step.amount, nonce: acc.nonce + 1n });
    return { valid: true, root: this.root(), witnesses: ws };
  }
}

/** The operation as a step (drops its claimed root). */
export function stepOf(op: L2Op): L2Step {
  if (op.kind === "deposit") return { kind: "deposit", index: op.index };
  if (op.kind === "voucher") return { kind: "voucher", payer: op.payer, payee: op.payee, cumulative: op.cumulative, sig: op.sig };
  return { kind: "withdraw", account: op.account, recipient: op.recipient, amount: op.amount, nonce: op.nonce, sig: op.sig };
}

/** Result of replaying a batch from its parent state. */
export type Replay =
  | { ok: true; state: L2State; withdrawals: WithdrawalLeaf[] }
  | { ok: false; opIndex: number; reason: string; witnesses: Witness[]; invalid: boolean; honestRoot?: Hex };

/**
 * Re-execute a batch on `parent` (not modified). The first operation that is invalid or
 * whose published root differs from the honest one is the step to challenge.
 */
export async function replayBatch(parent: L2State, ops: L2Op[], ctx: StepContext): Promise<Replay> {
  const state = parent.clone();
  for (const [i, op] of ops.entries()) {
    const r = await state.apply(stepOf(op), ctx);
    if (!r.valid) return { ok: false, opIndex: i, reason: r.reason, witnesses: r.witnesses, invalid: true };
    if (r.root !== op.postRoot) return { ok: false, opIndex: i, reason: `published root ${op.postRoot} is not the honest ${r.root}`, witnesses: r.witnesses, invalid: false, honestRoot: r.root };
  }
  return { ok: true, state, withdrawals: batchWithdrawals(ops) };
}
