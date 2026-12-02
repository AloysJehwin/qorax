/**
 * Run the QoreAgent L2 sequencer inside another process (the control API, the hosted
 * function) and mount its HTTP API there. Opt-in: L2_SEQUENCER=on, because a running
 * sequencer signs L1 batch transactions with the owner's account.
 *
 *   L2_SEQUENCER=on            run the sequencer here
 *   L2_BATCH_INTERVAL_MS       post every this many ms while payments are pending (default 60000; 0 = only on flush)
 *   L2_BATCH_MAX_OPS           most operations per batch (default 64)
 *   L2_POST_ON_REQUEST=1       post a batch before answering each payment (stateless hosts)
 *   L2_ADMIN_TOKEN             required in x-l2-admin for POST /l2/flush
 *   L2_SEQUENCER_KEY_LABEL     which derived key to sequence with (default "honest")
 *
 * The sequencer key is derived from the owner's phrase (sequencerSeed), so no new secret
 * is needed; it must be bonded first (`pnpm rollup l2 register`).
 */
import { generatePqcKeypair } from "@qorechain/sdk";
import { keccak256, type Hex } from "viem";
import { L2_DEPLOYMENTS, canonicalMnemonic, l2RollupAddress, sequencerSeed, type L2Receipt, type QoreNetwork, type UnifiedAccount } from "@qorax/core";
import { ContractL1 } from "./agent-l1.ts";
import { l2Handler } from "./l2-api.ts";
import { L2Sequencer } from "./l2-sequencer.ts";

export interface MountedL2 {
  seq: L2Sequencer;
  handler: (req: Request) => Promise<Response | undefined>;
  /** For an in-process gateway: the sequencer key to accept, and receipts without HTTP. */
  gateway: { sequencer(): Promise<{ id: Hex; publicKey: Uint8Array }>; fetchReceipt(txId: Hex): Promise<L2Receipt | undefined> };
}

const num = (v: string | undefined, d: number) => (v && /^\d+$/.test(v.trim()) ? Number(v) : d);

export function l2SequencerFromEnv(o: { net: QoreNetwork; owner: UnifiedAccount; env?: NodeJS.ProcessEnv; log?: (s: string) => void }): MountedL2 | undefined {
  const env = o.env ?? process.env;
  if (!/^(on|1|true)$/i.test(env.L2_SEQUENCER?.trim() ?? "")) return undefined;
  const rollup = l2RollupAddress(o.net, env);
  const phrase = env.QORE_MNEMONIC?.trim();
  if (!rollup || !phrase) return undefined;
  const key = generatePqcKeypair(sequencerSeed(canonicalMnemonic(phrase), env.L2_SEQUENCER_KEY_LABEL?.trim() || "honest"));
  const builtIn = L2_DEPLOYMENTS[o.net.name];
  const qoreSignChainId = builtIn && builtIn.rollup.toLowerCase() === rollup.toLowerCase() ? builtIn.qoreSignChainId : env.L2_QORESIGN_CHAIN_ID?.trim() || undefined;
  const l1 = new ContractL1(o.net, rollup, { qoreSignChainId });
  const intervalMs = num(env.L2_BATCH_INTERVAL_MS, 60_000);
  const maxOps = num(env.L2_BATCH_MAX_OPS, 64);
  const seq = new L2Sequencer({ reader: l1, writer: l1.writer(o.owner, o.log), key, intervalMs, maxOps, log: o.log });
  seq.start();
  const handler = l2Handler(seq, {
    postOnRequest: /^(1|on|true)$/i.test(env.L2_POST_ON_REQUEST?.trim() ?? ""),
    adminToken: env.L2_ADMIN_TOKEN?.trim() || undefined,
    info: { intervalMs, maxOps },
  });
  const id = keccak256(key.publicKey);
  return {
    seq,
    handler,
    gateway: { sequencer: async () => ({ id, publicKey: key.publicKey }), fetchReceipt: (txId) => seq.receipt(txId) },
  };
}
