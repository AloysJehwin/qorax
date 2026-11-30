import Anthropic from "@anthropic-ai/sdk";

/**
 * Claude as a brokered capability: the gateway holds ANTHROPIC_API_KEY and makes the
 * call; the agent sends only the conversation and gets back the model's message.
 */
export const MODEL = "claude-opus-5-5";

export interface ModelRequest {
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
  tools: Anthropic.Beta.BetaTool[];
}

/** The gateway cannot reach the model right now (no key, rejected key, rate limit). */
export class ModelUnavailableError extends Error {}

export type CallModel = (req: ModelRequest) => Promise<Anthropic.Beta.BetaMessage>;

/** A model caller bound to the gateway's key, or undefined when no key is configured. */
export function claudeCaller(apiKey: string | undefined): CallModel | undefined {
  if (!apiKey) return undefined;
  const client = new Anthropic({ apiKey });
  return async (req) => {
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
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
        throw new ModelUnavailableError("the model provider rejected the gateway's credentials");
      }
      if (e instanceof Anthropic.RateLimitError) throw new ModelUnavailableError("the model provider is rate limiting the gateway");
      if (e instanceof Anthropic.APIConnectionError) throw new ModelUnavailableError("the gateway cannot reach the model provider");
      if (e instanceof Anthropic.APIError) throw new Error(`model provider error ${e.status}`);
      throw e;
    }
  };
}
