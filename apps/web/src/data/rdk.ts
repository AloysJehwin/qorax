/**
 * QoreChain's x/rdk rollup module, read from the public REST API (read-only, CORS-open):
 * every registered rollup and its batches, with real state roots and finality heights.
 * The L2 screen uses it to show live rollups next to the Qorax L2 (registered by agent A).
 */
import { DIANA } from "../ui/chain.ts";
import type { L2Batch, L2Info, L2Source } from "./sources.ts";

interface RdkRollup {
  rollup_id: string;
  creator: string;
  status: string;
  execution_vm?: string;
  da_backend?: string;
  created_height?: string;
  challenge_window_sec?: string;
  sequencing?: string;
}
interface RdkBatch {
  batch_index: string;
  state_root: string;
  prev_state_root: string;
  tx_count: string;
  data_hash: string;
  status: string;
  submitted_at: string;
  finalized_at?: string;
  submitted_time?: string;
  withdrawals_root?: string;
  inbox_start?: string;
  inbox_end?: string;
}

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${DIANA.rest}/qorechain/rdk/v1${path}`, { signal });
  if (!res.ok) throw new Error(`x/rdk HTTP ${res.status}`);
  return (await res.json()) as T;
}

export interface RdkParams {
  defaultChallengeWindowSec: number;
  minStakeQor: number;
  minSubmitterBondQor: number;
  maxRollups: number;
}

export async function rdkParams(): Promise<RdkParams> {
  const { params } = await get<{ params: Record<string, string | number> }>("/params");
  return {
    defaultChallengeWindowSec: Number(params.default_challenge_window),
    minStakeQor: Number(params.min_stake_for_rollup) / 1e6,
    minSubmitterBondQor: Number(params.min_submitter_bond) / 1e6,
    maxRollups: Number(params.max_rollups),
  };
}

const toInfo = (r: RdkRollup): L2Info => ({
  rollupId: r.rollup_id,
  label: r.rollup_id,
  challengeWindowSec: Number(r.challenge_window_sec ?? 3600),
  status: r.status,
  createdHeight: r.created_height ? Number(r.created_height) : undefined,
  creator: r.creator,
  executionVm: r.execution_vm || undefined,
  da: r.da_backend,
});

export async function rdkRollups(): Promise<L2Info[]> {
  const { rollups } = await get<{ rollups: RdkRollup[] }>("/rollups");
  return rollups.map(toInfo).sort((a, b) => (b.createdHeight ?? 0) - (a.createdHeight ?? 0));
}

/** An L2Source over one x/rdk rollup: info and batches are real; receipts etc. are not exposed by x/rdk. */
export function rdkSource(rollupId: string): L2Source {
  return {
    async info() {
      const all = await rdkRollups();
      const r = all.find((x) => x.rollupId === rollupId);
      if (!r) throw new Error(`rollup ${rollupId} is not registered in x/rdk`);
      return r;
    },
    async batches() {
      const { batches } = await get<{ batches: RdkBatch[] }>(`/batches/${encodeURIComponent(rollupId)}`);
      return batches
        .map(
          (b): L2Batch => ({
            index: Number(b.batch_index),
            stateRoot: b.state_root,
            prevStateRoot: b.prev_state_root,
            txCount: Number(b.tx_count),
            dataHash: b.data_hash,
            status: b.status,
            submittedHeight: Number(b.submitted_at),
            submittedTime: b.submitted_time ? Number(b.submitted_time) : undefined,
            finalizedHeight: b.finalized_at && b.finalized_at !== "0" ? Number(b.finalized_at) : undefined,
            withdrawalsRoot: b.withdrawals_root || undefined,
            inbox: b.inbox_start !== undefined && b.inbox_end !== undefined ? [Number(b.inbox_start), Number(b.inbox_end)] : undefined,
          }),
        )
        .sort((a, b) => b.index - a.index);
    },
  };
}
