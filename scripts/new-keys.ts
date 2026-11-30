/**
 * new-keys: create fresh TESTNET keys for the agent or the gateway.
 *
 *   pnpm keys:agent     writes apps/agent/.env   (agent account + ed25519 spending key)
 *   pnpm keys:gateway   writes apps/gateway/.env (gateway account + demo upstream API key)
 *
 * Each app gets its own env file on purpose: the agent process never loads the
 * gateway's secrets. Existing values are never overwritten. Only addresses are printed.
 */
import { copyFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { deriveUnifiedAccount, generateMnemonic } from "@qorechain/sdk";
import { agentKeyFromHex, newAgentKeyHex, readEnvValue, setEnvValue } from "@qorax/core";

const who = process.argv[2];
if (who !== "agent" && who !== "gateway") {
  console.error("Use: pnpm keys:agent | pnpm keys:gateway");
  process.exit(1);
}
const dir = resolve("apps", who);
const envPath = resolve(dir, ".env");
if (!existsSync(envPath)) copyFileSync(resolve(dir, ".env.example"), envPath);

function ensure(key: string, make: () => string): boolean {
  if (readEnvValue(envPath, key)) return false;
  setEnvValue(envPath, key, make());
  return true;
}

async function main(): Promise<void> {
  const mnemonicKey = who === "agent" ? "AGENT_MNEMONIC" : "GATEWAY_MNEMONIC";
  const created = ensure(mnemonicKey, () => generateMnemonic(256));
  const acc = await deriveUnifiedAccount(readEnvValue(envPath, mnemonicKey)!, 0);
  console.log(`${who} account  ${acc.evm}  (${acc.cosmos})${created ? "  [new]" : "  [kept]"}`);

  if (who === "agent") {
    const newKey = ensure("AGENT_ED25519_KEY", newAgentKeyHex);
    const pub = Buffer.from(agentKeyFromHex(readEnvValue(envPath, "AGENT_ED25519_KEY")!).publicKey).toString("hex");
    console.log(`agent spending key  ed25519 ${pub.slice(0, 16)}...${newKey ? "  [new]" : "  [kept]"}`);
  } else {
    const newKey = ensure("UPSTREAM_API_KEY", () => `demo_${randomBytes(24).toString("hex")}`);
    console.log(`upstream API key    ${newKey ? "generated" : "kept"} (stays in apps/gateway/.env, never shown)`);
  }
  console.log(`\nSaved in ${envPath} (permissions 600). Fund the account with a few test QOR, then register its ML-DSA-87 key.`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
