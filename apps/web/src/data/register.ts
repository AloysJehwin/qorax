/**
 * Wires the Guardian and L2 sources to the owner's backend once, at console start
 * (Console.tsx). Endpoints that are not deployed yet answer 404 and the screens say
 * "backend not reachable" until they appear; polling picks them up without a reload.
 */
import { CONTROL_URL, accessCode } from "../api.ts";
import { backend } from "./backend.ts";
import { guardianApi, guardianSourcesFrom, l2Api, l2SourceFrom } from "./guardianApi.ts";
import { registerGuardianSources, registerL2Source } from "./sources.ts";

const b = backend({ base: CONTROL_URL, accessCode: () => accessCode.get() });
export const guardian = guardianApi(b);
export const l2 = l2Api(b);

/** Accounts whose L2 receipts and exits the explorer shows: the agent, the gateway (provider), and the connected wallet. */
const followed = new Map<string, string>();
export function followL2Account(role: string, address: string | undefined | null): void {
  if (address && /^0x[0-9a-fA-F]{40}$/.test(address)) followed.set(role, address);
  else followed.delete(role);
}
export const followedL2Accounts = (): Record<string, string> => Object.fromEntries(followed);

let done = false;
export function registerBackendSources(): void {
  if (done) return;
  done = true;
  registerGuardianSources(guardianSourcesFrom(guardian));
  registerL2Source(l2SourceFrom(l2, () => [...followed.values()]));
}
