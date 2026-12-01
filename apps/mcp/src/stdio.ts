/**
 * `pnpm mcp`: Qore Connect over stdio, for Claude Code and Claude Desktop.
 *
 *   QORAX_MCP_URL    the backend's MCP endpoint (default http://127.0.0.1:8788/api/mcp, the local control API)
 *   QORAX_MCP_TOKEN  bearer token, for the hosted backend (its MCP access code)
 *
 * This process loads no env file and holds no keys. Logs go to stderr; stdout is the protocol.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createProxyServer } from "./proxy.ts";

const url = process.env.QORAX_MCP_URL?.trim() || "http://127.0.0.1:8788/api/mcp";
const token = process.env.QORAX_MCP_TOKEN?.trim() || undefined;

const server = createProxyServer({ url, token });
await server.connect(new StdioServerTransport());
console.error(`qorax-connect (stdio) -> ${url}${token ? " (bearer set)" : ""}`);
