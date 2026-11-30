import type { Address, Hex } from "viem";
import { signEnvelope, type MessageSigner } from "@qorax/core";

/** A gateway-signed usage receipt, as the agent stores and settles it. */
export interface SignedReceipt {
  taskId: Hex;
  receiptId: Hex;
  provider: Address;
  amountWei: string;
  resultHash: Hex;
  signature: Hex;
  /** Which capability it paid for (added by the agent for its report). */
  capability: string;
}

export type InvokeResult<T = unknown> =
  | { ok: true; capability: string; result: T; receipt?: SignedReceipt }
  | { ok: false; status: number; reason: string };

/** What the planner needs from the gateway; the tests replace it with a fake. */
export interface ToolGateway {
  invoke<T = unknown>(capability: string, input: Record<string, unknown>): Promise<InvokeResult<T>>;
}

/** Every call is an ML-DSA-87 envelope signed by the agent's own key. */
export class GatewayClient implements ToolGateway {
  constructor(
    private readonly url: string,
    private readonly signer: MessageSigner,
    private readonly chainId: string,
    private readonly taskId: string,
    /** The hosted build passes the gateway's in-process handler here. */
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async invoke<T = unknown>(capability: string, input: Record<string, unknown>): Promise<InvokeResult<T>> {
    const envelope = signEnvelope(this.signer, {
      chainId: this.chainId,
      to: "gateway",
      type: "invoke",
      taskId: this.taskId,
      body: { capability, input },
      ttlSeconds: 300,
    });
    const res = await this.fetchImpl(`${this.url}/v1/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope),
    });
    const body = (await res.json()) as { ok: boolean; reason?: string; result?: T; receipt?: Omit<SignedReceipt, "capability"> };
    if (!body.ok) return { ok: false, status: res.status, reason: body.reason ?? `HTTP ${res.status}` };
    return { ok: true, capability, result: body.result as T, receipt: body.receipt ? { ...body.receipt, capability } : undefined };
  }
}
