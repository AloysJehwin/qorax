import { useEffect, useState } from "react";
import { api, type Status } from "./api.ts";
import { Console } from "./Console.tsx";
import { Recorded } from "./Recorded.tsx";

/**
 * With the owner's control API reachable (local `pnpm dev`), the page is the interactive
 * console. Without it (e.g. the hosted page), it shows the recorded testnet run.
 */
export function App() {
  const [status, setStatus] = useState<Status | null | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    api
      .status(controller.signal)
      .then(setStatus)
      .catch(() => setStatus(null))
      .finally(() => clearTimeout(timer));
    return () => controller.abort();
  }, []);

  if (status === undefined) return <div className="shell muted">Connecting...</div>;
  return status ? <Console initial={status} /> : <Recorded />;
}
