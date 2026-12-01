/**
 * The stdio server (`pnpm mcp`) for Claude Code and Claude Desktop. It holds no keys and
 * no task state: every request goes to a Qorax backend's /api/mcp endpoint (the local
 * control API by default, or the hosted one), and progress notifications come back the
 * same way. Approvals still happen only in that backend's console.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { INSTRUCTIONS, SERVER_NAME, SERVER_VERSION } from "./server.ts";

export interface ProxyOptions {
  /** The backend's MCP endpoint, e.g. http://127.0.0.1:8788/api/mcp. */
  url: string;
  /** Bearer token for a hosted backend. */
  token?: string;
  /** Tests route requests to an in-process app. */
  fetch?: typeof fetch;
}

/** run_task can take minutes: wait as long as progress keeps arriving. */
const RUN_TIMEOUT_MS = 330_000;

export function createProxyServer(o: ProxyOptions): Server {
  const server = new Server(
    { name: `${SERVER_NAME}-stdio`, version: SERVER_VERSION },
    { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions: INSTRUCTIONS },
  );

  let remote: Promise<Client> | undefined;
  const connect = (): Promise<Client> => {
    remote ??= (async () => {
      const client = new Client({ name: "qorax-stdio-proxy", version: SERVER_VERSION });
      const transport = new StreamableHTTPClientTransport(new URL(o.url), {
        requestInit: o.token ? { headers: { authorization: `Bearer ${o.token}` } } : undefined,
        ...(o.fetch ? { fetch: o.fetch } : {}),
      });
      await client.connect(transport);
      return client;
    })().catch((e: unknown) => {
      remote = undefined;
      throw new Error(`the Qorax backend is unreachable at ${o.url} (${e instanceof Error ? e.message : String(e)}). Locally, start it with: pnpm dev`);
    });
    return remote;
  };

  server.setRequestHandler(ListToolsRequestSchema, async (req) => (await connect()).listTools(req.params));
  server.setRequestHandler(ListResourcesRequestSchema, async (req) => (await connect()).listResources(req.params));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async (req) => (await connect()).listResourceTemplates(req.params));
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => (await connect()).readResource(req.params));
  server.setRequestHandler(ListPromptsRequestSchema, async (req) => (await connect()).listPrompts(req.params));
  server.setRequestHandler(GetPromptRequestSchema, async (req) => (await connect()).getPrompt(req.params));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra): Promise<CallToolResult> => {
    const token = req.params._meta?.progressToken;
    try {
      const client = await connect();
      return (await client.callTool({ name: req.params.name, arguments: req.params.arguments }, undefined, {
        signal: extra.signal,
        timeout: RUN_TIMEOUT_MS,
        resetTimeoutOnProgress: true,
        onprogress: (p) => {
          if (token !== undefined) void extra.sendNotification({ method: "notifications/progress", params: { ...p, progressToken: token } }).catch(() => undefined);
        },
      })) as CallToolResult;
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] };
    }
  });

  return server;
}
