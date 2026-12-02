/**
 * The two spellings of one QoreChain account, converted locally (no network): the EVM 0x
 * form and the bech32 qor1 form of the same 20 bytes. A coin-60 (Ethereum) account in QoreX
 * has the same 0x address as MetaMask for the same phrase.
 */

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk;
}

const hrpExpand = (hrp: string) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

function convertBits(data: number[], from: number, to: number, pad: boolean): number[] | undefined {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    if (value < 0 || value >> from) return undefined;
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits) out.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || (acc << (to - bits)) & maxv) return undefined;
  return out;
}

export function bech32Encode(hrp: string, bytes: Uint8Array): string {
  const data = convertBits([...bytes], 8, 5, true)!;
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...checksum].map((d) => CHARSET[d]).join("")}`;
}

export function bech32Decode(s: string): { hrp: string; bytes: Uint8Array } | undefined {
  if (s.length > 90 || (s !== s.toLowerCase() && s !== s.toUpperCase())) return undefined;
  const str = s.toLowerCase();
  const pos = str.lastIndexOf("1");
  if (pos < 1 || pos + 7 > str.length) return undefined;
  const hrp = str.slice(0, pos);
  const data: number[] = [];
  for (const c of str.slice(pos + 1)) {
    const d = CHARSET.indexOf(c);
    if (d === -1) return undefined;
    data.push(d);
  }
  if (polymod([...hrpExpand(hrp), ...data]) !== 1) return undefined;
  const bytes = convertBits(data.slice(0, -6), 5, 8, false);
  return bytes ? { hrp, bytes: Uint8Array.from(bytes) } : undefined;
}

export const isEvmAddress = (a: string): boolean => /^0x[0-9a-fA-F]{40}$/.test(a);

export function isQorAddress(a: string): boolean {
  const d = bech32Decode(a);
  return Boolean(d && d.hrp === "qor" && d.bytes.length === 20);
}

/** 0x… → qor1… (throws on a malformed address). */
export function toQor(evm: string): string {
  if (!isEvmAddress(evm)) throw new Error(`not a 0x address: ${evm}`);
  const bytes = Uint8Array.from(evm.slice(2).match(/../g)!.map((h) => parseInt(h, 16)));
  return bech32Encode("qor", bytes);
}

/** qor1… → 0x… in lowercase (throws on a malformed address). Display it with checksum-free lowercase or as given by the wallet. */
export function toEvm(qor: string): string {
  const d = bech32Decode(qor);
  if (!d || d.hrp !== "qor" || d.bytes.length !== 20) throw new Error(`not a qor1 account address: ${qor}`);
  return `0x${[...d.bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Both spellings of an address given in either. */
export function bothSpellings(a: string): { evm: string; qor: string } | undefined {
  try {
    if (isEvmAddress(a)) return { evm: a, qor: toQor(a) };
    if (isQorAddress(a)) return { evm: toEvm(a), qor: a };
  } catch {
    // malformed
  }
  return undefined;
}

export const sameAddress = (a?: string, b?: string): boolean => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

export const shortAddr = (s: string, n = 4): string => (s.length > 2 * n + 6 ? `${s.slice(0, s.startsWith("qor1") ? n + 4 : n + 2)}…${s.slice(-n)}` : s);

/** "1.5" → 1500000000000000000n (18 decimals). Throws on anything else. */
export function parseUnits18(v: string, decimals = 18): bigint {
  const s = v.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error("enter an amount like 1 or 0.5");
  const [i = "0", f = ""] = s.split(".");
  if (f.length > decimals) throw new Error(`at most ${decimals} decimals`);
  return BigInt(i) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/** 1500000000000000000n → "1.5" (at most `digits` decimals). */
export function formatUnits18(v: bigint | string | null | undefined, digits = 4, decimals = 18): string {
  if (v === null || v === undefined) return "-";
  const n = BigInt(v);
  const neg = n < 0n;
  const a = neg ? -n : n;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  const frac = (a % base).toString().padStart(decimals, "0").slice(0, digits).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}
