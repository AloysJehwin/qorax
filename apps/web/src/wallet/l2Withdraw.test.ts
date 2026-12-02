import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { withdrawMessage } from "../../../../packages/core/src/l2-codec.ts";
import { bytesToHex, pqSignatureHex, withdrawMessageBytes, withdrawWithQorex, type WithdrawDeps } from "./l2Withdraw.ts";

const ROLLUP = "0x2652dc813cB5A86c2FC3c3606D4b8bC024212d35";
const ACCOUNT = "0xe60e000000000000000000000000000000032d4a";
const RECIPIENT = "0x80e5000000000000000000000000000000f68fab";

describe("L2 withdraw signed in QoreX", () => {
  it("builds exactly the bytes the rollup's withdrawMessage packs", () => {
    const mine = bytesToHex(withdrawMessageBytes({ chainId: 9800, rollup: ROLLUP }, ACCOUNT, RECIPIENT, 50_000_000_000_000_000n, 3n));
    const core = withdrawMessage({ chainId: 9800, rollup: ROLLUP }, ACCOUNT, RECIPIENT, 50_000_000_000_000_000n, 3n);
    assert.equal(mine, core.toLowerCase());
    assert.throws(() => withdrawMessageBytes({ chainId: 9800, rollup: ROLLUP }, ACCOUNT, RECIPIENT, 1n << 128n, 0n), /uint128/);
  });

  it("takes the ML-DSA-87 half of a QoreSign signature (base64) as hex", () => {
    const b64 = Buffer.from([1, 2, 255]).toString("base64");
    assert.equal(pqSignatureHex({ classical: { signature: "x" }, pq: { algorithmId: 3, signature: b64 } }), "0x0102ff");
    assert.equal(pqSignatureHex("0xABCD"), "0xabcd");
    assert.equal(pqSignatureHex(new Uint8Array([9])), "0x09");
    assert.throws(() => pqSignatureHex({ classical: { signature: "x" } }), /no ML-DSA-87/);
  });

  it("reads the nonce, has QoreX sign the message, and posts the withdrawal", async () => {
    const signed: { chainId: string; signer: string; data: Uint8Array }[] = [];
    let posted: Record<string, string> | undefined;
    const deps: WithdrawDeps = {
      info: async () => ({ rollup: ROLLUP, chainId: 9800, cosmosChainId: "qorechain-diana" }),
      nonce: async () => ({ nonce: "2" }),
      signBytes: async (chainId, signer, data) => {
        signed.push({ chainId, signer, data });
        return { pq: { algorithmId: 3, signature: Buffer.from([7, 7]).toString("base64") } };
      },
      withdraw: async (body) => {
        posted = body;
        return { exitId: "4:0", claimableAt: 123, batchIndex: 4 };
      },
    };
    const r = await withdrawWithQorex(deps, { account: { evm: ACCOUNT, qor: "qor1me" }, recipient: RECIPIENT, amountWei: 10n ** 17n });
    assert.equal(r.exitId, "4:0");
    assert.equal(signed[0]!.chainId, "qorechain-diana");
    assert.equal(signed[0]!.signer, "qor1me");
    assert.equal(bytesToHex(signed[0]!.data), withdrawMessage({ chainId: 9800, rollup: ROLLUP }, ACCOUNT, RECIPIENT, 10n ** 17n, 2n).toLowerCase());
    assert.deepEqual(posted, { account: ACCOUNT, recipient: RECIPIENT, amountWei: "100000000000000000", nonce: "2", sig: "0x0707" });
  });

  it("refuses a v1 rollup (raw signatures only) and a zero amount", async () => {
    const deps = { info: async () => ({ rollup: ROLLUP, chainId: 9800 }), nonce: async () => ({ nonce: "0" }), signBytes: async () => "0x", withdraw: async () => ({ exitId: "", claimableAt: 0 }) };
    await assert.rejects(withdrawWithQorex(deps, { account: { evm: ACCOUNT, qor: "q" }, recipient: ACCOUNT, amountWei: 1n }), /v2 only/);
    await assert.rejects(withdrawWithQorex(deps, { account: { evm: ACCOUNT, qor: "q" }, recipient: ACCOUNT, amountWei: 0n }), /above 0/);
  });
});
