/**
 * Drive Qore Connect with the official MCP client, end to end. Used to check the stdio and
 * HTTP transports against a running backend; see docs/mcp.md.
 *
 *   tsx src/demo-client.ts --stdio                       # spawns `pnpm --silent mcp` (QORAX_MCP_URL)
 *   tsx src/demo-client.ts --http http://127.0.0.1:8788/api/mcp [--token <bearer>]
 *   tsx src/demo-client.ts --http <url> --verify 1,2       # on-chain catalog + verify_deliverable (read-only)
 *
 * Without --run it only lists, searches, inspects and proposes (no money moves).
 * With --run --approve <backend base URL> it also stands in for the owner clicking Approve
 * in the console (POST /api/proposals/approve), runs the task ON TESTNET, checks status,
 * result and a receipt, tries a replay, and cancels to refund. Run it under the chain lock.
 */
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const root = resolve(import.meta.dirname, "../../..");
const log = (step: string, data: unknown) => console.log(JSON.stringify({ step, data }));

const client = new Client({ name: "qorax-demo-client", version: "0.1.0" });
if (flag("--stdio")) {
  await client.connect(
    new StdioClientTransport({
      command: "pnpm",
      args: ["--silent", "mcp"],
      cwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", QORAX_MCP_URL: process.env.QORAX_MCP_URL ?? "http://127.0.0.1:8788/api/mcp", ...(process.env.QORAX_MCP_TOKEN ? { QORAX_MCP_TOKEN: process.env.QORAX_MCP_TOKEN } : {}) },
      stderr: "inherit",
    }),
  );
  log("transport", "stdio (pnpm --silent mcp)");
} else {
  const url = opt("--http") ?? "http://127.0.0.1:8788/api/mcp";
  const token = opt("--token") ?? process.env.QORAX_MCP_TOKEN;
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: token ? { headers: { authorization: `Bearer ${token}` } } : undefined }));
  log("transport", `streamable http ${url}`);
}

const call = async (name: string, a: Record<string, unknown>, onprogress?: (m: string) => void) => {
  const r = (await client.callTool({ name, arguments: a }, undefined, {
    timeout: 330_000,
    resetTimeoutOnProgress: true,
    ...(onprogress ? { onprogress: (p: { message?: string }) => onprogress(p.message ?? "") } : {}),
  })) as CallToolResult;
  const out = r.isError ? { error: (r.content[0] as { text: string }).text } : r.structuredContent;
  log(name, out);
  return out as Record<string, any>;
};

log("server", client.getServerVersion());
log("tools", (await client.listTools()).tools.map((t) => t.name));
log("prompts", (await client.listPrompts()).prompts.map((p) => p.name));
log("resource-templates", (await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate));

// --verify 1,2: the on-chain catalog and verify_deliverable for minted tokens (read-only).
const tokens = opt("--verify");
if (tokens) {
  await call("search_capabilities", { query: "competitor pricing research" });
  await call("inspect_capability", { capability_id: "research.competitors" });
  for (const id of tokens.split(",")) await call("verify_deliverable", { token_id: id.trim() });
  await client.close();
  process.exit(0);
}

const existing = opt("--status");
if (existing) {
  await call("get_task_status", { task_id: existing });
  await call("get_task_result", { task_id: existing });
  await client.close();
  process.exit(0);
}

await call("search_capabilities", { query: "competitor pricing research presentation", constraints: { max_price_qor: "1" } });
await call("inspect_capability", { capability_id: "research.competitors" });
const p = await call("propose_task", {
  goal: "Research the pricing of my competitors Notion and Asana, and prepare a short presentation recommending how to price our product.",
  inputs: { competitors: ["Notion", "Asana"] },
  budget: { total_qor: opt("--budget") ?? "3", per_call_qor: "1", max_calls: 5, hours: 1 },
});
if (!p.task_id) process.exit(1);
const card = await client.readResource({ uri: p.permission_card_uri });
log("permission-card", (card.contents[0] as { text: string }).text);
await call("request_authorization", { task_id: p.task_id });
await call("run_task", { task_id: p.task_id });

if (!flag("--run")) {
  log("stop", `No --run: nothing funded. Approve at ${p.approval_url.slice(0, 80)}...`);
  await client.close();
  process.exit(0);
}

let reference: string | undefined;
if (flag("--wait-approval")) {
  // The owner approves on the console's approval screen; poll until the backend has the approval.
  log("approve-in-console", p.approval_url);
  for (let i = 0; i < 200 && !reference; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const r = (await client.callTool({ name: "request_authorization", arguments: { task_id: p.task_id } })) as CallToolResult;
    reference = (r.structuredContent as { authorization_reference?: string } | undefined)?.authorization_reference;
  }
  if (!reference) throw new Error("not approved within 10 minutes");
  log("request_authorization", { status: "approved", referenceChars: reference.length });
} else {
  const base = opt("--approve");
  if (!base) throw new Error("--run needs --approve <backend base URL> or --wait-approval");
  const token = decodeURIComponent(p.permission_card_uri.slice("qorax://permission-card/".length));
  // DEMO ONLY: stands in for the owner pressing Approve on the console's approval screen.
  const ap = (await (
    await fetch(`${base}/api/proposals/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(process.env.QORAX_ACCESS_CODE ? { "x-qorax-access": process.env.QORAX_ACCESS_CODE } : {}) },
      body: JSON.stringify({ proposal: token }),
    })
  ).json()) as { ok: boolean; reason?: string; authorizationReference?: string; expiresAt?: number };
  log("console-approve", { ok: ap.ok, reason: ap.reason, referenceChars: ap.authorizationReference?.length, expiresAt: ap.expiresAt });
  if (!ap.ok) process.exit(1);
  const auth = await call("request_authorization", { task_id: p.task_id });
  reference = (auth.authorization_reference as string | undefined) ?? ap.authorizationReference!;
}
const started = Date.now();
const ran = await call("run_task", { task_id: p.task_id, authorization_reference: reference }, (m) => log("progress", `${((Date.now() - started) / 1000).toFixed(0)}s ${m}`));
for (let i = 0; i < 60 && ran.status === "running"; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  const s = await call("get_task_status", { task_id: p.task_id });
  if (s.status !== "running" && s.status !== "open") break;
}
const st = await call("get_task_status", { task_id: p.task_id });
await call("get_task_result", { task_id: p.task_id });
const firstCharge = st.chain?.charges?.[0]?.receiptId as string | undefined;
if (firstCharge) await call("verify_receipt", { receipt_id: firstCharge });
await call("verify_deliverable", { token_id: "1" });
await call("run_task", { task_id: p.task_id, authorization_reference: reference });
await call("cancel_task", { task_id: p.task_id });
await call("get_task_status", { task_id: p.task_id });
await client.close();
