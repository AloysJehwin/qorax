/**
 * The REAL settlement layer: QoreChain's `x/rdk` module through `@qorechain/rdk` 0.9.0.
 *
 * Reads work against any rollup on the testnet today (the watchtower audits use them).
 * Writes need a registered rollup and a bonded submitter (10,000 + 1,000 QOR on the
 * testnet), so in this repository they have NOT been run on chain; they are the same
 * calls as the official Workshop 4 script (build-before-qday/workshop-4/01-rollup).
 */
import { StargateClient } from "@cosmjs/stargate";
import { EthNativeSigner, type UnifiedAccount } from "@qorechain/sdk";
import {
  RestClient,
  bondRollupSubmitterMsg,
  challengeBatchMsg,
  createRdkClient,
  createRdkRegistry,
  createRollupMsg,
  decodeRdkTxError,
  depositToRollupMsg,
  executeWithdrawalMsg,
  hexToBytes,
  postRollupDataMsg,
  pqcKeypairFromEnv,
  signerFromEnv,
  submitBatchMsg,
  type BatchView,
  type InboxView,
  type ParamsView,
  type QledgerEntry,
  type RdkTxClient,
  type RollupView,
} from "@qorechain/rdk";
import { accountSequence, waitForTx, type QoreNetwork } from "@qorax/core";
import { readEntriesFromChain } from "./entries.ts";
import {
  L1Refusal,
  type CreateRollupInput,
  type PastChallenge,
  type PastSubmission,
  type ExecuteWithdrawalInput,
  type RollupReader,
  type RollupWriter,
  type SubmitBatchInput,
  type SubmitterBond,
  type TxRef,
} from "./l1.ts";

type Raw = Record<string, unknown>;
export type EncodeObject = ReturnType<typeof postRollupDataMsg>;

/**
 * A writer that signs as a Qorax account: the eth_secp256k1 (coin 60) account Qorax's
 * owner, gateway and agent use, hybrid-signed with its ML-DSA-87 key through
 * `@qorechain/sdk`'s EthNativeSigner, with the RDK's message registry.
 *
 * Why not RdkL1.writer(): the RDK derives a DIFFERENT address from the same mnemonic
 * (checked 2026-12-01: the owner's coin-60 qor1uc82… vs the RDK's qor1z4cz…), and only
 * the coin-60 account holds the owner's test QOR.
 *
 * `simulate` signs but never broadcasts: the node reports the gas a transaction would use,
 * which exercises the real write path without spending anything.
 */
export class EthRdkWriter implements RollupWriter {
  readonly address: string;
  private readonly signer: EthNativeSigner;

  constructor(
    acc: UnifiedAccount,
    private readonly net: QoreNetwork,
  ) {
    this.address = acc.cosmos;
    this.signer = new EthNativeSigner(acc, { registry: createRdkRegistry() as never, rest: net.rest });
  }

