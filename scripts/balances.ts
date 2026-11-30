/** balances: addresses and test-QOR balances of every Qorax account (prints no secrets). */
import { deriveNativeAccount } from "@qorechain/sdk";
import { AGENT_ENV, GATEWAY_ENV, OWNER_ENV, accountFromEnv, canonicalMnemonic, formatUqor, loadEnv, qoreNetwork, readEnvValue } from "@qorax/core";
loadEnv(".env");
const net = qoreNetwork();
const bal = async (a: string) => {
  const r = await fetch(`${net.rest}/cosmos/bank/v1beta1/balances/${a}`);
  const b = (await r.json()) as { balances?: { denom: string; amount: string }[] };
  return formatUqor(b.balances?.find((x) => x.denom === "uqor")?.amount ?? "0");
};
const owner = await accountFromEnv(OWNER_ENV);
const native = await deriveNativeAccount(canonicalMnemonic(process.env.QORE_MNEMONIC ?? ""));
const gw = await accountFromEnv(GATEWAY_ENV, { GATEWAY_MNEMONIC: readEnvValue("apps/gateway/.env", "GATEWAY_MNEMONIC") });
const ag = await accountFromEnv(AGENT_ENV, { AGENT_MNEMONIC: readEnvValue("apps/agent/.env", "AGENT_MNEMONIC") });
console.log(`owner (coin 60)        ${owner.cosmos}  ${await bal(owner.cosmos)}`);
console.log(`QoreX Account 1 (118)  ${native.address}  ${await bal(native.address)}`);
console.log(`gateway                ${gw.cosmos}  ${await bal(gw.cosmos)}`);
console.log(`agent                  ${ag.cosmos}  ${await bal(ag.cosmos)}`);
