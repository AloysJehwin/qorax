import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { deriveUnifiedAccount, generateMnemonic, generatePqcKeypair, pqcSign, type UnifiedAccount } from "@qorechain/sdk";
import { bytesToHex, getAddress, hexToBytes, keccak256, parseEther, type Address, type Hex } from "viem";
import {
  QORECHAIN_L2,
  decodePaymentResponse,
  decodeX402Header,
  l2Client,
  qoreNetwork,
  sequencerMessage,
  signX402L2Payment,
  x402Fetch,
  type L2PaymentPayload,
  type PaymentRequired,
  type X402Event,
} from "@qorax/core";
import { SimulatedAgentL1 } from "../../rollup/src/agent-l1.ts";
import { l2Handler } from "../../rollup/src/l2-api.ts";
import { L2Sequencer } from "../../rollup/src/l2-sequencer.ts";
import { createGateway } from "./app.ts";
import type { X402ChainReader } from "./x402.ts";
import { receiptFetcher } from "./x402-l2.ts";

const CHAIN = "qorechain-diana";
const PAY_TO: Address = getAddress("0x00000000000000000000000000000000000000aa");
const TICK = parseEther("0.001");
const net = qoreNetwork({ QORE_NETWORK: "testnet" } as NodeJS.ProcessEnv);

/** No L1 payment is ever made in these tests. */
const noChain: X402ChainReader = {
  getTransaction: async () => null,
  getTransactionReceipt: async () => null,
  getBlockNumber: async () => 1n,
  getBlockTimestamp: async () => 0n,
};

let payer: UnifiedAccount;
let poor: UnifiedAccount;
let gatewayAcc: UnifiedAccount;
const keys = new Map<string, Uint8Array>();

before(async () => {
  const accs = await Promise.all([0, 1, 2].map(() => deriveUnifiedAccount(generateMnemonic(256), 0)));
  [payer, poor, gatewayAcc] = [accs[0]!, accs[1]!, accs[2]!];
  for (const a of accs) keys.set(a.cosmos, a.pqc.publicKey);
});

async function setup() {
  const sim = new SimulatedAgentL1({ challengeWindow: 600 });
  for (const a of [payer, poor, gatewayAcc]) sim.setKey(a.evm as Address, bytesToHex(a.pqc.publicKey));
  const owner: Address = "0x00000000000000000000000000000000000000cc";
  const seqKey = generatePqcKeypair(new Uint8Array(32).fill(7));
  const w = sim.writer(owner);
  await w.registerSequencer(bytesToHex(seqKey.publicKey), bytesToHex(pqcSign(seqKey.secretKey, hexToBytes(sequencerMessage(sim.domain, owner, keccak256(seqKey.publicKey))))), parseEther("1"));
  await w.deposit(payer.evm as Address, parseEther("1"));
  const seq = new L2Sequencer({ reader: sim, writer: w, key: seqKey });
  const api = l2Handler(seq);
  const seqFetch = (async (u: string | URL | Request, i?: RequestInit) => (await api(new Request(u as string, i)))!) as typeof fetch;
  const { app, audit } = createGateway({
    chainId: CHAIN,
    evmChainId: 9800,
    signer: gatewayAcc,
    publicKeyOf: async (a) => keys.get(a),
    upstreamApiKey: "demo_0123456789abcdef0123456789abcdef",
    x402: {
      payTo: PAY_TO,
      chain: noChain,
      l2: {
        rollup: sim.domain.rollup,
        sequencerUrl: "http://sequencer.test",
        evmChainId: 9800,
        sequencer: async () => ({ id: seq.id, publicKey: seqKey.publicKey }),
        fetchReceipt: receiptFetcher("http://sequencer.test", seqFetch),
      },
    },
  });
  const client = l2Client(net, { sequencerUrl: "http://sequencer.test", fetchImpl: seqFetch });
  const gwFetch = (async (u: string | URL | Request, i?: RequestInit) => app.request(u as string, i)) as typeof fetch;
  return { sim, seq, app, audit, client, gwFetch, seqKey };
}

const BODY = JSON.stringify({ n: 1 });

