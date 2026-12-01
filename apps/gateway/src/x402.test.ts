import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";
import { deriveUnifiedAccount, generateMnemonic, pqcVerify, type UnifiedAccount } from "@qorechain/sdk";
import { getAddress, hexToBytes, keccak256, type Address, type Hex } from "viem";
import {
  X402Error,
  X402_RECEIPT_DOMAIN,
  decodeX402Header,
  decodePaymentResponse,
  qoreNetwork,
  receiptMessage,
  signX402Payment,
  x402Fetch,
  type PaymentRequired,
  type PaymentResponse,
  type X402Event,
} from "@qorax/core";
import { createGateway } from "./app.ts";
import type { X402ChainReader } from "./x402.ts";

const CHAIN = "qorechain-diana";
const PAY_TO: Address = getAddress("0x00000000000000000000000000000000000000aa");
const PRICE = 250_000_000_000_000_000n; // docs.outline: 0.25 QOR in wei
const NOW = Math.floor(Date.now() / 1000);
const net = qoreNetwork({ QORE_NETWORK: "testnet" } as NodeJS.ProcessEnv);

interface FakeTx {
  from: Address;
  to: Address | null;
  value: bigint;
  input: Hex;
  status: "success" | "reverted";
  blockNumber: bigint;
  timestamp: bigint;
}

class FakeChain implements X402ChainReader {
  head = 100n;
  readonly txs = new Map<string, FakeTx>();
  add(t: Partial<FakeTx> & { from: Address }): Hex {
    const hash = `0x${randomBytes(32).toString("hex")}` as Hex;
    this.txs.set(hash, { to: PAY_TO, value: PRICE, input: "0x", status: "success", blockNumber: this.head - 1n, timestamp: BigInt(NOW - 10), ...t });
    return hash;
  }
  async getTransaction(h: Hex) {
    const t = this.txs.get(h);
    return t ? { from: t.from, to: t.to, value: t.value, input: t.input } : null;
  }
  async getTransactionReceipt(h: Hex) {
    const t = this.txs.get(h);
    return t ? { status: t.status, blockNumber: t.blockNumber } : null;
  }
  async getBlockNumber() {
    return this.head;
  }
  async getBlockTimestamp(n: bigint) {
    return [...this.txs.values()].find((t) => t.blockNumber === n)?.timestamp ?? BigInt(NOW);
  }
}

let payer: UnifiedAccount;
let stranger: UnifiedAccount;
let unregistered: UnifiedAccount;
let gatewayAcc: UnifiedAccount;
const keys = new Map<string, Uint8Array>();

before(async () => {
  const accs = await Promise.all([0, 1, 2, 3].map(() => deriveUnifiedAccount(generateMnemonic(256), 0)));
  [payer, stranger, unregistered, gatewayAcc] = [accs[0]!, accs[1]!, accs[2]!, accs[3]!];
  for (const a of [payer, stranger, gatewayAcc]) keys.set(a.cosmos, a.pqc.publicKey);
});

function gateway(chain: FakeChain, opts: { upstreamApiKey?: string; payTo?: Address | null; x402?: boolean } = {}) {
  return createGateway({
    chainId: CHAIN,
    evmChainId: 9800,
    signer: gatewayAcc,
    publicKeyOf: async (a) => keys.get(a),
    upstreamApiKey: "upstreamApiKey" in opts ? opts.upstreamApiKey : "demo_0123456789abcdef0123456789abcdef",
    ...(opts.x402 === false ? {} : { x402: { payTo: opts.payTo === null ? undefined : PAY_TO, chain, minConfirmations: 2, maxPaymentAgeSeconds: 900 } }),
  });
}

const BODY = JSON.stringify({ findings: ["Acme Pro is $12/month"] });
const call = (app: ReturnType<typeof gateway>["app"], header?: string, body = BODY, cap = "docs.outline") =>
  app.request(`/x402/${cap}`, { method: "POST", headers: { "content-type": "application/json", ...(header ? { "x-payment": header } : {}) }, body });

/** Sign a payment the way x402Fetch does, with overrides for the attacks. */
function pay(txHash: Hex, o: { signer?: UnifiedAccount; resource?: string; amount?: bigint; body?: string; payTo?: Address; ttl?: number } = {}) {
  return signX402Payment(
    o.signer ?? payer,
    CHAIN,
    { resource: o.resource ?? "/x402/docs.outline", payTo: o.payTo ?? PAY_TO, network: CHAIN, scheme: "qorechain-exact" },
    { txHash, amountWei: o.amount ?? PRICE },
    o.body ?? BODY,
    o.ttl,
  ).header;
}

