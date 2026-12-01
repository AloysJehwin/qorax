/**
 * Vercel entry point (bundled by build-vercel.mjs into one Node function). Routes send
 * /api/<path> here as /api?__path=<path>; the original path is restored before Hono routes it.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { createHostedApp } from "./app.ts";
import { context } from "./context.ts";
import { requestContext } from "./oidc.ts";

const origins = (process.env.CONTROL_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const app = createHostedApp(context, { allowedOrigins: origins });
const listener = getRequestListener(app.fetch);

export default function handler(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.searchParams.get("__path");
  if (path !== null) {
    url.searchParams.delete("__path");
    const query = url.searchParams.toString();
    req.url = `/api/${path}${query ? `?${query}` : ""}`;
  }
  // The request's OIDC token, for Vercel Sandbox (data.analyze), visible to everything this request runs.
  const oidc = req.headers["x-vercel-oidc-token"];
  return requestContext.run({ oidc: typeof oidc === "string" ? oidc : undefined }, () => listener(req, res));
}
