/**
 * A deliberately DISHONEST test sequencer, for the watchtower demo and tests. It takes the
 * honest state after the latest live batch and posts a batch the contract will reject on
 * challenge:
 *
 * - "forged-voucher": a voucher moving `amount` from a victim to the cheat's own address,
 *   signed with the cheat's key instead of the victim's (a theft attempt). The roots are
 *   computed as if it were valid, so only re-executing the signature check (pqcVerify on
 *   chain) catches it.
 * - "wrong-root": a valid-looking deposit replay whose published root credits extra funds.
 *
 * It signs the batch with its own bonded test key, so the bond it loses is its own.
 */
import { pqcSign, type PqcKeypair } from "@qorechain/sdk";
import { bytesToHex, getAddress, hexToBytes, keccak256, type Address, type Hex } from "viem";
import { L2State, batchMessage, decodeBatch, encodeBatch, stepOf, voucherMessage, type L2Deposit, type L2Op, type StepContext } from "@qorax/core";
import type { AgentRollupReader, AgentRollupWriter } from "./agent-l1.ts";
import type { TxRef } from "./l1.ts";

export interface CheatResult {
  index: number;
  tx: TxRef;
  kind: "forged-voucher" | "wrong-root";
  victim: Address;
  thief: Address;
  amount: bigint;
  data: Hex;
}

/** The state after the live batches, replayed from L1 calldata without checking signatures (the cheat does not care). */
async function liveState(reader: AgentRollupReader): Promise<{ state: L2State; deposits: L2Deposit[] }> {
  const [count, depCount] = await Promise.all([reader.batchCount(), reader.depositCount()]);
  const deposits: L2Deposit[] = [];
  for (let i = 0; i < depCount; i++) deposits.push(await reader.deposit(i));
  const ctx: StepContext = { domain: reader.domain, deposit: (i) => deposits[Number(i)], verify: async () => true };
  const state = new L2State();
  for (let i = 0; i < count; i++) {
    const b = await reader.batch(i);
    if (b.status === "rejected") continue;
    for (const op of decodeBatch((await reader.batchData(i)).data)) await state.apply(stepOf(op), ctx);
  }
  return { state, deposits };
}

export async function postCheatBatch(
  reader: AgentRollupReader,
  writer: AgentRollupWriter,
  key: PqcKeypair,
  o: { kind?: CheatResult["kind"]; victim: Address; thief: Address; amount: bigint },
): Promise<CheatResult> {
  const kind = o.kind ?? "forged-voucher";
  const { state, deposits } = await liveState(reader);
  const victim = getAddress(o.victim);
  const thief = getAddress(o.thief);
  const lying: StepContext = { domain: reader.domain, deposit: (i) => deposits[Number(i)], verify: async () => true };
  let op: L2Op;
  if (kind === "forged-voucher") {
    const cumulative = state.channel(victim, thief) + o.amount;
    // Signed by the cheat's own key: the victim never authorized it.
    const sig = bytesToHex(pqcSign(key.secretKey, hexToBytes(voucherMessage(reader.domain, victim, thief, cumulative))));
    const step = { kind: "voucher" as const, payer: victim, payee: thief, cumulative, sig };
    const r = await state.apply(step, lying);
    if (!r.valid) throw new Error(`cannot build the cheat: ${r.reason}`);
    op = { ...step, postRoot: r.root };
  } else {
    // Replay the newest deposit's credit for the thief without a deposit behind it.
    const fake = state.clone();
    await fake.apply({ kind: "deposit", index: 0n }, { ...lying, deposit: () => ({ account: thief, amount: o.amount }) });
    const cumulative = state.channel(victim, thief) + 1n;
    const sig = bytesToHex(pqcSign(key.secretKey, hexToBytes(voucherMessage(reader.domain, victim, thief, cumulative))));
    op = { kind: "voucher", payer: victim, payee: thief, cumulative, sig, postRoot: fake.root() };
  }
  const data = encodeBatch([op]);
  const index = await reader.batchCount();
  const tip = await reader.tip();
  const prev = tip === 0 ? state.root() : (await reader.batch(tip - 1)).stateRoot;
  const batchSig = bytesToHex(pqcSign(key.secretKey, hexToBytes(batchMessage(reader.domain, BigInt(index), prev, keccak256(data)))));
  const tx = await writer.submitBatch(data, bytesToHex(key.publicKey), batchSig);
  return { index, tx, kind, victim, thief, amount: o.amount, data };
}
