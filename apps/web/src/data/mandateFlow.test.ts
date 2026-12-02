import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planMandate, setMandateAction, submitMandate, type MandateInput, type MandateStep, type PreparedAction } from "./mandateFlow.ts";

const AGENT = "0x0885c0b3d5e0e1e3c2f1f2b3e7b1e1a8f1d26219";
const OWNER = "0x1111111111111111111111111111111111111111";
const POOL = "0xA0b6DDF5900D983BcEC923198244c4c46B5a4505";
const VAULT = "0x2222222222222222222222222222222222222222";

const input = (over: Partial<MandateInput> = {}): MandateInput => ({
  draft: {
    pool: POOL,
    maxPerTx: "250",
    maxPerDay: "1000",
    maxSlippageBps: 50,
    cashOut: { kind: "price-below", price: "2400.5" },
    dataBudgetQor: "0.2",
    dataPerCallQor: "0.001",
    maxDataCalls: 200,
    expiryHours: 24,
  },
  owner: OWNER,
  agent: AGENT,
  now: 1_000_000,
  ...over,
});

describe("mandate flow", () => {
  it("plans create, deposits, setMandate and the L2 data budget", () => {
    const s = planMandate(input({ depositQusd: "500" }));
    assert.deepEqual(
      s.map((x) => [x.key, x.status]),
      [
        ["vault", "pending"],
        ["deposit-qUSD", "pending"],
        ["deposit-qETH", "skipped"],
        ["mandate", "pending"],
        ["budget", "pending"],
      ],
    );
    assert.equal(planMandate(input({ vault: VAULT }))[0]!.status, "skipped");
  });

  it("encodes the mandate in base units, the cash-out price at 1e8, the expiry from now", () => {
    const a = setMandateAction(input(), VAULT) as PreparedAction & { mandate: Record<string, unknown>; pools: string[] };
    assert.equal(a.action, "setMandate");
    assert.deepEqual(a.pools, [POOL]);
    assert.equal(a.mandate.executor, AGENT);
    assert.equal(a.mandate.maxTradeQuotePerTx, "250000000000000000000");
    assert.equal(a.mandate.maxTradeQuotePerDay, "1000000000000000000000");
    assert.equal(a.mandate.cashOutBelowPrice, "240050000000");
    assert.equal(a.mandate.dataBudgetWei, "200000000000000000");
    assert.equal(a.mandate.expiresAt, String(1_000_000 + 24 * 3600));
    assert.equal(a.mandate.pair, "ETH/USD");
    const never = setMandateAction(input({ draft: { ...input().draft, cashOut: { kind: "none" } } }), VAULT) as unknown as { mandate: Record<string, unknown> };
    assert.equal(never.mandate.cashOutBelowPrice, "0");
  });

  it("refuses bad caps and a missing pool or agent before anything is signed", () => {
    assert.throws(() => setMandateAction(input({ draft: { ...input().draft, maxPerDay: "10" } }), VAULT), /daily cap/);
    assert.throws(() => setMandateAction(input({ draft: { ...input().draft, pool: "" } }), VAULT), /pool/);
    assert.throws(() => setMandateAction(input({ agent: "" }), VAULT), /agent/);
  });

  it("runs each step through the wallet, finds the new vault, and reports who signed", async () => {
    const ran: PreparedAction[] = [];
    const seen: MandateStep[][] = [];
    let n = 0;
    let vaultReads = 0;
    const r = await submitMandate(input({ depositQusd: "100" }), {
      run: async (a) => {
        ran.push(a);
        return { hashes: a.action === "vaultDeposit" ? [`0xa${++n}`, `0xd${n}`] : [`0x${++n}`], signedBy: "your wallet" };
      },
      findVault: async () => (++vaultReads < 2 ? undefined : VAULT),
      onStep: (s) => seen.push(s),
      sleep: async () => {},
    });
    assert.deepEqual(
      ran.map((a) => a.action),
      ["vaultCreate", "vaultDeposit", "setMandate", "l2Deposit"],
    );
    assert.equal(ran[1]!.vault, VAULT);
    assert.equal(ran[3]!.account, AGENT);
    assert.equal(r.vault, VAULT);
    assert.equal(r.txHash, "0x3", "the setMandate transaction");
    const last = seen.at(-1)!;
    assert.ok(last.filter((s) => s.status !== "skipped").every((s) => s.status === "done" && s.signer === "your wallet"));
    assert.deepEqual(last.find((s) => s.key === "deposit-qUSD")!.hashes, ["0xa2", "0xd2"]);
  });

  it("stops at the first refusal and leaves the rest pending", async () => {
    let last: MandateStep[] = [];
    await assert.rejects(
      submitMandate(input({ vault: VAULT }), {
        run: async (a) => {
          if (a.action === "setMandate") throw new Error("You declined in your wallet. Nothing was signed.");
          return { hashes: ["0x1"], signedBy: "server (dev wallet)" };
        },
        findVault: async () => VAULT,
        onStep: (s) => (last = s),
      }),
      /declined/,
    );
    assert.equal(last.find((s) => s.key === "mandate")!.status, "failed");
    assert.equal(last.find((s) => s.key === "budget")!.status, "pending");
  });
});
