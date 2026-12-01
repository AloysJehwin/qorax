/**
 * data.analyze at the gateway: the spreadsheet is analysed in the isolated runtime
 * (@qorax/sandbox: a fresh container or microVM per call, no network, no secrets). The
 * gateway makes no upstream request for it, so its egress allowlist is empty.
 */
import { DATA_ANALYZE_MANIFEST, DataAnalyzeError, SandboxInputError, SandboxOutputLimitError, SandboxUnavailableError, type DataAnalyzeCapability } from "@qorax/sandbox";

export const DATA_ANALYZE_ID = DATA_ANALYZE_MANIFEST.id;

export type AnalyzeOutcome = { ok: true; result: unknown } | { ok: false; status: 400 | 422 | 503; reason: string };

/** Run data.analyze and map its refusals to HTTP: bad input 400, refused analysis 422, no sandbox 503. */
export async function runDataAnalyze(cap: DataAnalyzeCapability | undefined, input: unknown): Promise<AnalyzeOutcome> {
  if (!cap) return { ok: false, status: 503, reason: "no isolated sandbox configured on the gateway (start Docker and run pnpm sandbox:build-image)" };
  try {
    return { ok: true, result: await cap.invoke(input) };
  } catch (e) {
    // These messages are written to be safe to show to the agent.
    if (e instanceof SandboxInputError) return { ok: false, status: 400, reason: e.message };
    if (e instanceof DataAnalyzeError || e instanceof SandboxOutputLimitError) return { ok: false, status: 422, reason: e.message };
    if (e instanceof SandboxUnavailableError) return { ok: false, status: 503, reason: e.message };
    throw e;
  }
}
