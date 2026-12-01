/**
 * Where the gateway's provider credentials come from.
 *
 * Preferred: VAULT_SEALED (a path to the sealed vault file, or the file as base64) and
 * VAULT_KEY (the seal key). Fallback, so nothing breaks before migrating: the raw
 * UPSTREAM_API_KEY, TAVILY_API_KEY and ANTHROPIC_API_KEY variables, each loaded into the
 * same vault with its default scope and a startup warning. A raw variable is ignored when
 * the vault already covers its scope.
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { Vault, readVaultSealed } from "@qorax/vault";
import { SAMPLE_PROVIDER_HOST } from "./capabilities.ts";

/** Default name and scope of each credential the gateway knows how to use. */
export interface KnownCredential {
  name: string;
  /** The raw env variable it used to come from. */
  env: string;
  capabilityIds: string[];
  destinations: string[];
}

export const KNOWN_CREDENTIALS: KnownCredential[] = [
  { name: "upstream", env: "UPSTREAM_API_KEY", capabilityIds: ["research.competitors", "docs.outline"], destinations: [SAMPLE_PROVIDER_HOST] },
  { name: "tavily", env: "TAVILY_API_KEY", capabilityIds: ["research.competitors"], destinations: ["api.tavily.com"] },
  { name: "anthropic", env: "ANTHROPIC_API_KEY", capabilityIds: ["model.claude"], destinations: ["api.anthropic.com"] },
];

/** Raw keys loaded from the environment stay valid this long (they have no expiry of their own). */
const RAW_KEY_LIFETIME = 365 * 24 * 3600;

export interface LoadedCredentials {
  vault: Vault;
  /** "vault": everything sealed; "env": raw variables only; "mixed": both; "none": no credentials. */
  source: "vault" | "env" | "mixed" | "none";
  warnings: string[];
}

/**
 * Build the gateway's vault from the environment. `baseDir` resolves a relative
 * VAULT_SEALED path (apps/gateway for the local server).
 */
export function loadCredentials(env: NodeJS.ProcessEnv, baseDir = process.cwd()): LoadedCredentials {
  const warnings: string[] = [];
  const sealedRef = env.VAULT_SEALED?.trim();
  const key = env.VAULT_KEY?.trim();
  if (Boolean(sealedRef) !== Boolean(key)) {
    throw new Error(`${sealedRef ? "VAULT_SEALED is set but VAULT_KEY is not" : "VAULT_KEY is set but VAULT_SEALED is not"}: set both, or neither`);
  }

  let vault = new Vault();
  let sealedCount = 0;
  if (sealedRef && key) {
    const file = readVaultSealed(sealedRef, (p) => {
      const path = isAbsolute(p) ? p : resolve(baseDir, p);
      return /[\r\n{]/.test(p) || p.length > 4096 || !existsSync(path) ? undefined : readFileSync(path, "utf8");
    });
    const opened = Vault.unlock(file, key);
    vault = opened.vault;
    sealedCount = vault.list().length;
    for (const r of opened.refused) warnings.push(`vault: refused ${r}`);
  }

  let rawCount = 0;
  for (const k of KNOWN_CREDENTIALS) {
    const value = env[k.env]?.trim();
    if (!value) continue;
    const covered = k.capabilityIds.every((cap) => k.destinations.every((d) => vault.covers(cap, `https://${d}/`)));
    if (covered) {
      warnings.push(`${k.env} is set but the vault already holds this credential: remove ${k.env} from the environment`);
      continue;
    }
    const now = Math.floor(Date.now() / 1000);
    try {
      vault.add({ name: k.name, version: 1, capabilityIds: k.capabilityIds, destinations: k.destinations, expiresAt: now + RAW_KEY_LIFETIME, createdAt: now }, value, "env");
    } catch (e) {
      warnings.push(`${k.env} ignored: ${(e as Error).message}`);
      continue;
    }
    rawCount++;
    warnings.push(
      `using raw ${k.env} from the environment; seal it into the vault: ` +
        `pnpm vault seal ${k.name} --capabilities ${k.capabilityIds.join(",")} --destinations ${k.destinations.join(",")} --from-env ${k.env}`,
    );
  }

  const source = sealedCount && rawCount ? "mixed" : sealedCount ? "vault" : rawCount ? "env" : "none";
  return { vault, source, warnings };
}
