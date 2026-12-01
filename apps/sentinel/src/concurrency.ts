/**
 * Spend enforcement under concurrency, gateway side: many signed invokes for one grant fired
 * at once against an in-process gateway whose provider answers slowly. The grant's call
 * limit must hold however the requests interleave. (The chain side, TaskEscrow under one
 * block full of concurrent charges, is contracts/test/Concurrency.ts.)
 */
import { generatePqcKeypair } from "@qorechain/sdk";
import { signEnvelope, type MessageSigner } from "@qorax/core";
import { createGateway } from "../../gateway/src/app.ts";

export interface GatewayConcurrencyResult {
  attempted: number;
  maxCalls: number;
  served: number;
  refused: number;
  receipts: number;
  /** Sum of the receipts' amounts, wei. */
  receiptsWei: string;
  /** What the grant allows: maxCalls × the price, wei. */
  allowedWei: string;
  providerCalls: number;
  ms: number;
}

export async function gatewayConcurrencyRun(o: { attempts?: number; maxCalls?: number; providerDelayMs?: number } = {}): Promise<GatewayConcurrencyResult> {
  const attempts = o.attempts ?? 20;
  const maxCalls = o.maxCalls ?? 3;
  const CHAIN = "qorechain-diana";
  const mk = (cosmos: string): MessageSigner => ({ cosmos, pqc: generatePqcKeypair() });
  const owner = mk("qor1owner");
  const agent = mk("qor1agent");
  const gw = mk("qor1gateway");
  const keys = new Map([owner, agent, gw].map((a) => [a.cosmos, a.pqc.publicKey]));
  const task = `0x${"42".repeat(32)}`;
  let providerCalls = 0;
  const { app } = createGateway({
    chainId: CHAIN,
    evmChainId: 9800,
    signer: gw,
    publicKeyOf: async (a) => keys.get(a),
    modelApiKey: "concurrency-test-key-not-real",
    ownerAddress: owner.cosmos,
    escrowAddress: "0x00000000000000000000000000000000000000e5",
    providerAddress: "0x00000000000000000000000000000000000000aa",
    // A slow model turn: every request is in flight before the first one answers.
    callModel: async () => {
      providerCalls++;
      await new Promise((r) => setTimeout(r, o.providerDelayMs ?? 50));
      return { id: "msg", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } as never;
    },
  });
  const post = (path: string, body: unknown) => app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const grant = signEnvelope(owner, {
    chainId: CHAIN,
    to: "gateway",
    type: "grant",
    taskId: task,
    body: { agent: agent.cosmos, capabilities: ["model.claude"], maxCalls, expiresAt: Math.floor(Date.now() / 1000) + 600 },
  });
  const g = await post("/v1/grants", grant);
  if (g.status !== 200) throw new Error(`grant refused: ${g.status}`);
  const invokes = Array.from({ length: attempts }, () =>
    signEnvelope(agent, { chainId: CHAIN, to: "gateway", type: "invoke", taskId: task, body: { capability: "model.claude", input: { system: "s", messages: [{ role: "user", content: "hi" }], tools: [] } } }),
  );
  const started = Date.now();
  const responses = await Promise.all(invokes.map((e) => post("/v1/invoke", e)));
  const bodies = (await Promise.all(responses.map((r) => r.json()))) as { ok: boolean; receipt?: { amountWei: string } }[];
  const served = responses.filter((r) => r.status === 200).length;
  const receipts = bodies.filter((b) => b.receipt);
  const priceWei = 100_000n * 1_000_000_000_000n; // model.claude: 0.1 QOR
  return {
    attempted: attempts,
    maxCalls,
    served,
    refused: attempts - served,
    receipts: receipts.length,
    receiptsWei: receipts.reduce((a, b) => a + BigInt(b.receipt!.amountWei), 0n).toString(),
    allowedWei: (BigInt(maxCalls) * priceWei).toString(),
    providerCalls,
    ms: Date.now() - started,
  };
}
