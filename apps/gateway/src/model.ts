import Anthropic from "@anthropic-ai/sdk";
import type { CredentialBroker } from "@qorax/vault";
import { capability } from "./capabilities.ts";
import { EgressDeniedError, guardedFetcher, type EgressOptions } from "./egress.ts";

/**
 * Claude as a brokered capability: the gateway's vault holds the Anthropic key and the
 * gateway makes the call; the agent sends only the conversation and gets back the
 * model's message. The key is released per call (vault.withCredential) and the SDK's
 * requests go through the egress guard, so they can reach api.anthropic.com only.
 */
export const MODEL = "claude-opus-5-5";
export const ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const MESSAGES_URL = `${ANTHROPIC_BASE_URL}/v1/messages`;

export interface ModelRequest {
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
  tools: Anthropic.Beta.BetaTool[];
}

/** The gateway cannot reach the model right now (no key, rejected key, rate limit). */
export class ModelUnavailableError extends Error {}

export type CallModel = (req: ModelRequest) => Promise<Anthropic.Beta.BetaMessage>;

/**
 * A model caller that takes the key from the vault on every turn, or undefined when the
 * vault holds no credential for model.claude.
 */
export function claudeCaller(credentials: CredentialBroker, egress: EgressOptions = {}): CallModel | undefined {
  if (!credentials.covers("model.claude", MESSAGES_URL)) return undefined;
  // Model turns can be long: allow 10 minutes and a 10 MB answer.
  const fetch = guardedFetcher(capability("model.claude"), { timeoutMs: 600_000, maxBytes: 10 * 1024 * 1024, ...egress });
  return (req) =>
    credentials.withCredential("model.claude", MESSAGES_URL, async (apiKey) => {
      // Fixed base URL: ANTHROPIC_BASE_URL in the environment cannot redirect the key.
      const client = new Anthropic({ apiKey, baseURL: ANTHROPIC_BASE_URL, fetch });
      try {
        return await client.beta.messages.create({
          model: MODEL,
          max_tokens: 16000,
          // Server-side fallback: on a policy decline the API re-runs the turn on a fallback model.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          output_config: { effort: "medium" },
          system: req.system,
          messages: req.messages,
          tools: req.tools.map((t) => ({ ...t, strict: true })),
        });
      } catch (e) {
        if (e instanceof Anthropic.APIConnectionError && e.cause instanceof EgressDeniedError) throw e.cause;
        if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
          throw new ModelUnavailableError("the model provider rejected the gateway's credentials");
        }
        if (e instanceof Anthropic.RateLimitError) throw new ModelUnavailableError("the model provider is rate limiting the gateway");
        if (e instanceof Anthropic.APIConnectionError) throw new ModelUnavailableError("the gateway cannot reach the model provider");
        if (e instanceof Anthropic.APIError) throw new Error(`model provider error ${e.status}`);
        throw e;
      }
    });
}
