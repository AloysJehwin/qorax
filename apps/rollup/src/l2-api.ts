/**
 * The sequencer's HTTP API, as a fetch-style handler so the gateway, the control API (Hono)
 * and the hosted function can all mount it, and `pnpm rollup l2 serve` can run it alone.
 *
 *   GET  /l2/info                      rollup, chain, sequencer id and ML-DSA-87 public key
 *   GET  /l2/status                    tip, pending payments, last batch
 *   GET  /l2/channel?payer=&payee=     the pair's voucher total (the next voucher adds to it)
 *   GET  /l2/nonce/:address            the account's next withdrawal nonce
 *   GET  /l2/balance/:address          { pending, finalized } wei
 *   POST /l2/pay                       { payer, payee, amountWei, cumulativeWei, memo, sig } -> receipt
 *   GET  /l2/tx/:txId                  one receipt
 *   GET  /l2/receipts/:address?limit=  an account's receipts, newest first
 *   GET  /l2/batches?limit=            batches, newest first
 *   POST /l2/withdraw                  { account, recipient, amountWei, nonce, sig } -> { exitId, claimableAt }
 *   GET  /l2/exit/:exitId              claim data (Merkle proof) for one withdrawal
 *   GET  /l2/exits/:address            an account's withdrawals
 *   POST /l2/flush                     post a batch now (needs the admin token when one is set)
 *
 * Amounts are wei as decimal strings. Every payment and withdrawal is authorized by the
 * payer's own ML-DSA-87 signature, so the routes need no other authentication.
 */
import { createServer, type IncomingMessage } from "node:http";
import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { L2Rejection, type L2Sequencer } from "./l2-sequencer.ts";

export interface L2ApiOptions {
  /** Post a batch before answering a payment or withdrawal (stateless hosts). */
  postOnRequest?: boolean;
  /** Required in x-l2-admin for POST /l2/flush when set. */
  adminToken?: string;
  /** Extra fields for /l2/info (batch settings). */
  info?: { intervalMs: number; maxOps: number };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });

function addr(v: string | null | undefined): Address {
  if (!v || !isAddress(v, { strict: false })) throw new L2Rejection(400, `not an address: ${v ?? "(missing)"}`);
  return getAddress(v);
}

function wei(v: unknown, name: string): bigint {
  if (typeof v !== "string" || !/^\d{1,40}$/.test(v)) throw new L2Rejection(400, `${name} must be a decimal string of wei`);
  return BigInt(v);
}

function sig(v: unknown): Hex {
  if (typeof v !== "string" || !isHex(v) || v.length < 4 || v.length > 20_000) throw new L2Rejection(400, "sig must be 0x hex");
  return v;
}

/** Handle a request whose path contains /l2/...; anything else answers undefined. */
export function l2Handler(seq: L2Sequencer, o: L2ApiOptions = {}): (req: Request) => Promise<Response | undefined> {
  return async (req) => {
    const url = new URL(req.url);
    const at = url.pathname.lastIndexOf("/l2/");
    if (at < 0) return undefined;
    const path = url.pathname.slice(at + 3);
    const parts = path.split("/").filter(Boolean);
    try {
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, x-l2-admin", "access-control-allow-methods": "GET, POST" } });
      }
      if (req.method === "GET") {
        switch (parts[0]) {
          case "info":
            return json({
              rollup: seq.domain.rollup,
              chainId: seq.domain.chainId,
              sequencerId: seq.id,
              ...(seq.domain.cosmosChainId ? { cosmosChainId: seq.domain.cosmosChainId } : {}),
              publicKey: seq.publicKey,
              challengeWindow: await seqWindow(seq),
              batch: o.info ?? { intervalMs: 0, maxOps: 64 },
            });
          case "status":
            await seq.syncIfStale();
            return json(seq.status());
          case "channel": {
            await seq.syncIfStale();
            return json({ cumulative: seq.channel(addr(url.searchParams.get("payer")), addr(url.searchParams.get("payee"))).toString() });
          }
          case "nonce":
            await seq.syncIfStale();
            return json({ nonce: seq.nonce(addr(parts[1])).toString() });
          case "balance": {
            const b = await seq.balance(addr(parts[1]));
            return json({ pending: b.pending.toString(), finalized: b.finalized.toString() });
          }
          case "tx": {
            const r = await seq.receipt((parts[1] ?? "") as Hex);
            return r ? json(r) : json({ error: "unknown payment" }, 404);
          }
          case "receipts":
            return json(await seq.receiptsOf(addr(parts[1]), Math.min(500, Number(url.searchParams.get("limit") ?? 50) || 50)));
          case "batches":
            return json(await seq.batches(Math.min(200, Number(url.searchParams.get("limit") ?? 20) || 20)));
          case "exit": {
            await seq.syncIfStale();
            const e = await seq.exitWithStatus(decodeURIComponent(parts[1] ?? ""));
            return e ? json(e) : json({ error: "unknown exit (not batched yet?)" }, 404);
          }
          case "exits":
            await seq.syncIfStale();
            return json(seq.exitsOf(addr(parts[1])));
        }
      }
      if (req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        switch (parts[0]) {
          case "pay": {
            const receipt = await seq.pay({
              payer: addr(body.payer as string),
              payee: addr(body.payee as string),
              amountWei: wei(body.amountWei, "amountWei"),
              cumulativeWei: wei(body.cumulativeWei, "cumulativeWei"),
              memo: typeof body.memo === "string" ? body.memo : "",
              sig: sig(body.sig),
            });
            if (o.postOnRequest) await seq.post();
            return json(o.postOnRequest ? ((await seq.receipt(receipt.txId)) ?? receipt) : receipt);
          }
          case "withdraw": {
            const out = await seq.withdraw({
              account: addr(body.account as string),
              recipient: addr(body.recipient as string),
              amountWei: wei(body.amountWei, "amountWei"),
              nonce: wei(body.nonce, "nonce"),
              sig: sig(body.sig),
            });
            return json(out);
          }
          case "flush": {
            if (o.adminToken && req.headers.get("x-l2-admin") !== o.adminToken) return json({ error: "admin token required" }, 401);
            return json({ posted: await seq.flush() });
          }
        }
      }
      return json({ error: `no route ${req.method} /l2${path}` }, 404);
    } catch (e) {
      if (e instanceof L2Rejection) return json({ error: e.message, ...(e.detail ?? {}) }, e.status);
      return json({ error: (e as Error).message }, 500);
    }
  };
}

const seqWindow = (seq: L2Sequencer) => seq.challengeWindow();

/** Run the handler as a plain Node HTTP server (no framework). */
export function serveL2(handler: (req: Request) => Promise<Response | undefined>, port: number, host = "127.0.0.1"): Promise<{ close(): Promise<void>; url: string }> {
  const server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const request = new Request(`http://${host}:${port}${req.url ?? "/"}`, {
      method: req.method,
      headers: Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v] as [string, string]] : [])),
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
    });
    const response = (await handler(request)) ?? json({ error: "not found" }, 404);
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  return new Promise((resolve) => {
    server.listen(port, host, () =>
      resolve({
        url: `http://${host}:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      }),
    );
  });
}
