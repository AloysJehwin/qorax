/**
 * L2 withdrawals signed in the user's own QoreX wallet (AgentRollup v2, docs/l2.md §5).
 *
 * The rollup accepts a withdrawal whose ML-DSA-87 signature verifies over
 *   "qorechain-msg-v1|" + qoreSignChainId + "|" + withdrawMessage
 * which is exactly what QoreX's `signArbitrary(chainId, qor1, messageBytes)` signs. So the
 * browser builds the message (the same bytes as `withdrawMessage` in packages/core/src/l2-codec.ts:
 * abi.encodePacked("Qorax:l2withdraw:v1", chainId, rollup, account, recipient, uint128 amount,
 * uint64 nonce)), QoreX signs it, and the sequencer (`POST /l2/withdraw`) checks it with the
 * contract's own rule before batching. Anyone can relay the claim; the user's wallet does.
 *
 * Pure apart from the injected calls: tested in l2Withdraw.test.ts.
 */

export interface WithdrawDomain {
  /** EVM chain id (9800). */
  chainId: number;
  rollup: string;
}

const enc = new TextEncoder();

function uintBytes(v: bigint, size: number): Uint8Array {
  if (v < 0n || v >= 1n << BigInt(size * 8)) throw new Error(`value out of range for uint${size * 8}`);
  const out = new Uint8Array(size);
  let x = v;
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (h.length % 2 || /[^0-9a-fA-F]/.test(h)) throw new Error("not hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export const bytesToHex = (b: Uint8Array): string => `0x${[...b].map((x) => x.toString(16).padStart(2, "0")).join("")}`;

function addressBytes(a: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`not a 0x address: ${a}`);
  return hexToBytes(a);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** The withdrawal message the account signs: byte for byte `withdrawMessage` of l2-codec.ts. */
export function withdrawMessageBytes(d: WithdrawDomain, account: string, recipient: string, amountWei: bigint, nonce: bigint): Uint8Array {
  return concat([
    enc.encode("Qorax:l2withdraw:v1"),
    uintBytes(BigInt(d.chainId), 32),
    addressBytes(d.rollup),
    addressBytes(account),
    addressBytes(recipient),
    uintBytes(amountWei, 16),
    uintBytes(nonce, 8),
  ]);
}

function base64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * The ML-DSA-87 half of what QoreX's signArbitrary returned, as 0x hex. QoreSign returns
 * `{ classical, pq: { algorithmId, signature: base64 } }`; a bare hex or base64 string, or
 * bytes, are accepted too. Throws when there is no post-quantum signature.
 */
export function pqSignatureHex(raw: unknown): string {
  const fromString = (s: string): string => {
    if (/^0x[0-9a-fA-F]+$/.test(s)) return s.toLowerCase();
    return bytesToHex(base64ToBytes(s));
  };
  if (typeof raw === "string") return fromString(raw);
  if (raw instanceof Uint8Array) return bytesToHex(raw);
  const pq = (raw as { pq?: { signature?: unknown } } | null)?.pq?.signature;
  if (typeof pq === "string") return fromString(pq);
  if (pq instanceof Uint8Array) return bytesToHex(pq);
  throw new Error("QoreX returned no ML-DSA-87 signature (only a classical one). The rollup needs the post-quantum half.");
}

export interface WithdrawDeps {
  info(): Promise<{ rollup: string; chainId: number; cosmosChainId?: string }>;
  nonce(address: string): Promise<{ nonce: string }>;
  withdraw(body: { account: string; recipient: string; amountWei: string; nonce: string; sig: string }): Promise<{ exitId: string; claimableAt: number; batchIndex?: number }>;
  /** QoreX: signArbitrary(chainId, qor1, bytes); returns what QoreX returns. */
  signBytes(chainId: string, signer: string, data: Uint8Array): Promise<unknown>;
}

/** Withdraw `amountWei` of the account's L2 balance to `recipient`, signed in QoreX. */
export async function withdrawWithQorex(
  deps: WithdrawDeps,
  a: { account: { evm: string; qor: string }; recipient: string; amountWei: bigint },
): Promise<{ exitId: string; claimableAt: number; batchIndex?: number; nonce: string }> {
  if (a.amountWei <= 0n) throw new Error("The amount must be above 0.");
  const info = await deps.info();
  if (!info.cosmosChainId) throw new Error("This rollup accepts only raw ML-DSA-87 signatures (v1); QoreX can sign withdrawals for AgentRollup v2 only.");
  const { nonce } = await deps.nonce(a.account.evm);
  const msg = withdrawMessageBytes({ chainId: info.chainId, rollup: info.rollup }, a.account.evm, a.recipient, a.amountWei, BigInt(nonce));
  const sig = pqSignatureHex(await deps.signBytes(info.cosmosChainId, a.account.qor, msg));
  const r = await deps.withdraw({ account: a.account.evm, recipient: a.recipient, amountWei: a.amountWei.toString(), nonce, sig });
  return { ...r, nonce };
}
