/**
 * Test fixtures: a fake chain (TaskEscrow state + event logs), a fake task runner and a
 * Connect wired to them, with real ML-DSA-87 keys, real proposal sealing and the control
 * API's real validation. Used by the *.test.ts files only.
 */
import { generatePqcKeypair } from "@qorechain/sdk";
import { encodeAbiParameters, encodeEventTopics, parseEther, type Address, type Hex } from "viem";
import { taskEscrowAbi, type EscrowTaskState, type QoreNetwork } from "@qorax/core";
import type { Store } from "@qorax/store";
import { validateTask } from "../../control/src/app.ts";
import { gatewayCatalog, type CatalogSource } from "./catalog.ts";
import type { ChainReader, RawLog } from "./chain.ts";
import { createConnect, type GuardianToolSource, type RunOutcome, type TaskRunner } from "./connect.ts";
import { deliverableVerifier } from "./deliverables.ts";
import { proposalSealKey } from "./proposal.ts";

export const net: QoreNetwork = {
  name: "testnet",
  chainId: "qorechain-diana",
  evmChainId: 9800,
  rest: "http://rest.invalid",
  rpc: "http://rpc.invalid",
  evmRpc: "http://evm.invalid",
  explorer: "https://explore.qore.network",
};

export const ESCROW = "0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0" as Address;
export const PROVIDER = "0x00000000000000000000000000000000000000aa" as Address;
export const owner = { cosmos: "qor1owner", evm: "0x00000000000000000000000000000000000000b1", pqc: generatePqcKeypair() };
export const mallory = { cosmos: "qor1mallory", evm: "0x00000000000000000000000000000000000000c1", pqc: generatePqcKeypair() };
export const registered = new Map<string, Uint8Array>([
  [owner.cosmos, owner.pqc.publicKey],
  [mallory.cosmos, mallory.pqc.publicKey],
]);

export const CAPS = [
  { id: "research.competitors", version: "1.0.0", title: "Competitor pricing research", description: "Live web search for competitors' public pricing", priceUqor: "500000", destinations: ["api.tavily.com"] },
  { id: "docs.outline", version: "1.0.0", title: "Presentation outline", description: "Turns findings into a slide outline", priceUqor: "250000", destinations: ["docs-provider"] },
  { id: "model.claude", version: "1.0.0", title: "Claude reasoning (Opus 5.5)", description: "One model turn", priceUqor: "100000", destinations: ["api.anthropic.com"] },
];

/** TaskEscrow in memory: state and the three events, with a block counter. */
export class FakeChain implements ChainReader {
  tasks = new Map<string, EscrowTaskState>();
  events: RawLog[] = [];
  settled = new Set<string>();
  block = 250_000n;
  /** Every eth_getLogs range asked for. */
  ranges: [bigint, bigint][] = [];

  async latestBlock() {
    return this.block;
  }
  async logs(from: bigint, to: bigint, topics: (Hex | Hex[] | null)[]) {
    this.ranges.push([from, to]);
    return this.events.filter(
      (l) =>
        l.blockNumber >= from &&
        l.blockNumber <= to &&
        topics.every((t, i) => t === null || (Array.isArray(t) ? t.includes(l.topics[i] as Hex) : l.topics[i]?.toLowerCase() === t.toLowerCase())),
    );
  }
  async task(id: Hex) {
    return this.tasks.get(id.toLowerCase()) ?? null;
  }
  async receiptSettled(id: Hex) {
    return this.settled.has(id.toLowerCase());
  }

  open(taskId: Hex, budgetQor: string, perCallQor: string, at: bigint) {
    this.tasks.set(taskId.toLowerCase(), {
      owner: owner.evm as Address,
      agent: "0x00000000000000000000000000000000000000d1",
      gateway: "0x00000000000000000000000000000000000000e1",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      closed: false,
      budgetWei: parseEther(budgetQor),
      perCallWei: parseEther(perCallQor),
      spentWei: 0n,
    });
    this.events.push({
      topics: encodeEventTopics({ abi: taskEscrowAbi, eventName: "TaskOpened", args: { taskId, owner: owner.evm as Address } }) as Hex[],
      data: encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint64" }],
        ["0x00000000000000000000000000000000000000d1", "0x00000000000000000000000000000000000000e1", parseEther(budgetQor), parseEther(perCallQor), 0n],
      ),
      blockNumber: at,
      transactionHash: `0x${"0a".repeat(32)}`,
    });
  }

  charge(taskId: Hex, receiptId: Hex, amountQor: string, at: bigint) {
    const t = this.tasks.get(taskId.toLowerCase())!;
    t.budgetWei -= parseEther(amountQor);
    t.spentWei += parseEther(amountQor);
    this.settled.add(receiptId.toLowerCase());
    this.events.push({
      topics: encodeEventTopics({ abi: taskEscrowAbi, eventName: "Charged", args: { taskId, receiptId, provider: PROVIDER } }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }, { type: "bytes32" }], [parseEther(amountQor), `0x${"11".repeat(32)}`]),
      blockNumber: at,
      transactionHash: `0x${receiptId.slice(2, 10)}${"0c".repeat(28)}`,
    });
  }

  close(taskId: Hex, at: bigint) {
    const t = this.tasks.get(taskId.toLowerCase())!;
    const refund = t.budgetWei;
    t.budgetWei = 0n;
    t.closed = true;
    this.events.push({
      topics: encodeEventTopics({ abi: taskEscrowAbi, eventName: "TaskClosed", args: { taskId } }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }], [refund]),
      blockNumber: at,
      transactionHash: `0x${"0d".repeat(32)}`,
    });
  }
}

