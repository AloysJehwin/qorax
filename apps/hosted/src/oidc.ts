/**
 * The current request's Vercel OIDC token, for Vercel Sandbox (data.analyze). Vercel sends it
 * on every function request as x-vercel-oidc-token; vercel.ts runs each request inside
 * requestContext so the sandbox runtime can read the token of the request it serves.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export const requestContext = new AsyncLocalStorage<{ oidc?: string }>();

export const currentOidcToken = (): string | undefined => requestContext.getStore()?.oidc;

/** True while serving a request through the Vercel entry (vercel.ts), whether or not it carried a token. */
export const inVercelRequest = (): boolean => requestContext.getStore() !== undefined;
