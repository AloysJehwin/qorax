/**
 * derive-key: fill PRIVATE_KEY in .env from the dev wallet's recovery phrase.
 *
 *   pnpm derive-key            read QORE_MNEMONIC from .env, write PRIVATE_KEY
 *   pnpm derive-key --force    replace a PRIVATE_KEY that belongs to another account
 *   pnpm derive-key --env <file>   use another env file
 *
 * QoreX has no "export private key" button; the key is derived from the phrase on the
 * EVM path m/44'/60'/0'/0/0, the first "Ethereum account (coin 60)" in QoreX. The key
 * is never printed: only the addresses, so you can check them against QoreX.
 */
import { resolve } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { deriveUnifiedAccount } from "@qorechain/sdk";
import { canonicalMnemonic, readEnvValue, setEnvValue } from "@qorax/core";

const args = process.argv.slice(2);
const force = args.includes("--force");
const envIdx = args.indexOf("--env");
const envPath = resolve(envIdx >= 0 && args[envIdx + 1] ? args[envIdx + 1]! : ".env");

async function main(): Promise<void> {
  const raw = readEnvValue(envPath, "QORE_MNEMONIC");
  if (!raw) {
    console.error(`QORE_MNEMONIC is empty in ${envPath}.`);
    console.error("In the QoreX extension: Reveal recovery phrase, then type the 24 words after QORE_MNEMONIC= in .env.");
    process.exitCode = 1;
    return;
  }
  const acc = await deriveUnifiedAccount(canonicalMnemonic(raw), 0);

  // Cross-check the SDK's derivation with viem's before writing anything.
  const evm = privateKeyToAccount(acc.privateKey as `0x${string}`).address;
  if (evm.toLowerCase() !== acc.evm.toLowerCase()) throw new Error("derivation mismatch between @qorechain/sdk and viem; nothing written");

  const existing = readEnvValue(envPath, "PRIVATE_KEY");
  if (existing && existing.toLowerCase() === acc.privateKey.toLowerCase()) {
    console.log("PRIVATE_KEY already matches this phrase; nothing to do.");
  } else if (existing && /^0x[0-9a-fA-F]{64}$/.test(existing) && !/^0x0{64}$/.test(existing) && !force) {
    console.error("PRIVATE_KEY is already set to a key of ANOTHER account. Re-run with --force to replace it.");
    process.exitCode = 1;
    return;
  } else {
    setEnvValue(envPath, "PRIVATE_KEY", acc.privateKey);
    console.log(`PRIVATE_KEY written to ${envPath} (permissions 600).`);
  }
  console.log("");
  console.log(`EVM address   ${acc.evm}`);
  console.log(`qor1 address  ${acc.cosmos}`);
  console.log("");
  console.log("Check: QoreX → Your accounts → your Ethereum account (coin 60) must show the same 0x address.");
  console.log("Fund that address at https://dashboard.qorechain.io/faucet, then run: pnpm wallet register");
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