describe("x402 over the QoreAgent L2 (qorechain-l2)", () => {
  it("offers both schemes in the 402", async () => {
    const t = await setup();
    const res = await t.app.request("/x402/demo.tick", { method: "POST", headers: { "content-type": "application/json" }, body: BODY });
    assert.equal(res.status, 402);
    const b = (await res.json()) as PaymentRequired;
    assert.deepEqual(b.accepts.map((a) => a.scheme), ["qorechain-exact", QORECHAIN_L2]);
    const l2 = b.accepts[1]!;
    assert.equal(l2.maxAmountRequired, TICK.toString());
    assert.equal(l2.payTo, PAY_TO);
    assert.equal(l2.extra.l2?.sequencerId, t.seq.id);
  });

  it("pays tick after tick over L2 with an instant receipt, and the provider is credited on L2", async () => {
    const t = await setup();
    const events: X402Event[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await x402Fetch("http://gw.test/x402/demo.tick", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ n: i }) }, {
        net,
        account: payer,
        maxAmountWei: TICK,
        fetchImpl: t.gwFetch,
        l2: { client: t.client },
        pay: async () => assert.fail("must not pay on L1"),
        onEvent: (e) => events.push(e),
      });
      assert.equal(res.status, 200, await res.clone().text());
      const pr = decodePaymentResponse(res)!;
      assert.equal(pr.success, true);
      const body = (await res.json()) as { result: { echo: number } };
      assert.equal(body.result.echo, i);
    }
    assert.equal(events.filter((e) => e.type === "paid-l2").length, 12);
    assert.equal((await t.client.balance(PAY_TO)).pending, TICK * 12n);
    const posted = await t.seq.post();
    assert.equal(posted?.payments, 12);
    assert.equal(posted?.ops, 2, "deposit + one voucher for twelve paid calls");
    assert.ok(t.audit.recent().some((e) => /QoreAgent L2/.test(e.message)));
  });

  it("refuses a replayed L2 receipt, a receipt for another payee, and a forged sequencer signature", async () => {
    const t = await setup();
    const req = ((await (await t.app.request("/x402/demo.tick", { method: "POST", body: BODY })).json()) as PaymentRequired).accepts[1]!;
    const receipt = await t.client.pay(payer, PAY_TO, TICK, "x402 /x402/demo.tick");
    const send = (header: string) => t.app.request("/x402/demo.tick", { method: "POST", headers: { "content-type": "application/json", "x-payment": header }, body: BODY });
    const ok = await send(signX402L2Payment(payer, CHAIN, req, receipt, BODY).header);
    assert.equal(ok.status, 200);
    const replay = await send(signX402L2Payment(payer, CHAIN, req, receipt, BODY).header);
    assert.equal(replay.status, 402);
    assert.match(((await replay.json()) as { error: string }).error, /already used/);

    const other = await t.client.pay(payer, "0x00000000000000000000000000000000000000dd", TICK, "elsewhere");
    const wrong = await send(signX402L2Payment(payer, CHAIN, req, other, BODY).header);
    assert.match(((await wrong.json()) as { error: string }).error, /another address|envelope|payTo/);

    const fresh = await t.client.pay(payer, PAY_TO, TICK, "x");
    const forged = { ...fresh, amountWei: (TICK * 100n).toString() };
    const bad = await send(signX402L2Payment(payer, CHAIN, req, forged, BODY, 300, { inlineReceipt: true }).header);
    assert.match(((await bad.json()) as { error: string }).error, /L2 receipt/);
    // A receipt id the sequencer never issued.
    const ghost = await send(signX402L2Payment(payer, CHAIN, req, { ...fresh, txId: `0x${"ee".repeat(32)}` }, BODY).header);
    assert.match(((await ghost.json()) as { error: string }).error, /no such L2 payment/);
    // Someone else's receipt cannot be presented by another payer.
    const stolen = await send(signX402L2Payment(poor, CHAIN, req, fresh, BODY).header);
    assert.match(((await stolen.json()) as { error: string }).error, /someone other/);
  });

  it("falls back to L1 when the payer holds no L2 balance", async () => {
    const t = await setup();
    let paidOnL1 = false;
    await x402Fetch("http://gw.test/x402/demo.tick", { method: "POST", body: BODY }, {
      net,
      account: poor,
      maxAmountWei: TICK,
      fetchImpl: t.gwFetch,
      l2: { client: t.client },
      retries: 0,
      pay: async () => {
        paidOnL1 = true;
        return `0x${"11".repeat(32)}` as Hex;
      },
    });
    assert.equal(paidOnL1, true);
  });

  it("a header names its scheme so the gateway routes it", () => {
    const h = signX402L2Payment(payer, CHAIN, { resource: "/x402/demo.tick", payTo: PAY_TO, network: CHAIN }, { txId: `0x${"ab".repeat(32)}`, payer: payer.evm as Address, payee: PAY_TO, amountWei: "1", memo: "", sequencedAt: 0, status: "sequenced" }, BODY).header;
    assert.equal(decodeX402Header<L2PaymentPayload>(h).scheme, QORECHAIN_L2);
  });
});