  /** Gas the node reports for `messages` signed by this account (no broadcast, no fee). */
  async simulate(messages: EncodeObject[]): Promise<{ gasUsed: number; txBytes: number }> {
    const { accountNumber, sequence } = await accountSequence(this.net, this.address);
    const signBytesVersion = await this.signer.resolveSignBytesVersion(this.net.chainId);
    const signed = this.signer.sign({
      chainId: this.net.chainId,
      accountNumber,
      sequence,
      fee: { amount: [{ denom: "uqor", amount: "1000000" }], gas: "6000000" },
      messages,
      signBytesVersion,
    });
    const res = await fetch(`${this.net.rest}/cosmos/tx/v1beta1/simulate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tx_bytes: Buffer.from(signed.txRawBytes).toString("base64") }),
    });
    const body = (await res.json()) as { gas_info?: { gas_used?: string }; message?: string };
    if (!res.ok || !body.gas_info) throw new Error(`simulate failed: HTTP ${res.status} ${body.message ?? ""}`);
    return { gasUsed: Number(body.gas_info.gas_used), txBytes: signed.txRawBytes.length };
  }

  private async send(op: string, messages: EncodeObject[]): Promise<TxRef> {
    const { gasUsed } = await this.simulate(messages);
    const gas = Math.ceil(gasUsed * 1.3);
    const { accountNumber, sequence } = await accountSequence(this.net, this.address);
    const transport = await StargateClient.connect(this.net.rpc);
    try {
      const res = await this.signer.signAndBroadcast(transport, {
        chainId: this.net.chainId,
        accountNumber,
        sequence,
        fee: { amount: [{ denom: "uqor", amount: String(Math.ceil(gas * 0.15)) }], gas: String(gas) },
        messages,
      });
      const ref: TxRef = { hash: res.transactionHash, height: res.height ?? 0, simulated: false, url: `${this.net.explorer}/tx/${res.transactionHash}`, gasUsed: Number(res.gasUsed ?? 0) };
      const found = await waitForTx(this.net, res.transactionHash);
      for (const ev of found?.events ?? []) {
        if (ev.type === "rdk_data_posted" || ev.type === "rdk_rollup_deposit") {
          const seq = ev.attributes.find((a) => a.key === "sequence")?.value;
          if (seq) ref.inboxSequence = Number(seq);
        }
      }
      const code = found?.code ?? res.code;
      if (code !== 0) throw new L1Refusal(op, found?.rawLog ?? res.rawLog ?? `code ${code}`, ref);
      return ref;
    } finally {
      transport.disconnect();
    }
  }

  createRollup(input: CreateRollupInput): Promise<TxRef> {
    return this.send("createRollup", [
      createRollupMsg({ creator: this.address, rollupId: input.rollupId, profile: "nft", vmType: "native", stakeAmount: String(input.stakeUqor), executionVm: "qledger-v1", sequencing: "based" }),
    ]);
  }
  bondSubmitter(rollupId: string, amountUqor: bigint): Promise<TxRef> {
    return this.send("bondSubmitter", [bondRollupSubmitterMsg({ submitter: this.address, rollupId, amount: String(amountUqor) })]);
  }
  deposit(rollupId: string, account: Uint8Array, amountUqor: bigint): Promise<TxRef> {
    return this.send("deposit", [depositToRollupMsg({ depositor: this.address, rollupId, account, amount: String(amountUqor) })]);
  }
  post(rollupId: string, payload: Uint8Array): Promise<TxRef> {
    return this.send("post", [postRollupDataMsg({ poster: this.address, rollupId, data: payload })]);
  }
  submitBatch(input: SubmitBatchInput): Promise<TxRef> {
    return this.send("submitBatch", [submitBatchMsg({ sequencer: this.address, ...input })]);
  }
  challengeBatch(rollupId: string, batchIndex: bigint, proof: Uint8Array): Promise<TxRef> {
    return this.send("challengeBatch", [challengeBatchMsg({ challenger: this.address, rollupId, batchIndex, proof })]);
  }
  executeWithdrawal(input: ExecuteWithdrawalInput): Promise<TxRef> {
    return this.send("executeWithdrawal", [executeWithdrawalMsg({ submitter: this.address, ...input, denom: "uqor" })]);
  }
}

export class RdkL1 implements RollupReader {
  readonly kind = "testnet" as const;
  readonly chainId: string;
  readonly rest: RestClient;

  constructor(readonly net: QoreNetwork) {
    this.chainId = net.chainId;
    this.rest = new RestClient(net.rest);
  }

  params(): Promise<ParamsView> {
    return this.rest.getParams();
  }
  getRollup(rollupId: string): Promise<RollupView> {
    return this.rest.getRollup(rollupId);
  }
  listBatches(rollupId: string): Promise<BatchView[]> {
    return this.rest.listBatches(rollupId);
  }
  getInbox(rollupId: string): Promise<InboxView> {
    return this.rest.getInbox(rollupId);
  }
  readEntries(rollupId: string, from: number, to: number): Promise<QledgerEntry[]> {
    return readEntriesFromChain(this.rest, rollupId, from, to);
  }
  async submitterBond(rollupId: string, submitter: string): Promise<SubmitterBond> {
    const b = await this.rest.getSubmitterBond(rollupId, submitter);
    return { amount: BigInt(b.amount), pending: Number(b.pending ?? 0) };
  }
  async pqcPublicKey(address: string): Promise<Uint8Array | undefined> {
    try {
      const a = await this.rest.getPqcAccount(address);
      return a.publicKey ? hexToBytes(a.publicKey) : undefined;
    } catch {
      return undefined;
    }
  }
  async balance(address: string): Promise<bigint> {
    return BigInt(await this.rest.getBalance(address));
  }
  height(): Promise<number> {
    return this.rest.getLatestHeight();
  }
  async time(): Promise<number> {
    const res = await fetch(`${this.net.rest}/cosmos/base/tendermint/v1beta1/blocks/latest`);
    const body = (await res.json()) as { block?: { header?: { time?: string } } };
    return Math.floor(Date.parse(body.block?.header?.time ?? new Date().toISOString()) / 1000);
  }

  async pastSubmissions(rollupId: string): Promise<PastSubmission[]> {
    const out: PastSubmission[] = [];
    const b64hex = (v: unknown) => (typeof v === "string" && v ? Buffer.from(v, "base64").toString("hex") : "");
    for (const tx of await this.rest.searchTxs(`batch_submitted.rollup_id='${rollupId}'`)) {
      const msgs = (((tx.tx as Raw)?.body as Raw)?.messages as Raw[]) ?? [];
      for (const m of msgs) {
        if (m["@type"] !== "/qorechain.rdk.v1.MsgSubmitBatch" || m.rollup_id !== rollupId) continue;
        out.push({
          batchIndex: Number(m.batch_index),
          stateRoot: b64hex(m.state_root),
          prevStateRoot: b64hex(m.prev_state_root),
          dataHash: b64hex(m.data_hash),
          withdrawalsRoot: b64hex(m.withdrawals_root),
          inboxEnd: Number(m.inbox_end ?? 0),
          txCount: Number(m.tx_count ?? 0),
          submitter: String(m.sequencer),
          anchored: typeof m.anchor_signature === "string" && m.anchor_signature.length > 0,
          txHash: String(tx.txhash),
          height: Number(tx.height),
        });
      }
    }
    return out.sort((a, b) => a.height - b.height);
  }

  async pastChallenges(rollupId: string): Promise<PastChallenge[]> {
    const out: PastChallenge[] = [];
    for (const tx of await this.rest.searchTxs(`rdk_fraud_upheld.rollup_id='${rollupId}'`)) {
      for (const ev of (tx.events as Raw[]) ?? []) {
        if (ev.type !== "rdk_fraud_upheld") continue;
        const a = Object.fromEntries(((ev.attributes as Raw[]) ?? []).map((x) => [String(x.key), String(x.value)]));
        if (a.rollup_id !== rollupId) continue;
        out.push({
          batchIndex: Number(a.batch_index),
          challenger: a.challenger ?? "",
          slashedUqor: (a.slashed ?? "0").replace(/uqor$/, ""),
          rewardUqor: (a.challenger_reward ?? "0").replace(/uqor$/, ""),
          burnedUqor: (a.burned ?? "0").replace(/uqor$/, ""),
          txHash: String(tx.txhash),
          height: Number(tx.height),
        });
      }
    }
    return out.sort((a, b) => a.height - b.height);
  }

  /**
   * A hybrid-signing writer for the account behind `mnemonic` (ML-DSA-87 + secp256k1,
   * the RDK's own derivation). Every write it makes is a real testnet transaction: run it
   * only under the shared chain lock.
   */
  async writer(mnemonic: string): Promise<RdkL1Writer> {
    const rdk = createRdkClient({ network: this.net.name === "testnet" ? "testnet" : "mainnet" });
    const env = { QORE_MNEMONIC: mnemonic };
    const signer = await signerFromEnv(env);
    if (!signer) throw new Error("no signer: empty mnemonic");
    const [acct] = await signer.getAccounts();
    const pqc = await pqcKeypairFromEnv(rdk, acct!.address, env);
    if (!pqc) throw new Error("no ML-DSA-87 key for this account");
    const tx = await rdk.connectTx(signer, { gasPrice: "0.15uqor", pqcKeypair: pqc.keypair, includePqcPublicKey: pqc.includePqcPublicKey });
    return new RdkL1Writer(tx, this.net);
  }
}

type Deliver = Awaited<ReturnType<RdkTxClient["postRollupData"]>>;

export class RdkL1Writer implements RollupWriter {
  readonly address: string;

  constructor(
    readonly tx: RdkTxClient,
    private readonly net: QoreNetwork,
  ) {
    this.address = tx.address;
  }

  private ref(op: string, res: Deliver): TxRef {
    const ref: TxRef = {
      hash: res.transactionHash,
      height: res.height,
      simulated: false,
      url: `${this.net.explorer}/tx/${res.transactionHash}`,
      gasUsed: Number(res.gasUsed),
    };
    for (const ev of res.events ?? []) {
      if (ev.type === "rdk_data_posted" || ev.type === "rdk_rollup_deposit") {
        const seq = ev.attributes.find((a) => a.key === "sequence")?.value;
        if (seq) ref.inboxSequence = Number(seq);
      }
    }
    if (res.code !== 0) {
      const d = decodeRdkTxError({ code: res.code, codespace: (res as { codespace?: string }).codespace ?? "", rawLog: res.rawLog });
      throw new L1Refusal(op, `${d.message} ${res.rawLog ?? ""}`.trim(), ref);
    }
    return ref;
  }

  async createRollup(input: CreateRollupInput): Promise<TxRef> {
    const res = await this.tx.createRollup(
      { rollupId: input.rollupId, profile: "nft", vmType: "native", stakeAmount: String(input.stakeUqor), executionVm: "qledger-v1", sequencing: "based" },
      { fee: "auto" },
    );
    return this.ref("createRollup", res);
  }
  async bondSubmitter(rollupId: string, amountUqor: bigint): Promise<TxRef> {
    return this.ref("bondSubmitter", await this.tx.bondRollupSubmitter({ rollupId, amount: String(amountUqor) }, { fee: "auto" }));
  }
  async deposit(rollupId: string, account: Uint8Array, amountUqor: bigint): Promise<TxRef> {
    return this.ref("deposit", await this.tx.depositToRollup({ rollupId, account, amount: String(amountUqor) }, { fee: "auto" }));
  }
  async post(rollupId: string, payload: Uint8Array): Promise<TxRef> {
    return this.ref("post", await this.tx.postRollupData({ rollupId, data: payload }, { fee: "auto" }));
  }
  async submitBatch(input: SubmitBatchInput): Promise<TxRef> {
    const res = await this.tx.submitBatch(
      {
        rollupId: input.rollupId,
        batchIndex: input.batchIndex,
        prevStateRoot: input.prevStateRoot,
        stateRoot: input.stateRoot,
        txCount: input.txCount,
        dataHash: input.dataHash,
        withdrawalsRoot: input.withdrawalsRoot,
        inboxEnd: input.inboxEnd,
        ...(input.anchorSignature ? { anchorSignature: input.anchorSignature } : {}),
      },
      { fee: "auto", anchor: input.anchorSignature ? "auto" : "off" },
    );
    return this.ref("submitBatch", res);
  }
  async challengeBatch(rollupId: string, batchIndex: bigint, proof: Uint8Array): Promise<TxRef> {
    return this.ref("challengeBatch", await this.tx.challengeBatch({ rollupId, batchIndex, proof }, { fee: "auto" }));
  }
  async executeWithdrawal(input: ExecuteWithdrawalInput): Promise<TxRef> {
    const res = await this.tx.executeWithdrawal(
      {
        rollupId: input.rollupId,
        batchIndex: input.batchIndex,
        withdrawalIndex: input.withdrawalIndex,
        recipient: input.recipient,
        denom: "uqor",
        amount: input.amount,
        proof: input.proof,
      },
      { fee: "auto" },
    );
    return this.ref("executeWithdrawal", res);
  }
}
