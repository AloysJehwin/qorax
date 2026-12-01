/**
 * The chain as the source of truth for task state when there is no store: TaskEscrow's
 * `tasks(taskId)` plus its TaskOpened / Charged / TaskClosed events, read in chunks of at
 * most 10,000 blocks walking back from the latest height.
 */
import { createPublicClient, decodeEventLog, encodeEventTopics, formatEther, http, type Address, type Hex } from "viem";
import { evmChain, readEscrowTask, taskEscrowAbi, txUrl, type EscrowTaskState, type QoreNetwork } from "@qorax/core";

export const MAX_CHUNK = 10_000n;

export interface RawLog {
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  transactionHash: Hex;
}

/** The reads this module needs; tests pass a fake chain. */
export interface ChainReader {
  latestBlock(): Promise<bigint>;
  /** eth_getLogs on the escrow; topics[0] may be a list of event signatures. */
  logs(fromBlock: bigint, toBlock: bigint, topics: (Hex | Hex[] | null)[]): Promise<RawLog[]>;
  task(taskId: Hex): Promise<EscrowTaskState | null>;
  receiptSettled(receiptId: Hex): Promise<boolean>;
}

export function viemChainReader(net: QoreNetwork, escrow: Address): ChainReader {
  const pub = createPublicClient({ chain: evmChain(net), transport: http() });
  return {
    latestBlock: () => pub.getBlockNumber(),
    async logs(fromBlock, toBlock, topics) {
      const raw = (await pub.request({
        method: "eth_getLogs",
        params: [{ address: escrow, fromBlock: `0x${fromBlock.toString(16)}`, toBlock: `0x${toBlock.toString(16)}`, topics }],
      })) as { topics: Hex[]; data: Hex; blockNumber: Hex; transactionHash: Hex }[];
      return raw.map((l) => ({ topics: l.topics, data: l.data, blockNumber: BigInt(l.blockNumber), transactionHash: l.transactionHash }));
    },
    task: (taskId) => readEscrowTask(net, escrow, taskId),
    receiptSettled: (receiptId) => pub.readContract({ address: escrow, abi: taskEscrowAbi, functionName: "receiptSettled", args: [receiptId] }),
  };
}

const topic = (eventName: "TaskOpened" | "Charged" | "TaskClosed") => encodeEventTopics({ abi: taskEscrowAbi, eventName })[0] as Hex;
export const TOPICS = { opened: topic("TaskOpened"), charged: topic("Charged"), closed: topic("TaskClosed") };

export interface ScanOptions {
  /** Blocks per eth_getLogs call; capped at 10,000. */
  chunk?: bigint;
  /** How many chunks to walk back at most. */
  maxChunks?: number;
}

export interface Scan {
  fromBlock: string;
  toBlock: string;
  chunks: number;
  /** True when the scan reached the event that ends it (TaskOpened / the receipt). */
  complete: boolean;
}

/**
 * Walk back from the latest block in chunks, collecting logs that match `topics`, until
 * `done(logs)` says the oldest event of interest was found or maxChunks is reached.
 */
export async function scanBack(reader: ChainReader, topics: (Hex | Hex[] | null)[], done: (logs: RawLog[]) => boolean, o: ScanOptions = {}): Promise<{ logs: RawLog[]; scan: Scan }> {
  const chunk = o.chunk && o.chunk > 0n && o.chunk <= MAX_CHUNK ? o.chunk : MAX_CHUNK;
  const maxChunks = o.maxChunks ?? 30;
  const latest = await reader.latestBlock();
  const logs: RawLog[] = [];
  let to = latest;
  let chunks = 0;
  let from = latest;
  while (chunks < maxChunks && to >= 0n) {
    from = to >= chunk - 1n ? to - (chunk - 1n) : 0n;
    logs.push(...(await reader.logs(from, to, topics)));
    chunks++;
    if (done(logs)) return { logs, scan: { fromBlock: from.toString(), toBlock: latest.toString(), chunks, complete: true } };
    if (from === 0n) break;
    to = from - 1n;
  }
  return { logs, scan: { fromBlock: from.toString(), toBlock: latest.toString(), chunks, complete: false } };
}

export interface Charge {
  receiptId: Hex;
  provider: Address;
  amountQor: string;
  resultHash: Hex;
  txHash: Hex;
  url: string;
  block: string;
}

