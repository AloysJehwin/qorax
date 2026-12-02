/**
 * The Qore Connect MCP server: thirteen tools (three for the Liquidity Guardian), the permission card as a resource and a prompt
 * for the research-to-deck task. Transport-independent: stdio, Streamable HTTP and tests
 * all build it with createQoraxMcpServer(connect).
 */
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ConnectError, type Connect, type RunStep } from "./connect.ts";
import { permissionCardText } from "./proposal.ts";

export const SERVER_NAME = "qorax-connect";
export const SERVER_VERSION = "0.1.0";
const MAX_TEXT = 24_000;

export const INSTRUCTIONS = `Qorax runs paid agent tasks on QoreChain (testnet) without giving any AI its keys.
Flow: search_capabilities / inspect_capability -> propose_task -> the OWNER approves in the Qorax console (approval_url) -> request_authorization (or the owner pastes the authorization reference) -> run_task -> get_task_status / get_task_result -> verify_receipt / verify_deliverable -> cancel_task to close the escrow and refund what was not spent.
You cannot approve a task yourself: run_task accepts only a reference signed with the owner's ML-DSA-87 key over the exact proposal, and refuses anything else. Never claim the owner approved; show them the permission card and the link.`;

function ok(data: object, extra: CallToolResult["content"] = []): CallToolResult {
  let text = JSON.stringify(data, null, 2);
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n... [truncated]`;
  return { content: [{ type: "text", text }, ...extra], structuredContent: data as Record<string, unknown> };
}

function fail(e: unknown): CallToolResult {
  const message = e instanceof ConnectError ? e.message : `internal error: ${e instanceof Error ? e.message : String(e)}`;
  return { isError: true, content: [{ type: "text", text: message }] };
}

const wrap =
  <A,>(fn: (args: A, extra: Extra) => Promise<CallToolResult>) =>
  async (args: A, extra: Extra): Promise<CallToolResult> => {
    try {
      return await fn(args, extra);
    } catch (e) {
      return fail(e);
    }
  };

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

const taskId = z.string().regex(/^0x[0-9a-fA-F]{64}$/).describe("The task id propose_task returned (bytes32 hex)");
const qorAmount = z.string().regex(/^\d+(\.\d{1,6})?$/);

export function createQoraxMcpServer(connect: Connect): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  const card = (token: string) => `qorax://permission-card/${token}`;

  server.registerTool(
    "search_capabilities",
    {
      title: "Search capabilities",
      description: "Find capabilities (paid tools the agent can use through the gateway) by keyword, within constraints. Returns bounded metadata only.",
      inputSchema: {
        query: z.string().max(200).describe("Keywords, e.g. 'competitor pricing research'"),
        constraints: z
          .object({
            max_price_qor: qorAmount.optional().describe("Highest acceptable price per call, QOR"),
            allowed_destinations: z.array(z.string().max(100)).max(20).optional().describe("Only capabilities that reach nothing outside these hosts"),
            allowed_permissions: z.array(z.string().max(100)).max(20).optional(),
            include_unavailable: z.boolean().optional(),
            limit: z.number().int().min(1).max(20).optional(),
          })
          .optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async ({ query, constraints }) =>
      ok(
        await connect.search(query, {
          maxPriceQor: constraints?.max_price_qor,
          allowedDestinations: constraints?.allowed_destinations,
          allowedPermissions: constraints?.allowed_permissions,
          includeUnavailable: constraints?.include_unavailable,
          limit: constraints?.limit,
        }),
      ),
    ),
  );

  server.registerTool(
    "inspect_capability",
    {
      title: "Inspect a capability",
      description: "A capability's manifest: version, provider, price, destinations, permissions and (when registered on chain) artifact hash and x402 terms.",
      inputSchema: { capability_id: z.string().max(100), version: z.string().max(40).optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async ({ capability_id, version }) => ok(await connect.inspect(capability_id, version))),
  );

  server.registerTool(
    "propose_task",
    {
      title: "Propose a task",
      description:
        "Propose a task for the owner to approve. Moves no money. Returns the permission card (what is allowed and not allowed, budget, expiry, capabilities and versions), the proposal hash and an approval link for the owner. Show the card and the link to the user; only the owner can approve.",
      inputSchema: {
        goal: z.string().min(10).max(2000).describe("What the agent should do, in plain language"),
        inputs: z
          .object({
            competitors: z.array(z.string().min(1).max(80)).max(5).optional().describe("Companies to research"),
            capabilities: z.array(z.string().max(100)).max(5).optional().describe("Capability ids; default: research, outline and Claude when available"),
          })
          .optional(),
        budget: z.object({
          total_qor: qorAmount.describe("Most the task may spend, QOR (testnet), at most 25"),
          per_call_qor: qorAmount.optional().describe("Most one call may cost; default 1 QOR"),
          max_calls: z.number().int().min(1).max(50).optional(),
          hours: z.number().min(0.25).max(24).optional().describe("How long the task may run once funded"),
        }),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrap(async ({ goal, inputs, budget }) => {
      const p = await connect.propose({
        goal,
        inputs,
        budget: { totalQor: budget.total_qor, perCallQor: budget.per_call_qor, maxCalls: budget.max_calls, hours: budget.hours },
      });
      return ok(
        {
          task_id: p.proposal.taskId,
          proposal_hash: p.hash,
          approve_by: new Date(p.proposal.approveBy * 1000).toISOString(),
          approval_url: p.approvalUrl,
          permission_card: p.card,
          permission_card_uri: card(p.token),
          next: "Show the permission card and approval_url to the user. After they approve, call request_authorization(task_id), or ask them to paste the authorization reference the console shows, then run_task.",
        },
        [{ type: "resource", resource: { uri: card(p.token), mimeType: "text/plain", text: permissionCardText(p.card) } }],
      );
    }),
  );

  server.registerTool(
    "request_authorization",
    {
      title: "Request authorization",
      description:
        "Check whether the owner approved a proposal. Returns the approval link while pending, and the authorization reference once approved (when this backend keeps state). Without state, the owner pastes the reference from the console.",
      inputSchema: { task_id: taskId, proposal: z.string().max(16_000).optional().describe("The proposal token, to rebuild the approval link on a stateless backend") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async ({ task_id, proposal }) => ok(await connect.authorizationStatus(task_id, proposal))),
  );

  server.registerTool(
    "run_task",
    {
      title: "Run an approved task",
      description:
        "Fund and run a task the owner approved. Verifies the authorization reference (owner's ML-DSA-87 signature, this exact proposal, unexpired, unused) before any money moves, then deposits the budget in TaskEscrow, grants the gateway, runs the agent and settles receipts on chain. Streams progress. Can take a few minutes.",
      inputSchema: {
        task_id: taskId,
        authorization_reference: z.string().max(40_000).optional().describe("The reference from the owner's approval (qxa1...)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    wrap(async ({ task_id, authorization_reference }, extra) => {
      const token = extra._meta?.progressToken;
      let n = 0;
      const onStep = (s: RunStep) => {
        n += 1;
        if (token === undefined) return;
        void extra
          .sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: n, message: `${s.kind}: ${s.message}`.slice(0, 300) } })
          .catch(() => undefined);
      };
      return ok(await connect.run(task_id, authorization_reference, onStep));
    }),
  );

  server.registerTool(
    "get_task_status",
    {
      title: "Task status",
      description: "A task's state from TaskEscrow on chain (budget, spent, charges, closed), plus this backend's run log when it has one.",
      inputSchema: { task_id: taskId },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(async ({ task_id }) => ok(await connect.status(task_id))),
  );

  server.registerTool(
    "get_task_result",
    {
      title: "Task result",
      description: "The task's deliverables (deck, report excerpt), its on-chain payments and the on-chain deliverable record with its verification.",
      inputSchema: { task_id: taskId },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(async ({ task_id }) => ok(await connect.result(task_id))),
  );

  server.registerTool(
    "cancel_task",
    {
      title: "Cancel a task",
      description: "Close the task's escrow on chain: the agent can no longer be paid and the unspent budget returns to the owner.",
      inputSchema: { task_id: taskId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    wrap(async ({ task_id }) => ok(await connect.cancel(task_id))),
  );

  server.registerTool(
    "verify_receipt",
    {
      title: "Verify a receipt",
      description: "Check a usage receipt on chain: whether TaskEscrow settled it (which requires pqcVerify to accept the gateway's ML-DSA-87 signature), for which task, provider and amount.",
      inputSchema: { receipt_id: z.string().regex(/^0x[0-9a-fA-F]{64}$/).describe("bytes32 receipt id (from get_task_status charges)") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(async ({ receipt_id }) => ok({ ...(await connect.verifyReceipt(receipt_id)) })),
  );

  server.registerTool(
    "verify_deliverable",
    {
      title: "Verify a deliverable",
      description: "Check a deliverable's on-chain record in the DeliverableRegistry (owner, content hash, sealed hash, qorax:// URI).",
      inputSchema: { token_id: z.string().regex(/^\d{1,78}$/).describe("The deliverable's token id") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(async ({ token_id }) => ok(await connect.verifyDeliverable(token_id))),
  );

  // ---------------------------------------------------------------- Liquidity Guardian (docs/guardian.md)
  const guardian = () => {
    try {
      return connect.guardian();
    } catch (e) {
      throw e instanceof ConnectError ? e : new ConnectError(String(e));
    }
  };

  server.registerTool(
    "guardian_status",
    {
      title: "Liquidity Guardian status",
      description:
        "The owner's vault mandates (caps, slippage, cash-out, data budget, expiry), positions valued at the post-quantum oracle price, the watcher/analyst/executor agents and the last session. Test tokens (qETH, qUSD) have no value.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(async () => ok(await guardian().status())),
  );

  server.registerTool(
    "guardian_decisions",
    {
      title: "Liquidity Guardian decisions",
      description: "The guardian's latest decisions, newest first: holds, mandated rebalances and cash-outs (with their transactions), refusals by the vault, and the sealed session report's token.",
      inputSchema: { limit: z.number().int().min(1).max(200).optional().describe("How many (default 20)") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(async ({ limit }) => ok({ decisions: await guardian().decisions(limit ?? 20) })),
  );

  server.registerTool(
    "propose_mandate",
    {
      title: "Propose a mandate",
      description:
        "Propose a mandate for the owner's vault. Sets nothing and moves nothing: returns what the mandate would allow and an approval link. Only the owner sets a mandate, by signing setMandate in the Qorax console or their wallet. Never claim it is in force.",
      inputSchema: {
        pool: z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe("The AMM pool (see guardian_status)"),
        max_per_tx_qusd: qorAmount.describe("Largest trade, in qUSD"),
        max_per_day_qusd: qorAmount.describe("Most per UTC day, in qUSD"),
        max_slippage_bps: z.number().int().min(1).max(2000).describe("Worst execution below the oracle price, bps"),
        cash_out_below: qorAmount.optional().describe("Sell all qETH when ETH/USD falls below this (omit for none)"),
        data_budget_qor: qorAmount.describe("Most the agents may spend on paid data (oracle ticks, pool snapshots), QOR"),
        expiry_hours: z.number().min(1).max(720),
        vault: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
        rationale: z.string().max(500).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrap(async (a) => {
      const perCall = "0.002";
      const r = await guardian().proposeMandate(
        {
          pool: a.pool,
          maxPerTx: a.max_per_tx_qusd,
          maxPerDay: a.max_per_day_qusd,
          maxSlippageBps: a.max_slippage_bps,
          cashOut: a.cash_out_below ? { kind: "price-below", price: a.cash_out_below } : { kind: "none" },
          dataBudgetQor: a.data_budget_qor,
          dataPerCallQor: perCall,
          maxDataCalls: Math.floor(Number(a.data_budget_qor) / Number(perCall)),
          expiryHours: a.expiry_hours,
        },
        { ...(a.vault ? { vault: a.vault } : {}), ...(a.rationale ? { rationale: a.rationale } : {}) },
      ).catch((e: unknown) => {
        throw new ConnectError(e instanceof Error ? e.message : String(e));
      });
      return ok({
        approval_url: r.approvalUrl,
        permission_card: r.card,
        proposal: r.proposal,
        next: "Show the card and approval_url to the owner. The mandate takes effect only when the owner signs setMandate in the console or their wallet; nothing was set.",
      });
    }),
  );

  server.registerResource(
    "permission-card",
    new ResourceTemplate("qorax://permission-card/{proposal}", {
      list: async () => ({
        resources: (await connect.listProposals()).map((p) => ({ uri: card(p.token), name: `Permission card ${p.taskId.slice(0, 10)}`, mimeType: "text/plain" })),
      }),
    }),
    {
      title: "Permission card",
      description: "What a proposed task may and may not do, its budget, expiry and capability versions (blueprint 5.4). The URI carries the sealed proposal.",
      mimeType: "text/plain",
    },
    async (uri, vars) => {
      const token = String(Array.isArray(vars.proposal) ? vars.proposal[0] : vars.proposal);
      const c = connect.card(decodeURIComponent(token));
      return {
        contents: [
          { uri: uri.href, mimeType: "text/plain", text: permissionCardText(c) },
          { uri: `${uri.href}#json`, mimeType: "application/json", text: JSON.stringify(c, null, 2) },
        ],
      };
    },
  );

  server.registerPrompt(
    "research_to_deck",
    {
      title: "Research competitors and build a deck",
      description: "Qorax's flagship task: research competitors' pricing and prepare a short presentation, paid on QoreChain within an approved budget.",
      argsSchema: {
        competitors: z.string().describe("Comma-separated company names, e.g. 'Notion, Asana, ClickUp'"),
        budget_qor: z.string().optional().describe("Total budget in testnet QOR (default 3)"),
        product: z.string().optional().describe("Your product, to frame the recommendation"),
      },
    },
    ({ competitors, budget_qor, product }) => {
      const names = competitors.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 5);
      const budget = budget_qor && /^\d+(\.\d{1,6})?$/.test(budget_qor) ? budget_qor : "3";
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Research the pricing of ${names.join(", ")} and prepare a short presentation recommending how to price ${product ? product : "our product"}.`,
                `Spend no more than ${budget} testnet QOR on tools. Do not send emails or modify my files.`,
                "",
                "Use the Qorax tools:",
                "1. search_capabilities for competitor pricing research and presentation outlines; inspect_capability on the ones you pick.",
                `2. propose_task with goal, inputs.competitors = ${JSON.stringify(names)} and budget.total_qor = "${budget}".`,
                "3. Show me the permission card and the approval link. Wait: I approve in the Qorax console, not in this chat.",
                "4. request_authorization until it is approved (or I paste the authorization reference), then run_task.",
                "5. get_task_result: summarise the findings, the deck, what was paid and the on-chain receipts (verify_receipt on one).",
                "6. cancel_task to close the escrow and refund what was not spent.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}
