import {
  deriveUnifiedAccount,
  isValidRecoveryCode,
  unifiedAccountFromSeed,
  validateMnemonic,
  type UnifiedAccount,
} from "@qorechain/sdk";

export type { UnifiedAccount };

/** What signing an ML-DSA-87 message needs: the qor1 address and the PQC key pair. */
export type MessageSigner = Pick<UnifiedAccount, "cosmos" | "pqc">;

/**
 * The canonical form QoreChain derives keys from: lowercase words, single spaces.
 * Throws (without echoing the phrase) when it is not a valid BIP-39 mnemonic.
 */
export function canonicalMnemonic(raw: string): string {
  const m = raw
    .trim()
    .replace(/^(["'])(.*)\1$/s, "$2")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
  if (!validateMnemonic(m)) {
    throw new Error("The mnemonic is not a valid BIP-39 phrase: check the words, their spelling and their order.");
  }
  return m;
}

/** Which env variables hold an account's secrets. */
export interface AccountEnvNames {
  mnemonic: string;
  privateKey?: string;
  recoveryCode?: string;
}

/** The owner (deployer) account: root .env, the same names QoreChain's examples use. */
export const OWNER_ENV: AccountEnvNames = {
  mnemonic: "QORE_MNEMONIC",
  privateKey: "PRIVATE_KEY",
  recoveryCode: "QORE_PQC_RECOVERY_CODE",
};
/** The agent's own account (apps/agent/.env). */
export const AGENT_ENV: AccountEnvNames = { mnemonic: "AGENT_MNEMONIC" };
/** The gateway's own account (apps/gateway/.env): signs usage receipts. */
export const GATEWAY_ENV: AccountEnvNames = { mnemonic: "GATEWAY_MNEMONIC" };

/**
 * Derive an account from env: from the mnemonic (EVM path m/44'/60'/0'/0/0, ML-DSA-87
 * key from the same phrase), or else from a private key plus a QRC1 recovery code.
 */
export async function accountFromEnv(names: AccountEnvNames, env: NodeJS.ProcessEnv = process.env): Promise<UnifiedAccount> {
  const mnemonic = env[names.mnemonic]?.trim();
  if (mnemonic) return deriveUnifiedAccount(canonicalMnemonic(mnemonic), 0);

  const key = names.privateKey ? env[names.privateKey]?.trim() : undefined;
  const code = names.recoveryCode ? env[names.recoveryCode]?.trim() : undefined;
  if (key && code) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${names.privateKey} must be 0x followed by 64 hex characters`);
    if (!isValidRecoveryCode(code)) throw new Error(`${names.recoveryCode} is not a valid QRC1 recovery code`);
    return unifiedAccountFromSeed(Uint8Array.from(Buffer.from(key.slice(2), "hex")), { recoveryCode: code });
  }
  const alt = names.privateKey ? `, or ${names.privateKey} together with ${names.recoveryCode},` : "";
  throw new Error(`Set ${names.mnemonic}${alt} in your .env file.`);
}
