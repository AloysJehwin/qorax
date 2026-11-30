/**
 * Run the hosted backend on this machine, with the same env files the local stack uses,
 * to test it before deploying:  pnpm --filter @qorax/hosted start   (http://127.0.0.1:8790)
 */
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { loadEnv } from "@qorax/core";
import { createHostedApp } from "./app.ts";
import { context } from "./context.ts";

const root = resolve(import.meta.dirname, "../../..");
for (const f of [".env", "apps/gateway/.env", "apps/agent/.env"]) loadEnv(resolve(root, f));

const app = createHostedApp(context, { allowedOrigins: ["http://localhost:5173", "http://127.0.0.1:5173"] });
const port = Number(process.env.HOSTED_PORT ?? 8790);
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => console.log(`Qorax hosted API (local test) on http://127.0.0.1:${port}/api`));
