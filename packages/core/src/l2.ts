/**
 * The QoreAgent L2: an app-specific optimistic rollup for agent micro-payments, settled by
 * the AgentRollup contract on QoreChain's EVM lane (contracts/contracts/AgentRollup.sol).
 *
 * - deposit: an L1 transaction credits an L2 account (an EVM address).
 * - pay: the payer signs a cumulative voucher ("I have now paid payee X in total") with its
 *   ML-DSA-87 key; the sequencer checks it and answers at once with a receipt it signs with
 *   its own bonded ML-DSA-87 key. Hundreds of payments between two batches settle on L1 as
 *   ONE voucher and ONE signature per (payer, payee).
 * - batches: the sequencer posts the operations as calldata with the state root after each,
 *   signed with its key (checked on chain by pqcVerify). Anyone can challenge one step
 *   within the window; the contract re-executes it.
 * - withdraw / claim: an L2-signed withdrawal is included in the next batch and paid on L1
 *   with a Merkle proof once that batch is final.
 *
 * This file is the shared interface other code programs against (l2Client) plus the
 * signing helpers. The wire format and state machine are in l2-codec.ts; the sequencer,
 * its HTTP API, the L1 adapter and the watchtower are in apps/rollup.
 */
import { createHash } from "node:crypto";
import { pqcSign, pqcVerify, type UnifiedAccount } from "@qorechain/sdk";
import {
  bytesToHex,
  createPublicClient,
  createWalletClient,
  getAddress,
  hexToBytes,
  http,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { paymentReceiptMessage, qoreSignBytes, voucherMessage, withdrawMessage, type RollupDomain } from "./l2-codec.ts";
import { evmChain, txUrl, type QoreNetwork } from "./network.ts";
import { ensureWindowFor } from "./x402.ts";

export * from "./l2-codec.ts";

// ------------------------------------------------------------------ shared interface

export interface L2Receipt {
  /** keccak256 of the receipt's fields: unique per payment. */
  txId: Hex;
  payer: Address;
  payee: Address;
  /** Wei, decimal string. */
  amountWei: string;
  memo: string;
  /** Unix seconds. */
  sequencedAt: number;
  /** The batch that settled it on L1, once posted. */
  batchIndex?: number;
  status: "sequenced" | "posted" | "final" | "challenged";
  /** The voucher total for (payer, payee) after this payment, wei. */
  cumulativeWei?: string;
  rollup?: Address;
  /** EVM chain id. */
  chainId?: number;
  /** keccak256 of the sequencer's ML-DSA-87 public key (its id in AgentRollup). */
  sequencer?: Hex;
  /** The sequencer's ML-DSA-87 signature over paymentReceiptMessage. */
  signature?: Hex;
}

export interface L2Batch {
  index: number;
  stateRoot: Hex;
  /** Operations in the batch (deposits, vouchers, withdrawals). */
  txCount: number;
  postedTx: Hex;
  /** Unix seconds. */
  postedAt: number;
  finalAt: number;
  status: "pending" | "final" | "rejected";
  /**
   * Payments the batch settled (each voucher covers every payment of its pair since the last
   * batch). Known only to the sequencer that built the batch; absent when rebuilt from L1.
   */
  payments?: number;
  /** Vouchers in the batch: one per (payer, payee), whatever the number of payments behind it. */
  vouchers?: number;
  dataBytes?: number;
  gasUsed?: string;
  feeWei?: string;
  sequencer?: Hex;
  url?: string;
}

export interface L2Client {
  deposit(from: UnifiedAccount, to: Address, amountWei: bigint): Promise<{ txHash: Hex }>;
  balance(addr: Address): Promise<{ pending: bigint; finalized: bigint }>;
  /** Instant: the sequencer's signed receipt. */
  pay(payer: UnifiedAccount, to: Address, amountWei: bigint, memo: string): Promise<L2Receipt>;
  withdraw(from: UnifiedAccount, amountWei: bigint, opts?: { recipient?: Address }): Promise<{ exitId: string; claimableAt: number }>;
  claim(from: UnifiedAccount, exitId: string): Promise<{ txHash: Hex }>;
  batches(limit?: number): Promise<L2Batch[]>;
  receipts(addr: Address, limit?: number): Promise<L2Receipt[]>;
}

// ------------------------------------------------------------------ deployments

export interface L2Deployment {
  rollup: Address;
  /** First block to read events from. */
  fromBlock: number;
  /** Seconds. */
  challengeWindow: number;
  /** Wei. */
  minBond: string;
  deployTx: Hex;
  /** Set when the contract also accepts QoreX (QoreSign) signatures: the Cosmos chain id it binds. */
  qoreSignChainId?: string;
}

/** Built-in testnet deployment (contracts/deployments/testnet.l2.json). Override with L2_ROLLUP_ADDRESS. */
export const L2_DEPLOYMENTS: Partial<Record<QoreNetwork["name"], L2Deployment>> = {
  // v2: also accepts QoreX (QoreSign) signatures. v1 (raw signatures only, where the first
  // testnet run happened) was 0x733F3D2f021A6e1f75f6D2c694d015e9cAE36429; see docs/l2.md.
  testnet: {
    rollup: "0x2652dc813cB5A86c2FC3c3606D4b8bC024212d35",
    fromBlock: 11110868,
    challengeWindow: 600,
    minBond: "1000000000000000000",
    deployTx: "0x71b42928e5691f795c90034a6b5bb3d0f73db3e3d1a1382ce0a6d98937b2b123",
    qoreSignChainId: "qorechain-diana",
  },
};

export const L2_ENV = { rollup: "L2_ROLLUP_ADDRESS", sequencerUrl: "L2_SEQUENCER_URL" } as const;
/** Where a locally run sequencer answers (`pnpm rollup l2 serve`). */
export const DEFAULT_SEQUENCER_URL = "http://127.0.0.1:8790";

/** The rollup address for a network: env override, else the built-in deployment. */
export function l2RollupAddress(net: QoreNetwork, env: NodeJS.ProcessEnv = process.env): Address | undefined {
  const v = env[L2_ENV.rollup]?.trim();
  if (v) return getAddress(v);
  return L2_DEPLOYMENTS[net.name]?.rollup;
}

export const agentRollupAbi = parseAbi([
  "function deposit(address account) payable",
  "function depositCount() view returns (uint256)",
  "function deposits(uint256) view returns (address account, uint128 amount, uint64 at)",
  "function registerSequencer(bytes pubkey, bytes possession) payable",
  "function unbond(bytes32 sequencerId)",
  "function sequencers(bytes32) view returns (address owner, uint128 bond, uint64 lastFinalAt, bool slashed)",
  "function submitBatch(bytes data, bytes sequencerPubkey, bytes signature) returns (uint256 index)",
  "function batchCount() view returns (uint256)",
  "function getBatch(uint256 index) view returns ((bytes32 prevStateRoot, bytes32 stateRoot, bytes32 dataHash, bytes32 withdrawalsRoot, bytes32 sequencer, uint64 postedAt, uint64 finalAt, uint64 postedBlock, uint64 depositsFrom, uint64 depositsTo, uint32 opCount, uint32 withdrawalCount, uint8 status))",
  "function isFinal(uint256 index) view returns (bool)",
  "function tip() view returns (uint256)",
  "function nextDeposit() view returns (uint256)",
  "function challengeWindow() view returns (uint256)",
  "function minBond() view returns (uint256)",
  "function qoreSignChainId() view returns (string)",
  "function qoreSignMessage(bytes message) view returns (bytes)",
  "function claimed(uint256, uint256) view returns (bool)",
  "function totalDeposited() view returns (uint256)",
  "function totalClaimed() view returns (uint256)",
  "function slashedKept() view returns (uint256)",
  "function challenge(uint256 index, bytes data, uint256 opIndex, (uint256 a, uint256 b, uint256 bitmap, bytes32[] siblings)[] witnesses)",
  "function claim(uint256 batchIndex, uint256 withdrawalIndex, address account, address recipient, uint256 amount, uint256 nonce, bytes32[] proof)",
  "event Deposited(uint256 indexed index, address indexed from, address indexed account, uint256 amount)",
  "event SequencerRegistered(bytes32 indexed sequencerId, address indexed owner, uint256 bond)",
  "event BatchSubmitted(uint256 indexed index, bytes32 indexed sequencerId, bytes32 prevStateRoot, bytes32 stateRoot, bytes32 dataHash, bytes32 withdrawalsRoot, uint32 opCount, uint64 depositsTo, uint64 finalAt)",
  "event BatchRejected(uint256 indexed index, uint256 indexed challengedIndex)",
  "event ChallengeUpheld(uint256 indexed index, uint256 opIndex, address indexed challenger, uint8 reason, uint256 reward, uint256 kept)",
  "event Claimed(uint256 indexed batchIndex, uint256 indexed withdrawalIndex, address indexed recipient, uint256 amount)",
  "error NotFinal()",
  "error AlreadyClaimed()",
  "error BadWithdrawalProof()",
  "error NoFraud()",
  "error WindowClosed()",
  "error NotChallengeable()",
  "error WrongData()",
  "error BadWitness(uint256 leaf)",
  "error MissingWitness()",
  "error BadOpIndex()",
  "error BadSequencerSignature()",
  "error NotBonded()",
  "error SequencerSlashed()",
  "error DepositOutOfOrder(uint256 expected, uint256 got)",
  "error MalformedBatch(uint256 offset)",
  "error EmptyBatch()",
  "error ZeroAmount()",
  "error BondTooSmall()",
  "error BadProofOfPossession()",
  "error NotSequencerOwner()",
  "error StillChallengeable()",
  "error UnknownBatch()",
  "error TransferFailed()",
  "error AmountTooLarge()",
]);

// ------------------------------------------------------------------ signing

const toBytes = (h: Hex) => hexToBytes(h);
const hex = (b: Uint8Array): Hex => bytesToHex(b);

/**
 * How an account signs: "raw" (the message itself, what @qorechain/sdk's pqcSign makes) or
 * "qoresign" (QoreX's signArbitrary: "qorechain-msg-v1|<chainId>|" + message, needs
 * d.cosmosChainId). AgentRollup and the sequencer accept both.
 */
export type SignatureForm = "raw" | "qoresign";

function authBytes(d: RollupDomain, message: Hex, form: SignatureForm): Uint8Array {
  if (form === "raw") return toBytes(message);
  if (!d.cosmosChainId) throw new Error("the QoreSign form needs the domain's cosmosChainId");
  return toBytes(qoreSignBytes(d.cosmosChainId, message));
}

export function signVoucher(acc: Pick<UnifiedAccount, "evm" | "pqc">, d: RollupDomain, payee: Address, cumulative: bigint, form: SignatureForm = "raw"): Hex {
  return hex(pqcSign(acc.pqc.secretKey, authBytes(d, voucherMessage(d, getAddress(acc.evm), payee, cumulative), form)));
}

export function signWithdrawal(acc: Pick<UnifiedAccount, "evm" | "pqc">, d: RollupDomain, recipient: Address, amount: bigint, nonce: bigint, form: SignatureForm = "raw"): Hex {
  return hex(pqcSign(acc.pqc.secretKey, authBytes(d, withdrawMessage(d, getAddress(acc.evm), recipient, amount, nonce), form)));
}

/** ML-DSA-87 verification of `sig` over `message` with a raw public key. */
export function verifyMlDsa(publicKey: Uint8Array, message: Hex, sig: Hex): boolean {
  try {
    return pqcVerify(publicKey, toBytes(message), toBytes(sig));
  } catch {
    return false;
  }
}

/** A payer or account authorization, raw or in the QoreSign form: exactly AgentRollup._signedBy's signature rule. */
export function verifyAuthorization(publicKey: Uint8Array, message: Hex, sig: Hex, cosmosChainId?: string): boolean {
  if (verifyMlDsa(publicKey, message, sig)) return true;
  return Boolean(cosmosChainId) && verifyMlDsa(publicKey, qoreSignBytes(cosmosChainId!, message), sig);
}

/** A sequencer receipt's id: keccak256 over its own message minus the id. */
export function receiptTxId(d: RollupDomain, r: { payer: Address; payee: Address; amount: bigint; cumulative: bigint; memo: string; sequencedAt: number }): Hex {
  return keccak256(paymentReceiptMessage(d, { ...r, txId: `0x${"00".repeat(32)}` }));
}

export function signPaymentReceipt(sequencer: { publicKey: Uint8Array; secretKey: Uint8Array }, d: RollupDomain, r: Omit<L2Receipt, "signature" | "sequencer" | "status">): L2Receipt {
  const msg = paymentReceiptMessage(d, {
    txId: r.txId,
    payer: r.payer,
    payee: r.payee,
    amount: BigInt(r.amountWei),
    cumulative: BigInt(r.cumulativeWei ?? "0"),
    memo: r.memo,
    sequencedAt: r.sequencedAt,
  });
  return {
    ...r,
    status: "sequenced",
    rollup: d.rollup,
    chainId: d.chainId,
    sequencer: keccak256(sequencer.publicKey),
    signature: hex(pqcSign(sequencer.secretKey, toBytes(msg))),
  };
}

/** Check a receipt's ML-DSA-87 signature against the sequencer's public key (whose keccak256 must be `r.sequencer`). */
export function verifyPaymentReceipt(r: L2Receipt, sequencerPublicKey: Uint8Array, d: RollupDomain): { ok: true } | { ok: false; reason: string } {
  if (!r.signature || !r.sequencer) return { ok: false, reason: "receipt is not signed" };
  if (keccak256(sequencerPublicKey).toLowerCase() !== r.sequencer.toLowerCase()) return { ok: false, reason: "receipt names another sequencer" };
  if (r.rollup && r.rollup.toLowerCase() !== d.rollup.toLowerCase()) return { ok: false, reason: "receipt is for another rollup" };
  if (r.chainId !== undefined && r.chainId !== d.chainId) return { ok: false, reason: "receipt is for another chain" };
  let amount: bigint;
  let cumulative: bigint;
  try {
    amount = BigInt(r.amountWei);
    cumulative = BigInt(r.cumulativeWei ?? "0");
  } catch {
    return { ok: false, reason: "receipt amounts are not integers" };
  }
  const fields = { payer: getAddress(r.payer), payee: getAddress(r.payee), amount, cumulative, memo: r.memo, sequencedAt: r.sequencedAt };
  if (receiptTxId(d, fields) !== r.txId) return { ok: false, reason: "receipt id does not match its fields" };
  const msg = paymentReceiptMessage(d, { ...fields, txId: r.txId });
  return verifyMlDsa(sequencerPublicKey, msg, r.signature) ? { ok: true } : { ok: false, reason: "bad ML-DSA-87 sequencer signature" };
}

/** A sequencer key derived deterministically from a recovery phrase and a label (no new env lines). */
export function sequencerSeed(mnemonic: string, label: string): Uint8Array {
  return createHash("sha256").update(`qorax:l2-sequencer:v1|${label}|${mnemonic}`).digest();
}

// ------------------------------------------------------------------ L1 transactions

export interface RollupTx {
  txHash: Hex;
  url: string;
  gasUsed: bigint;
  /** gasUsed x effective gas price, wei. */
  feeWei: bigint;
  blockNumber: bigint;
  /** A window was opened first (its native tx hash). */
  windowTx?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Send one AgentRollup transaction from `acc`: simulate, estimate, make sure the account's
 * EVM window admits it, send with the estimate x1.3 (the chain bills at least half the
 * limit) and wait for the receipt.
 */
export async function sendRollupTx(
  net: QoreNetwork,
  acc: UnifiedAccount,
  rollup: Address,
  functionName: string,
  args: readonly unknown[],
  o: { value?: bigint; pub?: PublicClient; gasFloor?: bigint } = {},
): Promise<RollupTx> {
  const chain = evmChain(net);
  const pub = o.pub ?? (createPublicClient({ chain, transport: http(net.evmRpc) }) as PublicClient);
  const account = privateKeyToAccount(acc.privateKey as Hex);
  const call = { address: rollup, abi: agentRollupAbi, functionName, args, account, value: o.value ?? 0n } as unknown as Parameters<PublicClient["simulateContract"]>[0];
  await pub.simulateContract(call);
  let gas = ((await pub.estimateContractGas(call as Parameters<PublicClient["estimateContractGas"]>[0])) * 13n) / 10n;
  if (o.gasFloor && gas < o.gasFloor) gas = o.gasFloor;
  const fees = await pub.estimateFeesPerGas();
  const windowTx = await ensureWindowFor(net, acc, rollup, (o.value ?? 0n) + gas * fees.maxFeePerGas);
  if (windowTx) {
    // The window is a native-lane tx: give it a block before the EVM tx that needs it.
    for (let i = 0; i < 10; i++) {
      await sleep(2000);
      try {
        await pub.estimateContractGas(call as Parameters<PublicClient["estimateContractGas"]>[0]);
        break;
      } catch {
        // not live yet
      }
    }
  }
  const wallet = createWalletClient({ account, chain, transport: http(net.evmRpc) });
  const txHash = await wallet.writeContract({ ...(call as object), gas, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas } as Parameters<typeof wallet.writeContract>[0]);
  const r = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
  const url = txUrl(net, txHash);
  if (r.status !== "success") throw new Error(`reverted on chain: ${url}`);
  return { txHash, url, gasUsed: r.gasUsed, feeWei: r.gasUsed * r.effectiveGasPrice, blockNumber: r.blockNumber, ...(windowTx ? { windowTx } : {}) };
}

// ------------------------------------------------------------------ the client

export interface SequencerInfo {
  rollup: Address;
  chainId: number;
  sequencerId: Hex;
  /** 0x ML-DSA-87 public key. */
  publicKey: Hex;
  challengeWindow: number;
  /** Set when QoreSign-form signatures are accepted. */
  cosmosChainId?: string;
  batch: { intervalMs: number; maxOps: number };
}

export interface L2ClientOptions {
  rollup?: Address;
  sequencerUrl: string;
  fetchImpl?: typeof fetch;
  /**
   * Sign vouchers and withdrawals elsewhere, e.g. in the browser with QoreX signArbitrary(chainId,
   * qor1, messageBytes), returning its ML-DSA-87 part as 0x hex (QoreSign form; the rollup must
   * have qoreSignChainId). Default: the account's own key, raw form.
   */
  sign?: (account: Pick<UnifiedAccount, "evm" | "cosmos">, message: Hex, kind: "voucher" | "withdrawal") => Promise<Hex>;
}

class SequencerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The L2 client: payments and reads through the sequencer API, deposits and claims as L1 transactions. */
export function l2Client(net: QoreNetwork, opts: L2ClientOptions): L2Client & { info(): Promise<SequencerInfo>; domain(): Promise<RollupDomain> } {
  const f = opts.fetchImpl ?? fetch;
  const base = opts.sequencerUrl.replace(/\/+$/, "");
  let info: Promise<SequencerInfo> | undefined;
  // One payment at a time per (payer, payee): each voucher's total builds on the last.
  const lanes = new Map<string, Promise<unknown>>();

  async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
    const res = await f(`${base}${path}`, {
      method: init?.method ?? (init?.body ? "POST" : "GET"),
      headers: init?.body ? { "content-type": "application/json" } : undefined,
      body: init?.body ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = { error: text.slice(0, 200) };
    }
    if (!res.ok) throw new SequencerError(res.status, `sequencer ${path}: ${(json as { error?: string }).error ?? res.status}`);
    return json as T;
  }

  const getInfo = () => (info ??= call<SequencerInfo>("/l2/info").catch((e: unknown) => {
    info = undefined;
    throw e;
  }));
  const domain = async (): Promise<RollupDomain> => {
    const i = await getInfo();
    if (opts.rollup && opts.rollup.toLowerCase() !== i.rollup.toLowerCase()) throw new Error(`the sequencer at ${base} serves rollup ${i.rollup}, not ${opts.rollup}`);
    return { chainId: i.chainId, rollup: getAddress(i.rollup), ...(i.cosmosChainId ? { cosmosChainId: i.cosmosChainId } : {}) };
  };

  async function payOnce(payer: UnifiedAccount, to: Address, amountWei: bigint, memo: string): Promise<L2Receipt> {
    const d = await domain();
    const from = getAddress(payer.evm);
    const { cumulative } = await call<{ cumulative: string }>(`/l2/channel?payer=${from}&payee=${getAddress(to)}`);
    const next = BigInt(cumulative) + amountWei;
    const sig = opts.sign ? await opts.sign(payer, voucherMessage(d, from, getAddress(to), next), "voucher") : signVoucher(payer, d, getAddress(to), next);
    return call<L2Receipt>("/l2/pay", { body: { payer: from, payee: getAddress(to), amountWei: amountWei.toString(), cumulativeWei: next.toString(), memo, sig } });
  }

  return {
    info: getInfo,
    domain,

    async deposit(from, to, amountWei) {
      const rollup = opts.rollup ?? (await domain()).rollup;
      const tx = await sendRollupTx(net, from, rollup, "deposit", [getAddress(to)], { value: amountWei });
      return { txHash: tx.txHash };
    },

    async balance(addr) {
      const b = await call<{ pending: string; finalized: string }>(`/l2/balance/${getAddress(addr)}`);
      return { pending: BigInt(b.pending), finalized: BigInt(b.finalized) };
    },

    async pay(payer, to, amountWei, memo) {
      if (amountWei <= 0n) throw new Error("an L2 payment must be positive");
      const lane = `${payer.evm.toLowerCase()}|${to.toLowerCase()}`;
      const prev = lanes.get(lane) ?? Promise.resolve();
      const run = prev.catch(() => {}).then(async () => {
        try {
          return await payOnce(payer, to, amountWei, memo);
        } catch (e) {
          // Another client moved the channel first: re-read the total and sign again, once.
          if (e instanceof SequencerError && e.status === 409) return payOnce(payer, to, amountWei, memo);
          throw e;
        }
      });
      lanes.set(lane, run);
      try {
        return await run;
      } finally {
        if (lanes.get(lane) === run) lanes.delete(lane);
      }
    },

    async withdraw(from, amountWei, o = {}) {
      const d = await domain();
      const account = getAddress(from.evm);
      const recipient = getAddress(o.recipient ?? from.evm);
      const { nonce } = await call<{ nonce: string }>(`/l2/nonce/${account}`);
      const sig = opts.sign ? await opts.sign(from, withdrawMessage(d, account, recipient, amountWei, BigInt(nonce)), "withdrawal") : signWithdrawal(from, d, recipient, amountWei, BigInt(nonce));
      return call<{ exitId: string; claimableAt: number }>("/l2/withdraw", { body: { account, recipient, amountWei: amountWei.toString(), nonce, sig } });
    },

    async claim(from, exitId) {
      const e = await call<{ batchIndex: number; withdrawalIndex: number; account: Address; recipient: Address; amountWei: string; nonce: string; proof: Hex[]; claimableAt: number; claimed?: boolean }>(
        `/l2/exit/${encodeURIComponent(exitId)}`,
      );
      if (e.claimed) throw new Error(`exit ${exitId} is already paid`);
      const now = Math.floor(Date.now() / 1000);
      if (now < e.claimableAt) throw new Error(`exit ${exitId} is claimable from ${new Date(e.claimableAt * 1000).toISOString()} (in ${e.claimableAt - now} s)`);
      const rollup = opts.rollup ?? (await domain()).rollup;
      const tx = await sendRollupTx(net, from, rollup, "claim", [BigInt(e.batchIndex), BigInt(e.withdrawalIndex), e.account, e.recipient, BigInt(e.amountWei), BigInt(e.nonce), e.proof]);
      return { txHash: tx.txHash };
    },

    batches: (limit = 20) => call<L2Batch[]>(`/l2/batches?limit=${limit}`),
    receipts: (addr, limit = 50) => call<L2Receipt[]>(`/l2/receipts/${getAddress(addr)}?limit=${limit}`),
  };
}
