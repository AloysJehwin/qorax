import { useEffect, useState } from "react";
import { explainWalletError, type QorexNative } from "./adapters.ts";
import { shortAddr } from "./address.ts";
import { walletApi } from "./walletApi.ts";
import "./wallet.css";

const findQorex = (): QorexNative | undefined => (window as unknown as { qorex?: { native?: QorexNative } }).qorex?.native;

/**
 * Approve an MCP proposal with the owner's own wallet: QoreX signs the exact authorization
 * text with ML-DSA-87 and ADR-36 (signArbitrary); the backend verifies both halves against the
 * owner's key on chain before it issues the reference. The server's key signs nothing.
 */
export function WalletApproveButton({
  token,
  disabled,
  onApproved,
}: {
  token: string;
  disabled?: boolean;
  onApproved: (a: { authorizationReference: string; expiresAt: number }) => void;
}) {
  const [native, setNative] = useState<QorexNative | undefined>(findQorex);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // QoreX injects at document start, but give a slow extension a few seconds.
  useEffect(() => {
    if (native) return;
    let tries = 0;
    const t = setInterval(() => {
      const found = findQorex();
      if (found || ++tries >= 10) clearInterval(t);
      if (found) setNative(found);
    }, 500);
    return () => clearInterval(t);
  }, [native]);

  if (!native) {
    return (
      <p className="muted qw-small">
        With QoreX in this browser you can sign this approval with your own ML-DSA-87 key instead of the server's.{" "}
        <a href="https://docs.qorechain.io/qorex/browser-extension" target="_blank" rel="noreferrer">
          Get QoreX ↗
        </a>
      </p>
    );
  }

  async function approve() {
    setBusy(true);
    setError(undefined);
    try {
      const req = await walletApi.approvalRequest(token);
      await native!.enable(req.chainId);
      const key = await native!.getKey(req.chainId);
      if (key.bech32Address !== req.signer) {
        throw new Error(`QoreX has ${shortAddr(key.bech32Address, 6)} selected, but only the task owner ${shortAddr(req.signer, 6)} can approve. Select that account in QoreX.`);
      }
      if (typeof native!.signArbitrary !== "function") throw new Error("This QoreX cannot sign messages yet (signArbitrary needs extension 0.4.0 or later).");
      let signature: unknown;
      try {
        signature = await native!.signArbitrary(req.chainId, req.signer, req.text);
      } catch (e) {
        throw explainWalletError(e);
      }
      const r = await walletApi.approveSigned(token, req.authorization, signature);
      onApproved({ authorizationReference: r.authorizationReference, expiresAt: r.expiresAt });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="qw-approve">
      <button type="button" className="primary" disabled={disabled || busy} onClick={() => void approve()}>
        {busy ? "Waiting for QoreX…" : "Approve with QoreX (your ML-DSA-87 key)"}
      </button>
      <p className="muted qw-small">
        QoreX shows the exact authorization text, then signs it with your post-quantum key. The backend checks the signature against the key
        registered on chain for the task owner, so the server's own key signs nothing.
      </p>
      {error && (
        <p className="banner bad" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