export const receiptIdFor = (taskId: Hex, n: number): Hex => `0x${taskId.slice(2, 62)}${n.toString(16).padStart(4, "0")}`;

/** Runs a task "on chain": opens it, settles two receipts, returns a deck. */
export function fakeRunner(chain: FakeChain, o: { fail?: boolean } = {}): TaskRunner & { runs: string[] } {
  const runs: string[] = [];
  return {
    runs,
    async run(input, taskId, onStep) {
      runs.push(taskId);
      if (o.fail) {
        onStep({ kind: "failed", message: "the chain refused the owner's window" });
        return { status: "failed", error: "the chain refused the owner's window", steps: [], settlements: [] } satisfies RunOutcome;
      }
      chain.open(taskId, input.budgetQor, input.perCallQor, chain.block - 30_000n);
      onStep({ kind: "funded", message: `${input.budgetQor} QOR deposited in TaskEscrow`, url: "https://explore.qore.network/tx/0xfund" });
      chain.charge(taskId, receiptIdFor(taskId, 1), "0.5", chain.block - 20n);
      chain.charge(taskId, receiptIdFor(taskId, 2), "0.25", chain.block - 10n);
      onStep({ kind: "settled", message: "research.competitors paid from escrow, receipt verified on chain" });
      onStep({ kind: "done", message: 'Deck "Pricing" ready' });
      return {
        status: "done",
        steps: [],
        settlements: [
          { capability: "research.competitors", amountWei: parseEther("0.5").toString(), txHash: "0x01", url: "https://explore.qore.network/tx/0x01" },
          { capability: "docs.outline", amountWei: parseEther("0.25").toString(), txHash: "0x02", url: "https://explore.qore.network/tx/0x02" },
        ],
        deliverables: { deckTitle: "Pricing", slides: 6, mode: "scripted", report: "# Report\nNotion: $10", pptxBase64: Buffer.from("pptx").toString("base64") },
      };
    },
  };
}

export function testConnect(o: { owner?: typeof owner; store?: Store; chain?: FakeChain; runner?: TaskRunner; now?: () => number; modelOn?: boolean; catalog?: CatalogSource; guardian?: GuardianToolSource } = {}) {
  const chain = o.chain ?? new FakeChain();
  const runner = o.runner ?? fakeRunner(chain);
  const closed: string[] = [];
  const connect = createConnect({
    mode: "hosted",
    net,
    escrow: ESCROW,
    provider: PROVIDER,
    owner: { cosmos: (o.owner ?? owner).cosmos, evm: (o.owner ?? owner).evm },
    ownerSigner: o.owner ?? owner,
    sealKey: proposalSealKey("test owner secret"),
    catalog: o.catalog ?? gatewayCatalog(() => CAPS, {
      providerId: "qorax-gateway:test",
      unavailable: (id) => (id === "model.claude" && !o.modelOn ? "no model key" : undefined),
    }),
    store: o.store,
    chain,
    publicKeyOf: async (a) => registered.get(a),
    validateTask,
    approvalUrl: (t) => `https://console.test/#approve=${t}`,
    runner,
    async closeTask(taskId) {
      closed.push(taskId);
      chain.close(taskId, chain.block);
      return { url: `https://explore.qore.network/tx/0xclose${closed.length}` };
    },
    deliverables: deliverableVerifier(net, {}),
    now: o.now,
    ...(o.guardian ? { guardian: o.guardian } : {}),
  });
  return { connect, chain, runner, closed };
}

export const proposeInput = {
  goal: "Research the pricing of Notion and Asana and prepare a short deck",
  inputs: { competitors: ["Notion", "Asana"] },
  budget: { totalQor: "3", perCallQor: "1" },
};
