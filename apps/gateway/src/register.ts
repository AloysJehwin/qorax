/** Register the gateway account's ML-DSA-87 key on chain (once). TaskEscrow reads it to verify receipts. */
import { resolve } from "node:path";
import { GATEWAY_ENV, accountFromEnv, loadEnv, qoreNetwork, registerPqcKey, txUrl } from "@qorax/core";

loadEnv(resolve(import.meta.dirname, "../.env"));
const net = qoreNetwork();
const acc = await accountFromEnv(GATEWAY_ENV);
console.log(`gateway account ${acc.evm}  (${acc.cosmos})`);
const res = await registerPqcKey(net, acc);
if (!res) console.log("ML-DSA-87 key already registered; nothing to do.");
else {
  console.log(res.code === 0 ? `registered  ${txUrl(net, res.transactionHash)}` : `REFUSED ${res.code}: ${res.rawLog}`);
  if (res.code !== 0) process.exitCode = 1;
}
