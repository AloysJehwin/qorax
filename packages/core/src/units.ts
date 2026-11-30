/** 1 QOR = 1,000,000 uqor on the native lane; 1 QOR = 10^18 wei on the EVM lane. */
export const UQOR_PER_QOR = 1_000_000n;
export const WEI_PER_UQOR = 1_000_000_000_000n;

/** "1.5" -> 1500000n uqor. At most 6 decimals. */
export function qorToUqor(qor: string): bigint {
  if (!/^\d+(\.\d{1,6})?$/.test(qor.trim())) throw new Error(`amount in QOR with at most 6 decimals, e.g. 1 or 0.5 (got "${qor}")`);
  const [i = "0", f = ""] = qor.trim().split(".");
  return BigInt(i) * UQOR_PER_QOR + BigInt((f + "000000").slice(0, 6));
}

export const uqorToWei = (uqor: bigint): bigint => uqor * WEI_PER_UQOR;

export function formatUqor(uqor: bigint | string): string {
  const v = BigInt(uqor);
  const whole = v / UQOR_PER_QOR;
  const frac = (v % UQOR_PER_QOR).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} QOR`;
}
