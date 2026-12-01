/**
 * x402-anchor: anchor the gateway's x402 usage receipts in ReceiptRegistry, paid by the owner.
 *
 *   pnpm x402:anchor [--gateway <url>] [--dry-run]
 *
 * Calls paid over x402 settle outside TaskEscrow, so the gateway keeps a salted commitment
 * to each signed receipt. This command fetches the pending ones as one batch the gateway
 * signed with its ML-DSA-87 key (GET /v1/x402/receipts/batch), checks that signature off
 * chain against the gateway's key on chain, then relays it with ReceiptRegistry.anchorBatch
 * from the owner account, inside a one-transaction window limited to ReceiptRegistry. The
 * contract checks the gateway's signature again with pqcVerify. The gateway's own account,
 * which holds little QOR, pays nothing.
 *
 * (The hosted function does the same at POST /api/x402/anchor, behind the access code.)
 */
import { resolve } from "node:path";
import {
  OWNER_ENV,
  accountFromEnv,
  assertTestnet,
  loadEnv,
  openWindow,
  qorToUqor,
  qoreNetwork,
  receiptRegistryAbi,
  registryClient,
  relayReceiptBatch,
  txUrl,
  verifyReceiptBatch,
  windowStatus,
  type SignedReceiptBatch,
} from "@qorax/core";
import { getAddress } from "viem";

loadEnv(resolve(".env"));
const net = qoreNetwork();
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main(): Promise<void> {
  assertTestnet(net);
  const gateway = (flag("--gateway") ?? process.env.GATEWAY_URL?.trim() ?? "http://localhost:8787").replace(/\/+$/, "");
  const res = await fetch(`${gateway}/v1/x402/receipts/batch`, { signal: AbortSignal.timeout(10_000) });
  const body = (await res.json()) as { ok?: boolean; reason?: string; batch?: SignedReceiptBatch | null };
  if (!res.ok || !body.ok) throw new Error(`the gateway did not give a batch: ${body.reason ?? `HTTP ${res.status}`}`);
  const b = body.batch;
  if (!b) {
    console.log("nothing to anchor: the gateway has no pending x402 receipts");
    return;
  }
  const reg = registryClient(net);
  if (getAddress(b.receiptRegistry) !== reg.addresses.receiptRegistry) throw new Error(`the batch is for ReceiptRegistry ${b.receiptRegistry}, not ${reg.addresses.receiptRegistry}`);
  console.log(`batch    ${b.receiptIds.length} receipt(s), root ${b.root}, signed by ${b.signer}`);

  // Refuse to pay for a transaction the contract would reject: check the signature against the key on chain.
  const key = await reg.pqcKeyOf(b.signer);
  if (!key.registered || !key.proven) throw new Error(`${b.signer} has no proven ML-DSA-87 key on chain`);
  if (!verifyReceiptBatch(b, key.pubkey)) throw new Error("the batch signature does not verify under the signer's on-chain ML-DSA-87 key");
  const id = await reg.identityOf(b.signer);
  console.log(`signer   ML-DSA-87 signature verified off chain against its on-chain key${id ? `; AgentRegistry agent #${id.agentId} (${id.qorAddress})` : ""}`);

  const owner = await accountFromEnv(OWNER_ENV);
  const call = { address: reg.addresses.receiptRegistry, abi: receiptRegistryAbi, functionName: "anchorBatch", args: [b.signer, b.receiptIds, b.commitments, b.signature] } as const;
  const refusal = await reg.simulate(getAddress(owner.evm), call);
  if (refusal) throw new Error(`ReceiptRegistry would refuse the batch: ${refusal}`);
  if (args.includes("--dry-run")) {
    console.log("dry run: the batch simulates cleanly; nothing sent");
    return;
  }
  const w = await openWindow(net, owner, { blocks: 300, maxTxs: 1, perTxGas: 1_500_000n, allowedTargets: [reg.addresses.receiptRegistry], maxValueUqor: qorToUqor("0.5") });
  if (w.code !== 0) throw new Error(`the chain refused the owner's window: ${w.rawLog}`);
  console.log(`window   owner, ReceiptRegistry only, 1 tx  ${txUrl(net, w.transactionHash)}`);
  for (let i = 0; i < 20; i++) {
    const s = await windowStatus(net, owner.cosmos);
    if (s.live) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  const tx = await relayReceiptBatch(reg, owner, b);
  console.log(`anchored ${b.receiptIds.length} receipt(s)  gas ${tx.gasUsed}  ${tx.url}`);
  for (const [i, rid] of b.receiptIds.entries()) {
    const ok = await reg.verifyReceiptCommitment(rid, b.commitments[i]!);
    const a = await reg.getReceiptAnchor(rid);
    console.log(`  ${rid}  verifyCommitment ${ok ? "true" : "FALSE"}  signer ${a?.signer ?? "?"}`);
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
