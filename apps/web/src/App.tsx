import { useEffect, useState } from "react";
import { api, type Status } from "./api.ts";
import { Approve, approvalToken } from "./Approve.tsx";
import { Console } from "./Console.tsx";
import { Recorded } from "./Recorded.tsx";
import { Seal } from "./ui/index.ts";
import { WalletProvider } from "./wallet/index.ts";

/**
 * With the owner's control API reachable (local `pnpm dev`, or the hosted function), the page
 * is the interactive console. Without it, it shows the recorded testnet run.
 */
export function App() {
  const [status, setStatus] = useState<Status | null | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    // Generous: a cold start of the hosted function can take several seconds, and falling back
    // to the recorded run when the live backend is merely slow would hide the live console.
    const timer = setTimeout(() => controller.abort(), 8000);
    api
      .status(controller.signal)
      .then(setStatus)
      .catch(() => setStatus(null))
      .finally(() => clearTimeout(timer));
    return () => controller.abort();
  }, []);

  // An approval link from an AI assistant (Qore Connect): the trusted screen, nothing else.
  const approve = approvalToken(window.location.hash);
  if (approve) return <Approve token={approve} />;
  if (status === undefined)
    return (
      <div className="boot" role="status">
        <Seal size={44} />
        <span>Connecting to Qorax…</span>
      </div>
    );
  return status ? (
    <WalletProvider>
      <Console initial={status} />
    </WalletProvider>
  ) : (
    <Recorded />
  );
}
