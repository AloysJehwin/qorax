/**
 * Reading a qledger-v1 inbox back from QoreChain, and checking it against a batch.
 *
 * The chain keeps only commitments of posts; the bytes stay in the transactions that
 * posted them. Commitments are pruned once a finalized batch covers them, so the RDK's
 * `fetchQledgerEntries` (which checks against the chain's stored accumulator) cannot
 * read old batches back. This reader takes the bytes from the transactions and the
 * caller checks them against the batch's own `data_hash` (the inbox range commitment):
 * that works for every batch, old or new, and trusts no node.
 */
import {
  QLEDGER_DEPOSIT_POSTER_PREFIX,
  bytesToHex,
  encodeQledgerDeposit,
  hexToBytes,
  inboxRangeHash,
  qledgerAccumulate,
  type QledgerEntry,
  type RestClient,
} from "@qorechain/rdk";
import { createHash } from "node:crypto";

const POST_TYPE_URL = "/qorechain.rdk.v1.MsgPostRollupData";

type Raw = Record<string, unknown>;

const b64 = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, "base64"));

/** Every MsgPostRollupData payload in a transaction's messages (any nesting depth), by SHA-256. */
export function postedPayloads(messages: unknown): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > 64 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const x of node) walk(x, depth + 1);
      return;
    }
    const rec = node as Raw;
    if (rec["@type"] === POST_TYPE_URL && typeof rec.data === "string") {
      const data = b64(rec.data);
      out.set(createHash("sha256").update(data).digest("hex"), data);
    }
    for (const [k, v] of Object.entries(rec)) if (k !== "@type") walk(v, depth + 1);
  };
  walk(messages, 0);
  return out;
}

function attrs(ev: Raw): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of (ev.attributes as Raw[]) ?? []) out[String(a.key)] = String(a.value ?? "");
  return out;
}

/**
 * Inbox entries `from + 1 .. to` of a rollup, from the chain's transaction index:
 * posts from `rdk_data_posted` events (payload from the transaction body), deposits
 * from `rdk_rollup_deposit` events. Throws when an entry cannot be found.
 */
export async function readEntriesFromChain(rest: RestClient, rollupId: string, from: number, to: number): Promise<QledgerEntry[]> {
  if (to <= from) return [];
  const bySeq = new Map<number, QledgerEntry>();
  const q = (t: string) => `${t}.rollup_id='${rollupId}' AND ${t}.sequence>${from} AND ${t}.sequence<=${to}`;
  for (const tx of await rest.searchTxs(q("rdk_data_posted"))) {
    const height = BigInt(String(tx.height ?? "0"));
    const payloads = postedPayloads(((tx.tx as Raw)?.body as Raw)?.messages);
    for (const ev of (tx.events as Raw[]) ?? []) {
      if (ev.type !== "rdk_data_posted") continue;
      const a = attrs(ev);
      const seq = Number(a.sequence);
      if (a.rollup_id !== rollupId || seq <= from || seq > to) continue;
      const payload = payloads.get((a.data_hash ?? "").replace(/^0x/, "").toLowerCase());
      if (!payload) throw new Error(`post ${seq} of ${rollupId}: payload not found in tx ${String(tx.txhash)}`);
      bySeq.set(seq, { height, poster: a.poster!, payload });
    }
  }
  for (const tx of await rest.searchTxs(q("rdk_rollup_deposit"))) {
    const height = BigInt(String(tx.height ?? "0"));
    for (const ev of (tx.events as Raw[]) ?? []) {
      if (ev.type !== "rdk_rollup_deposit") continue;
      const a = attrs(ev);
      const seq = Number(a.sequence);
      if (a.rollup_id !== rollupId || seq <= from || seq > to) continue;
      const amount = BigInt((a.amount ?? "0").replace(/uqor$/, ""));
      bySeq.set(seq, {
        height,
        poster: QLEDGER_DEPOSIT_POSTER_PREFIX + a.depositor,
        payload: encodeQledgerDeposit(hexToBytes(a.account!), amount),
      });
    }
  }
  const out: QledgerEntry[] = [];
  for (let s = from + 1; s <= to; s++) {
    const e = bySeq.get(s);
    if (!e) throw new Error(`inbox entry ${s} of ${rollupId} is not in the node's transaction index`);
    out.push(e);
  }
  return out;
}

/** The inbox accumulator after `entries` and the range commitment from `from` to `from + entries.length`. */
export function rangeCommitment(
  chainId: string,
  rollupId: string,
  from: number,
  accFrom: Uint8Array,
  entries: QledgerEntry[],
): { accTo: Uint8Array; dataHash: Uint8Array } {
  const accTo = qledgerAccumulate({ chainId, rollupId, from, accFrom, entries });
  const dataHash = inboxRangeHash({ chainId, rollupId, from, to: from + entries.length, accFrom, accTo });
  return { accTo, dataHash };
}

/** Whether `entries` are exactly what a batch committed to (its `data_hash`). */
export function entriesMatchBatch(
  chainId: string,
  rollupId: string,
  accFrom: Uint8Array,
  entries: QledgerEntry[],
  batch: { inboxStart: number; inboxEnd: number; dataHash: string },
): { ok: boolean; accTo: Uint8Array } {
  if (entries.length !== batch.inboxEnd - batch.inboxStart) return { ok: false, accTo: accFrom };
  const { accTo, dataHash } = rangeCommitment(chainId, rollupId, batch.inboxStart, accFrom, entries);
  return { ok: bytesToHex(dataHash) === batch.dataHash.replace(/^0x/, "").toLowerCase(), accTo };
}
