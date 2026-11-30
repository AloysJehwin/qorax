/**
 * Copy the hosted backend's settings from the local env files into the linked Vercel
 * project (production), as sensitive variables. Values go from file to the Vercel CLI's
 * stdin and are never printed; only variable names are.
 *
 *   node apps/hosted/push-env.mjs
 *
 * The console's access code is generated once and kept in apps/hosted/.access-code
 * (git-ignored), so you can share it with judges.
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

const vars = {
  // secrets
  QORE_MNEMONIC: owner.QORE_MNEMONIC,
  GATEWAY_MNEMONIC: gateway.GATEWAY_MNEMONIC,
  UPSTREAM_API_KEY: gateway.UPSTREAM_API_KEY,
  TAVILY_API_KEY: gateway.TAVILY_API_KEY,
  AGENT_MNEMONIC: agent.AGENT_MNEMONIC,
  AGENT_ED25519_KEY: agent.AGENT_ED25519_KEY,
  CONTROL_ACCESS_CODE: accessCode,
  ...(gateway.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: gateway.ANTHROPIC_API_KEY } : {}),
  // settings
  QORE_NETWORK: "testnet",
  ESCROW_ADDRESS: owner.ESCROW_ADDRESS,
  PROVIDER_ADDRESS: owner.PROVIDER_ADDRESS,
  CONTROL_ALLOWED_ORIGINS: "https://qorax-navy.vercel.app",
  // Use the pnpm version in package.json#packageManager.
  ENABLE_EXPERIMENTAL_COREPACK: "1",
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
