/**
 * The agent team against the real contracts: TaskEscrow and PolicyManager on Hardhat's
 * simulated chain, and the gateway (apps/gateway) reading PolicyManager through the same
 * RegistryClient it uses on testnet. Every refusal below comes from the contract itself,
 * then from the gateway asking the contract.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { evmToQor, generatePqcKeypair } from "@qorechain/sdk";
import { getAddress, keccak256, parseEther, toHex, zeroAddress, type Address, type Hex } from "viem";
import { createGateway } from "../../apps/gateway/src/app.ts";
import { CAPABILITIES } from "../../apps/gateway/src/capabilities.ts";
import { signEnvelope } from "../../packages/core/src/envelope.ts";
import { RegistryClient, decodeRevertData } from "../../packages/core/src/registry.ts";
import { grantHash, sortCapabilityKeys, versionKey, type GrantTerms } from "../../packages/core/src/registry-messages.ts";
import { newChildSigner, randomGrantNonce, type ChildSigner } from "../../packages/core/src/team.ts";

const ZERO32: Hex = `0x${"0".repeat(64)}`;
const CHAIN = "qorechain-diana";
const vk = (id: string) => versionKey(id, CAPABILITIES.find((c) => c.id === id)!.version);

describe("Agent team: PolicyManager and the gateway", async () => {
  const { viem, networkHelpers } = await network.create();
  const publicClient = await viem.getPublicClient();
  const chainId = await publicClient.getChainId();
  const [owner, lead, gatewayWallet, provider] = await viem.getWalletClients();
  const ownerSigner = { cosmos: evmToQor(owner.account.address), pqc: generatePqcKeypair() };
  const leadSigner = { cosmos: evmToQor(lead.account.address), pqc: generatePqcKeypair() };
  const gatewaySigner = { cosmos: evmToQor(gatewayWallet.account.address), pqc: generatePqcKeypair() };
  const keys = new Map([ownerSigner, leadSigner, gatewaySigner].map((s) => [s.cosmos, s.pqc.publicKey]));

  async function deploy() {
    const escrow = await viem.deployContract("TaskEscrow");
    // No CapabilityRegistry here (the registry suite covers it): every version key is accepted.
    const policy = await viem.deployContract("PolicyManager", [escrow.address, zeroAddress]);
    const taskId = keccak256(toHex(`team-${Math.random()}`));
    const expiresAt = BigInt((await networkHelpers.time.latest()) + 3600);
    await escrow.write.openTask([taskId, lead.account.address, gatewayWallet.account.address, parseEther("1"), expiresAt, [provider.account.address]], {
      value: parseEther("3"),
      account: owner.account,
    });
    const caps = sortCapabilityKeys(["research.competitors", "docs.outline", "data.analyze"].map(vk));
    const rootTerms: GrantTerms = { taskId, agent: lead.account.address, capabilities: caps, budget: parseEther("2"), perCallCap: parseEther("1"), maxCalls: 10, expiresAt, nonce: 1n };
    await policy.write.recordGrant([rootTerms], { account: owner.account });
    const root = grantHash(chainId, policy.address, getAddress(owner.account.address), ZERO32, rootTerms);

    let clock = await networkHelpers.time.latest();
    const reader = new RegistryClient(
      { name: "testnet", chainId: CHAIN, evmChainId: chainId } as never,
      { agentRegistry: zeroAddress, capabilityRegistry: zeroAddress, policyManager: policy.address, receiptRegistry: zeroAddress, deliverableRegistry: zeroAddress },
      publicClient as never,
    );
    const { app } = createGateway({
      chainId: CHAIN,
      evmChainId: chainId,
      signer: gatewaySigner,
      publicKeyOf: async (a) => keys.get(a),
      upstreamApiKey: "demo_0123456789abcdef0123456789abcdef",
      ownerAddress: ownerSigner.cosmos,
      escrowAddress: escrow.address,
      providerAddress: provider.account.address,
      policy: reader,
      now: () => clock,
      dataAnalyze: {
        manifest: {} as never,
        invoke: async () => {
          await new Promise((r) => setTimeout(r, 20));
          return { capability: "data.analyze", tables: [], charts: [] } as never;
        },
      },
    });
    const post = (path: string, body: unknown) => app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    const grant = await post(
      "/v1/grants",
      signEnvelope(ownerSigner, {
        chainId: CHAIN,
        to: "gateway",
        type: "grant",
        taskId,
        now: clock,
        body: { agent: leadSigner.cosmos, capabilities: ["research.competitors", "docs.outline", "data.analyze"], maxCalls: 10, expiresAt: Number(expiresAt), policyGrant: root },
      }),
    );
    assert.equal(grant.status, 200, await grant.clone().text());

    /** The lead delegates on chain from its own account. */
    async function delegate(ids: string[], budget: string, perCall: string, maxCalls: number, expiresIn = 1800) {
      const child = newChildSigner();
      const terms: GrantTerms = {
        taskId,
        agent: child.evm,
        capabilities: sortCapabilityKeys(ids.map(vk)),
        budget: parseEther(budget),
        perCallCap: parseEther(perCall),
        maxCalls,
        expiresAt: BigInt(clock + expiresIn),
        nonce: randomGrantNonce(),
      };
      await policy.write.delegate([root, terms], { account: lead.account });
      return { child, grantHash: grantHash(chainId, policy.address, getAddress(owner.account.address), root, terms), terms };
    }
    const register = (c: { child: ChildSigner; grantHash: Hex }, role: string) =>
      post("/v1/delegations", signEnvelope(c.child, { chainId: CHAIN, to: "gateway", type: "delegation", taskId, now: clock, body: { grantHash: c.grantHash, publicKey: Buffer.from(c.child.pqc.publicKey).toString("base64"), role } }));
    const invoke = (from: { cosmos: string; pqc: { secretKey: Uint8Array } }, capability: string, input: Record<string, unknown>) =>
      post("/v1/invoke", signEnvelope(from as never, { chainId: CHAIN, to: "gateway", type: "invoke", taskId, now: clock, body: { capability, input } }));
    const reason = async (r: Response) => ((await r.json()) as { reason?: string }).reason ?? "";
    const advance = async (s: number) => {
      await networkHelpers.time.increase(s);
      clock = await networkHelpers.time.latest();
    };
    return { escrow, policy, taskId, root, delegate, register, invoke, reason, advance };
  }

  it("bounds every child by the lead's grant on chain, and the gateway enforces the same grants", async () => {
    const t = await deploy();
    const research = await t.delegate(["research.competitors"], "0.5", "0.5", 1);
    const analysis = await t.delegate(["data.analyze"], "0.25", "0.25", 3);

    // Escalation: more than the 1.25 QOR the lead has left. PolicyManager reverts.
    const helper = newChildSigner();
    const over: GrantTerms = { ...research.terms, agent: helper.evm, capabilities: sortCapabilityKeys(["research.competitors", "docs.outline", "data.analyze"].map(vk)), budget: parseEther("2.25"), perCallCap: parseEther("1"), maxCalls: 10, nonce: randomGrantNonce() };
    await viem.assertions.revertWithCustomErrorWithArgs(t.policy.write.delegate([t.root, over], { account: lead.account }), t.policy, "ExceedsParentBudget", [parseEther("2.25"), parseEther("1.25")]);
    // A capability the lead does not hold, and a child trying to sign as a grantee: refused too.
    const outside = { ...research.terms, agent: helper.evm, capabilities: [keccak256(toHex("payments.transfer@1.0.0"))], nonce: randomGrantNonce() };
    await viem.assertions.revertWithCustomError(t.policy.write.delegate([t.root, outside], { account: lead.account }), t.policy, "CapabilityNotInParent");
    // ...and the gateway never admits a grant that does not exist.
    const ghost = await t.register({ child: helper, grantHash: grantHash(chainId, t.policy.address, getAddress(owner.account.address), t.root, over) }, "helper");
    assert.equal(ghost.status, 403);
    assert.match(await t.reason(ghost), /no such grant in PolicyManager/);

    // The research child works only within its grant.
    assert.equal((await t.register(research, "research")).status, 200);
    assert.equal((await t.invoke(research.child, "research.competitors", { competitors: ["Acme"] })).status, 200);
    const notGranted = await t.invoke(research.child, "docs.outline", { findings: ["x"] });
    assert.equal(notGranted.status, 403);
    assert.match(await t.reason(notGranted), /not in the research agent's grant/);
    const second = await t.invoke(research.child, "research.competitors", { competitors: ["Acme"] });
    assert.equal(second.status, 403, "its budget covered one call");

    // Concurrent calls from the analysis child: one fits its 0.25 QOR, the rest are refused.
    assert.equal((await t.register(analysis, "analysis")).status, 200);
    const burst = await Promise.all([1, 2, 3].map(() => t.invoke(analysis.child, "data.analyze", { file: { name: "s.csv", text: "a\n1\n" } })));
    assert.deepEqual(burst.map((r) => r.status).sort(), [200, 403, 403]);

    // The lead revokes the research child on chain: the gateway's next authorizes() is false.
    const extra = await t.delegate(["research.competitors"], "0.5", "0.5", 1);
    assert.equal((await t.register(extra, "research")).status, 200);
    await t.policy.write.revoke([extra.grantHash], { account: lead.account });
    const revoked = await t.invoke(extra.child, "research.competitors", { competitors: ["Acme"] });
    assert.equal(revoked.status, 403);
    assert.match(await t.reason(revoked), /revoked/);
  });

  it("refuses an expired child, and everyone once the owner closes the task", async () => {
    const t = await deploy();
    const presentation = await t.delegate(["docs.outline"], "0.5", "0.25", 2, 60);
    assert.equal((await t.register(presentation, "presentation")).status, 200);
    assert.equal((await t.invoke(presentation.child, "docs.outline", { findings: ["x"] })).status, 200);
    await t.advance(120);
    assert.equal(await t.policy.read.isActive([presentation.grantHash]), false);
    const expired = await t.invoke(presentation.child, "docs.outline", { findings: ["x"] });
    assert.equal(expired.status, 403);
    assert.match(await t.reason(expired), /grant expired/);

    assert.equal((await t.invoke(leadSigner, "docs.outline", { findings: ["x"] })).status, 200);
    await t.escrow.write.close([t.taskId], { account: owner.account });
    const closed = await t.invoke(leadSigner, "docs.outline", { findings: ["x"] });
    assert.equal(closed.status, 403);
    assert.match(await t.reason(closed), /no longer active/);
  });

  it("decodes the contract's escalation refusal the way the lead reports it", async () => {
    const t = await deploy();
    const helper = newChildSigner();
    const over: GrantTerms = { taskId: t.taskId, agent: helper.evm, capabilities: sortCapabilityKeys([vk("docs.outline")]), budget: parseEther("3"), perCallCap: parseEther("1"), maxCalls: 1, expiresAt: BigInt((await networkHelpers.time.latest()) + 600), nonce: 5n };
    const reg = new RegistryClient(
      { name: "testnet", chainId: CHAIN, evmChainId: chainId } as never,
      { agentRegistry: zeroAddress, capabilityRegistry: zeroAddress, policyManager: t.policy.address, receiptRegistry: zeroAddress, deliverableRegistry: zeroAddress },
      publicClient as never,
    );
    const { policyManagerAbi } = await import("../../packages/core/src/registry-abi.ts");
    const why = await reg.simulate(lead.account.address as Address, { address: t.policy.address, abi: policyManagerAbi, functionName: "delegate", args: [t.root, over] });
    assert.equal(why, `ExceedsParentBudget(${parseEther("3")}, ${parseEther("2")})`);
    assert.match(decodeRevertData("0x"), /unknown error/);
  });
});