export interface ChainTaskView {
  taskId: Hex;
  state: "not-found" | "open" | "expired" | "closed";
  owner?: Address;
  agent?: Address;
  gateway?: Address;
  /** What the owner deposited (from TaskOpened; or remaining + spent while open). */
  depositedQor?: string;
  spentQor?: string;
  remainingQor?: string;
  perCallQor?: string;
  expiresAt?: string;
  opened?: { txHash: Hex; url: string; block: string };
  closed?: { txHash: Hex; url: string; refundQor: string };
  charges: Charge[];
  scan: Scan;
  source: "chain";
}

const qor = (wei: bigint) => formatEther(wei);

export async function chainTaskStatus(reader: ChainReader, net: QoreNetwork, taskId: Hex, o: ScanOptions & { now?: number } = {}): Promise<ChainTaskView> {
  const state = await reader.task(taskId);
  if (!state) return { taskId, state: "not-found", charges: [], scan: { fromBlock: "0", toBlock: "0", chunks: 0, complete: true }, source: "chain" };

  const { logs, scan } = await scanBack(reader, [[TOPICS.opened, TOPICS.charged, TOPICS.closed], taskId], (ls) => ls.some((l) => l.topics[0] === TOPICS.opened), o);
  const view: ChainTaskView = {
    taskId,
    state: state.closed ? "closed" : state.expiresAt < (o.now ?? Math.floor(Date.now() / 1000)) ? "expired" : "open",
    owner: state.owner,
    agent: state.agent,
    gateway: state.gateway,
    // TaskEscrow's `budget` is what is left; `spent` is what was paid.
    ...(state.closed ? {} : { depositedQor: qor(state.budgetWei + state.spentWei) }),
    spentQor: qor(state.spentWei),
    remainingQor: qor(state.budgetWei),
    perCallQor: qor(state.perCallWei),
    expiresAt: new Date(state.expiresAt * 1000).toISOString(),
    charges: [],
    scan,
    source: "chain",
  };
  for (const l of [...logs].sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : 1))) {
    const ev = decodeEventLog({ abi: taskEscrowAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
    const where = { txHash: l.transactionHash, url: txUrl(net, l.transactionHash), block: l.blockNumber.toString() };
    if (ev.eventName === "TaskOpened") {
      view.opened = where;
      view.depositedQor = qor(ev.args.budget);
    }
    else if (ev.eventName === "TaskClosed") view.closed = { txHash: l.transactionHash, url: where.url, refundQor: qor(ev.args.refund) };
    else if (ev.eventName === "Charged")
      view.charges.push({ receiptId: ev.args.receiptId, provider: ev.args.provider, amountQor: qor(ev.args.amount), resultHash: ev.args.resultHash, ...where });
  }
  return view;
}

export interface ReceiptView {
  receiptId: Hex;
  settled: boolean;
  taskId?: Hex;
  provider?: Address;
  amountQor?: string;
  resultHash?: Hex;
  txHash?: Hex;
  url?: string;
  block?: string;
  /** How the receipt's signature was checked. */
  verification: string;
  scan?: Scan;
}

export async function chainReceipt(reader: ChainReader, net: QoreNetwork, receiptId: Hex, o: ScanOptions = {}): Promise<ReceiptView> {
  const settled = await reader.receiptSettled(receiptId);
  if (!settled) {
    return { receiptId, settled: false, verification: "TaskEscrow has not settled this receipt: it was never charged, or was refused (bad signature, over cap, expired, replay)" };
  }
  const { logs, scan } = await scanBack(reader, [TOPICS.charged, null, receiptId], (ls) => ls.length > 0, o);
  const base: ReceiptView = {
    receiptId,
    settled: true,
    verification:
      "Settled by TaskEscrow.charge, which pays only after the pqcVerify precompile (0x...0a01) accepts the gateway's ML-DSA-87 signature against its key registered on chain (pqcKeyStatus, possession proven), and only once per receipt id.",
    scan,
  };
  const l = logs[0];
  if (!l) return base;
  const ev = decodeEventLog({ abi: taskEscrowAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
  if (ev.eventName !== "Charged") return base;
  return {
    ...base,
    taskId: ev.args.taskId,
    provider: ev.args.provider,
    amountQor: qor(ev.args.amount),
    resultHash: ev.args.resultHash,
    txHash: l.transactionHash,
    url: txUrl(net, l.transactionHash),
    block: l.blockNumber.toString(),
  };
}
