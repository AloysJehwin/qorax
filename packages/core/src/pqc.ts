import {
  buildRegisterPqcKeyMsg,
  fetchPqcStatus,
  isRegisteredPqcKey,
  pqcStatusPublicKey,
  signProofOfPossession,
  type UnifiedAccount,
} from "@qorechain/sdk";
import type { QoreNetwork } from "./network.ts";
import { broadcastNative, type NativeTxResult } from "./tx.ts";

export type PqcKeyState = "unregistered" | "registered" | "registered-other-key";

/** Whether the account's ML-DSA-87 key is registered on chain, and whether it is this key. */
export async function pqcKeyState(net: QoreNetwork, acc: UnifiedAccount): Promise<PqcKeyState> {
  const st = await fetchPqcStatus({ rest: net.rest, address: acc.cosmos });
  if (!st.registered) return "unregistered";
  return isRegisteredPqcKey(st, acc.pqc.publicKey) === false ? "registered-other-key" : "registered";
}

/** Register the account's ML-DSA-87 key (once). Returns null when it is already registered. */
export async function registerPqcKey(net: QoreNetwork, acc: UnifiedAccount): Promise<NativeTxResult | null> {
  const st = await fetchPqcStatus({ rest: net.rest, address: acc.cosmos });
  if (st.registered) return null;
  const proofOfPossession = signProofOfPossession({ chainId: net.chainId, account: acc.cosmos, keypair: acc.pqc });
  const msg = buildRegisterPqcKeyMsg(acc.cosmos, { pqcKeypair: acc.pqc, proofOfPossession });
  // Registration is the one message the chain accepts signed classically.
  return broadcastNative(net, acc, [msg], { mode: "classical", memo: "qorax: register ML-DSA-87 key" });
}

/**
 * Look up the ML-DSA-87 public key an address registered on chain, with a short cache.
 * This is what makes a signed message "authenticated": the key comes from the chain,
 * not from the message.
 */
export function chainKeyLookup(net: QoreNetwork, ttlMs = 60_000): (address: string) => Promise<Uint8Array | undefined> {
  const cache = new Map<string, { key: Uint8Array | undefined; at: number }>();
  return async (address) => {
    const hit = cache.get(address);
    if (hit && Date.now() - hit.at < ttlMs) return hit.key;
    const st = await fetchPqcStatus({ rest: net.rest, address });
    const key = st.registered ? pqcStatusPublicKey(st) : undefined;
    cache.set(address, { key, at: Date.now() });
    return key;
  };
}
