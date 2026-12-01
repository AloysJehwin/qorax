import { useState } from "react";
import { CONTROL_URL, accessCode, short, type DeliveredToken } from "./api.ts";
import { base64ToBlob, saveFile } from "./hostedTasks.ts";

/**
 * The deliverables of a task, the web3 way: not downloads but tokens. Each file was sealed
 * to the owner's post-quantum key, content-addressed, signed by the agent's ML-DSA-87 key
 * (checked on chain by pqcVerify) and minted to the owner's wallet.
 */

type Checks = Record<string, "ok" | "failed" | "skipped">;
interface OpenResponse {
  ok: boolean;
  reason?: string;
  name?: string;
  mime?: string;
  base64?: string;
  verification?: { ok: boolean; checks: Checks; problems: string[] };
}

const CHECK_LABELS: Record<string, string> = {
  record: "token on chain",
  uri: "content address",
  escrow: "task owner and agent",
  signature: "agent's ML-DSA-87 signature",
  sealedBytes: "sealed bytes match",
};

export function Deliverables({ tokens, hosted }: { tokens: DeliveredToken[]; hosted: boolean }) {
  return (
    <div className="proofs">
      <h3>Delivered on chain</h3>
      <p className="muted">
        Each file is sealed to your key (ML-KEM-1024 + X25519), so only you can open it, then signed by the agent's ML-DSA-87 key, checked on chain
        by pqcVerify and minted to your wallet as a token. Anyone can verify a token from the chain alone.
      </p>
      <ul>
        {tokens.map((t) => (
          <Token key={`${t.registry}-${t.tokenId}`} token={t} hosted={hosted} />
        ))}
      </ul>
      <p className="muted note">
        {hosted
          ? "In this online demo your seal key is derived on the demo's server, so Open verifies and decrypts there. Run Qorax locally and pnpm deliverable open does the same on your own machine, where the key never leaves it."
          : "Local mode: your seal key is derived from your recovery phrase on this machine and never leaves it. Open a token with the command shown."}
      </p>
    </div>
  );
}

function Token({ token: t, hosted }: { token: DeliveredToken; hosted: boolean }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ checks?: Checks; error?: string; opened?: boolean }>();

  async function open() {
    setBusy(true);
    setResult(undefined);
    try {
      const code = accessCode.get();
      const res = await fetch(`${CONTROL_URL}/api/deliverables/${t.tokenId}/open`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(code ? { "x-qorax-access": code } : {}) },
        body: "{}",
      });
      const body = (await res.json().catch(() => ({ ok: false, reason: `HTTP ${res.status}` }))) as OpenResponse;
      if (!body.ok || !body.base64) {
        const problems = body.verification?.problems?.length ? `: ${body.verification.problems.join("; ")}` : "";
        setResult({ checks: body.verification?.checks, error: `${body.reason ?? `HTTP ${res.status}`}${problems}` });
        return;
      }
      saveFile(body.name ?? t.name, base64ToBlob(body.base64, body.mime ?? "application/octet-stream"));
      setResult({ checks: body.verification?.checks, opened: true });
    } catch (err) {
      setResult({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <li>
      <div className="row">
        <strong>{t.name}</strong>
        <span className="badge done">token #{t.tokenId}</span>
      </div>
      <span className="muted">
        content <code title={t.contentHash}>{short(t.contentHash, 8)}</code> · sealed <code title={t.sealedHash}>{short(t.sealedHash, 8)}</code>
      </span>
      <span className="muted">
        {t.uri.slice(0, 20)}… · {t.sealedBytes.toLocaleString()} sealed bytes {t.storage === "chain" ? "on chain" : "in the content store"}
      </span>
      <span>
        {/* The explorer has a page per ERC-721 contract, not per token: the collection, then the mint tx. */}
        <a href={`${new URL(t.explorer).origin}/token/${t.registry}`} target="_blank" rel="noreferrer" title={`DeliverableRegistry ${t.registry}, token #${t.tokenId}`}>
          token #{t.tokenId} on the explorer ↗
        </a>
        {" · "}
        <a href={t.explorer} target="_blank" rel="noreferrer">
          mint (anchor) tx ↗
        </a>
        {t.dataUrl && (
          <>
            {" · "}
            <a href={t.dataUrl} target="_blank" rel="noreferrer">
              sealed bytes tx ↗
            </a>
          </>
        )}
      </span>
      {hosted ? (
        <span>
          <button className="secondary small" onClick={open} disabled={busy}>
            {busy ? "Verifying..." : "Verify and open"}
          </button>
        </span>
      ) : (
        <code>pnpm deliverable open {t.tokenId}</code>
      )}
      {result?.checks && (
        <span className="muted">
          {Object.entries(result.checks)
            .filter(([, s]) => s !== "skipped")
            .map(([k, s]) => `${s === "ok" ? "✓" : "✗"} ${CHECK_LABELS[k] ?? k}`)
            .join("  ")}
        </span>
      )}
      {result?.opened && <span className="muted">Verified and opened: saved to your downloads.</span>}
      {result?.error && <span className="banner bad">{result.error}</span>}
    </li>
  );
}
