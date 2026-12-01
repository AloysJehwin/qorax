/**
 * The two dependencies the agent team needs from a running gateway, built the same way by
 * the local server (server.ts) and the hosted function (apps/hosted/src/context.ts):
 *
 *   - a PolicyManager reader, for on-chain task grants and child agents (policy.ts);
 *   - data.analyze on the isolated runtime: local Docker, or Vercel Sandbox in a Vercel
 *     Function (with the request's OIDC token). Never an unsandboxed fallback.
 */
import { registryAddresses, registryClient, type QoreNetwork } from "@qorax/core";
import { createDataAnalyzeCapability, createSandboxRuntime, type DataAnalyzeCapability } from "@qorax/sandbox";
import type { PolicyReader } from "./policy.ts";

/** PolicyManager on this network (built-in testnet addresses, or the *_ADDRESS overrides); undefined when unknown. */
export function policyReader(net: QoreNetwork, env: NodeJS.ProcessEnv = process.env): PolicyReader | undefined {
  try {
    return registryClient(net, registryAddresses(net, env));
  } catch {
    return undefined;
  }
}

/** data.analyze on whichever isolated backend is available, or a reason why there is none. */
export async function sandboxedDataAnalyze(
  env: NodeJS.ProcessEnv = process.env,
  vercelOidcToken?: () => string | undefined,
): Promise<{ capability?: DataAnalyzeCapability; note: string }> {
  try {
    const runtime = await createSandboxRuntime({ env, ...(vercelOidcToken ? { vercelOidcToken } : {}) });
    return { capability: createDataAnalyzeCapability(runtime), note: `data.analyze: isolated runtime (${runtime.backend.name})` };
  } catch (e) {
    return { note: `data.analyze off: ${e instanceof Error ? e.message : String(e)}` };
  }
}
