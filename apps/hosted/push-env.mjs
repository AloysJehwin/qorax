/**
 * Copy the hosted backend's settings from the local env files into the linked Vercel
 * project (production), as sensitive variables. Values go from file to the Vercel CLI's
 * stdin and are never printed; only variable names are.
 *
 *   node apps/hosted/push-env.mjs
 *
 * The console's access code is generated once and kept in apps/hosted/.access-code
 * (git-ignored), so you can share it with judges.
 *
 * Provider keys: when apps/gateway/.env has VAULT_SEALED and VAULT_KEY (pnpm vault init),
 * the sealed vault is pushed instead of UPSTREAM_API_KEY, TAVILY_API_KEY and ANTHROPIC_API_KEY.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function readEnv(file) {
  const out = {};
  for (const line of readFileSync(resolve(root, file), "utf8").split("\n")) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

const owner = readEnv(".env");
const gateway = readEnv("apps/gateway/.env");
const agent = readEnv("apps/agent/.env");

const codeFile = resolve(root, "apps/hosted/.access-code");
if (!existsSync(codeFile)) writeFileSync(codeFile, `${randomBytes(9).toString("base64url")}\n`, { mode: 0o600 });
const accessCode = readFileSync(codeFile, "utf8").trim();

// Provider keys: the sealed vault (pnpm vault init / migrate) when there is one, so Vercel
// stores only QoreSeal ciphertext plus the seal key; otherwise the raw keys, as before.
// VAULT_SEALED goes up as base64 of the file, without its public keys (not needed to open it).
function sealedVault() {
  const ref = gateway.VAULT_SEALED;
  if (!ref || !gateway.VAULT_KEY) return undefined;
  const path = resolve(root, "apps/gateway", ref);
  const text = existsSync(path) ? readFileSync(path, "utf8") : Buffer.from(ref, "base64").toString("utf8");
  const file = JSON.parse(text);
  if (file.format !== "qorax-vault/v1") throw new Error("VAULT_SEALED in apps/gateway/.env is not a qorax vault");
  delete file.recipient;
  return Buffer.from(JSON.stringify(file)).toString("base64");
}
const vault = sealedVault();
const providerKeys = vault
  ? { VAULT_SEALED: vault, VAULT_KEY: gateway.VAULT_KEY }
  : {
      UPSTREAM_API_KEY: gateway.UPSTREAM_API_KEY,
      TAVILY_API_KEY: gateway.TAVILY_API_KEY,
      ...(gateway.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: gateway.ANTHROPIC_API_KEY } : {}),
    };

const vars = {
  // secrets
  QORE_MNEMONIC: owner.QORE_MNEMONIC,
  GATEWAY_MNEMONIC: gateway.GATEWAY_MNEMONIC,
  ...providerKeys,
  AGENT_MNEMONIC: agent.AGENT_MNEMONIC,
  AGENT_ED25519_KEY: agent.AGENT_ED25519_KEY,
  CONTROL_ACCESS_CODE: accessCode,
  // settings
  QORE_NETWORK: "testnet",
  ESCROW_ADDRESS: owner.ESCROW_ADDRESS,
  PROVIDER_ADDRESS: owner.PROVIDER_ADDRESS,
  CONTROL_ALLOWED_ORIGINS: "https://qorax-navy.vercel.app",
  // Use the pnpm version in package.json#packageManager.
  ENABLE_EXPERIMENTAL_COREPACK: "1",
  // Sealed delivery (optional): on when DELIVERABLE_REGISTRY_ADDRESS is set.
  ...Object.fromEntries(
    ["DELIVERABLE_REGISTRY_ADDRESS", "DELIVERABLE_DATA_ADDRESS", "AGENT_REGISTRY_ADDRESS", "OWNER_MLKEM_PUBLIC_KEY"]
      .map((k) => [k, owner[k] ?? agent[k]])
      .filter(([, v]) => v),
  ),
  // Agent team (optional): require on-chain task grants; a prepared Vercel Sandbox snapshot
  // or image for data.analyze, so a run does not spend its time installing libraries.
  ...Object.fromEntries(
    ["REQUIRE_POLICY_GRANT", "QORAX_VERCEL_SANDBOX_SNAPSHOT", "QORAX_VERCEL_SANDBOX_IMAGE"].map((k) => [k, gateway[k]]).filter(([, v]) => v),
  ),
};

const missing = Object.entries(vars).filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error(`Missing in the local env files: ${missing.join(", ")}`);
  process.exit(1);
}

for (const [name, value] of Object.entries(vars)) {
  const r = spawnSync("npx", ["-y", "vercel@68.0.0", "env", "add", name, "production", "--sensitive", "--force"], {
    cwd: root,
    input: value,
    encoding: "utf8",
  });
  console.log(`${r.status === 0 ? "set   " : "FAILED"} ${name}`);
  if (r.status !== 0) console.error((r.stderr || r.stdout).split("\n").filter((l) => !l.includes(value)).slice(-3).join("\n"));
}
console.log(`\nAccess code saved in apps/hosted/.access-code`);
if (vault) {
  console.log(
    "Provider keys went up sealed (VAULT_SEALED + VAULT_KEY). If the project still has the raw ones, remove them:\n" +
      "  npx -y vercel@68.0.0 env rm UPSTREAM_API_KEY production\n  npx -y vercel@68.0.0 env rm TAVILY_API_KEY production\n  npx -y vercel@68.0.0 env rm ANTHROPIC_API_KEY production",
  );
} else {
  console.log("Provider keys went up raw: seal them with pnpm vault init && pnpm vault migrate, then run this again.");
}