async function refusal(res: Response): Promise<string> {
  assert.equal(res.status, 402);
  const b = (await res.json()) as PaymentRequired;
  assert.equal(b.x402Version, 1);
  return b.error ?? "";
}

describe("x402 server: qorechain-exact", () => {
  it("answers an unpaid request with 402 and the payment requirements", async () => {
    const { app } = gateway(new FakeChain());
    const res = await call(app);
    assert.equal(res.status, 402);
    const b = (await res.json()) as PaymentRequired;
    assert.equal(b.accepts.length, 1);
    const r = b.accepts[0]!;
    assert.deepEqual(
      { scheme: r.scheme, network: r.network, maxAmountRequired: r.maxAmountRequired, resource: r.resource, payTo: r.payTo, asset: r.asset, mimeType: r.mimeType },
      { scheme: "qorechain-exact", network: CHAIN, maxAmountRequired: PRICE.toString(), resource: "/x402/docs.outline", payTo: PAY_TO, asset: "native", mimeType: "application/json" },
    );
    assert.ok(r.description && r.maxTimeoutSeconds > 0);
    assert.equal(r.extra.evmChainId, 9800);
    assert.equal(r.extra.minConfirmations, 2);
  });

  it("serves a paid call, answers X-PAYMENT-RESPONSE and an ML-DSA-87 receipt bound to the payment", async () => {
    const chain = new FakeChain();
    const { app, audit } = gateway(chain);
    const tx = chain.add({ from: payer.evm as Address });
    const res = await call(app, pay(tx));
    assert.equal(res.status, 200);
    const pr = decodePaymentResponse(res)!;
    assert.deepEqual(pr, { success: true, transaction: tx, network: CHAIN, payer: payer.evm as Address } satisfies PaymentResponse);
    const body = (await res.json()) as { result: { slides: unknown[] }; receipt: { taskId: Hex; receiptId: Hex; provider: Address; amountWei: string; resultHash: Hex; signature: Hex } };
    assert.equal(body.result.slides.length, 3);
    const r = body.receipt;
    assert.equal(r.receiptId, tx);
    assert.equal(r.taskId, keccak256(tx));
    assert.equal(r.amountWei, PRICE.toString());
    const msg = receiptMessage(9800, X402_RECEIPT_DOMAIN, { ...r, amountWei: BigInt(r.amountWei) });
    assert.ok(pqcVerify(gatewayAcc.pqc.publicKey, msg, hexToBytes(r.signature)), "receipt signed by the gateway's ML-DSA-87 key");
    assert.ok(audit.recent().some((e) => e.kind === "payment"));
  });

  it("refuses a replay of the same header, and the same transaction under a fresh envelope", async () => {
    const chain = new FakeChain();
    const { app } = gateway(chain);
    const tx = chain.add({ from: payer.evm as Address });
    const header = pay(tx);
    assert.equal((await call(app, header)).status, 200);
    assert.match(await refusal(await call(app, header)), /replayed nonce/);
    assert.match(await refusal(await call(app, pay(tx))), /payment already used/);
  });

  it("checks the transaction on chain: recipient, value, success, plain transfer, confirmations, age, existence", async () => {
    const chain = new FakeChain();
    const { app } = gateway(chain);
    const from = payer.evm as Address;
    const cases: Array<[Partial<FakeTx>, RegExp]> = [
      [{ to: "0x00000000000000000000000000000000000000bb" }, /another address/],
      [{ value: PRICE - 1n }, /below the price/],
      [{ status: "reverted" }, /reverted/],
      [{ input: "0xa9059cbb" }, /not a plain native transfer/],
      [{ blockNumber: chain.head }, /1 of 2 confirmations/],
      [{ blockNumber: chain.head - 50n, timestamp: BigInt(NOW - 3600) }, /older than 900/],
    ];
    for (const [t, why] of cases) assert.match(await refusal(await call(app, pay(chain.add({ from, ...t })))), why);
    const missing = `0x${"ab".repeat(32)}` as Hex;
    assert.match(await refusal(await call(app, pay(missing))), /not found/);
  });

  it("binds the payment to its signer, resource, recipient, amount and request body", async () => {
    const chain = new FakeChain();
    const { app } = gateway(chain);
    const tx = () => chain.add({ from: payer.evm as Address });
    // Someone else's transaction, signed by a registered stranger.
    assert.match(await refusal(await call(app, pay(tx(), { signer: stranger }))), /someone other than the envelope's signer/);
    // A key that was never registered on chain.
    assert.match(await refusal(await call(app, pay(chain.add({ from: unregistered.evm as Address }), { signer: unregistered }))), /no ML-DSA-87 key registered/);
    assert.match(await refusal(await call(app, pay(tx(), { resource: "/x402/research.competitors" }))), /envelope is for/);
    assert.match(await refusal(await call(app, pay(tx(), { payTo: "0x00000000000000000000000000000000000000bb" }))), /pays someone else/);
    assert.match(await refusal(await call(app, pay(tx(), { amount: PRICE - 1n }))), /below the price/);
    // The payment was signed for one body; an attacker swaps the input.
    assert.match(await refusal(await call(app, pay(tx()), JSON.stringify({ findings: ["other"] }))), /not the one the payment was signed for/);
    assert.match(await refusal(await call(app, "bm90IGpzb24=")), /not base64 JSON|unsupported/);
  });

  it("leaves the payment unspent when the capability fails, so it can be retried", async () => {
    const chain = new FakeChain();
    const { app } = gateway(chain, { upstreamApiKey: undefined });
    const tx = chain.add({ from: payer.evm as Address });
    const first = await call(app, pay(tx));
    assert.equal(first.status, 502);
    assert.match(((await first.json()) as { payment: string }).payment, /unspent/);
    assert.equal((await call(app, pay(tx))).status, 502, "not 'already used'");
  });

  it("sells only capabilities marked for x402, and only when configured", async () => {
    const chain = new FakeChain();
    assert.equal((await call(gateway(chain).app, undefined, "{}", "model.claude")).status, 404);
    assert.equal((await call(gateway(chain).app, undefined, "{}", "nope")).status, 404);
    assert.equal((await call(gateway(chain, { x402: false }).app)).status, 404);
    assert.equal((await call(gateway(chain, { payTo: null }).app)).status, 503);
    assert.equal((await call(gateway(chain).app, undefined, "[1]")).status, 400);
  });
});

describe("x402 client: x402Fetch against the gateway", () => {
  it("pays on 402, signs the envelope, retries until confirmed and returns the paid answer", async () => {
    const chain = new FakeChain();
    const { app } = gateway(chain);
    const events: X402Event[] = [];
    let paid = 0;
    const res = await x402Fetch(
      "http://gateway.test/x402/docs.outline",
      { method: "POST", headers: { "content-type": "application/json" }, body: BODY },
      {
        net,
        account: payer,
        maxAmountWei: 10n ** 18n,
        fetchImpl: ((u: string | URL | Request, i?: RequestInit) => app.request(String(u), i)) as typeof fetch,
        // Stands in for the on-chain transfer: mined in the head block (1 confirmation of 2).
        pay: async (req) => {
          paid++;
          assert.equal(req.payTo, PAY_TO);
          return chain.add({ from: payer.evm as Address, blockNumber: chain.head });
        },
        onEvent: (e) => {
          events.push(e);
          if (e.type === "retry") chain.head++; // the next block arrives
        },
        retryDelayMs: 1,
      },
    );
    assert.equal(res.status, 200);
    assert.equal(paid, 1);
    assert.deepEqual(events.map((e) => e.type), ["required", "paid", "sent", "retry", "sent"]);
    assert.equal(decodePaymentResponse(res)!.payer, payer.evm);
    const sent = events.find((e) => e.type === "sent")!;
    assert.equal(decodeX402Header<{ scheme: string }>((sent as { header: string }).header).scheme, "qorechain-exact");
  });

  it("refuses to pay more than the payer's limit, before paying", async () => {
    const { app } = gateway(new FakeChain());
    await assert.rejects(
      x402Fetch("http://gateway.test/x402/docs.outline", { method: "POST", body: BODY }, {
        net,
        account: payer,
        maxAmountWei: PRICE - 1n,
        fetchImpl: ((u: string | URL | Request, i?: RequestInit) => app.request(String(u), i)) as typeof fetch,
        pay: async () => assert.fail("must not pay"),
      }),
      X402Error,
    );
  });
});
