import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "./icons.tsx";
import { TxLink } from "./ChainKit.tsx";

export interface ToastInput {
  tone?: "ok" | "warn" | "bad" | "neutral";
  title: ReactNode;
  body?: ReactNode;
  /** Explorer URL of the transaction this toast reports. */
  txUrl?: string;
  /** ms; 0 keeps it until dismissed. */
  timeout?: number;
}
interface ToastRecord extends ToastInput {
  id: number;
}

const Ctx = createContext<(t: ToastInput) => void>(() => undefined);

/** Toasts: short confirmations of chain actions, bottom-right, polite to screen readers. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastRecord[]>([]);
  const next = useRef(0);
  const dismiss = useCallback((id: number) => setItems((l) => l.filter((t) => t.id !== id)), []);
  const push = useCallback(
    (t: ToastInput) => {
      const id = ++next.current;
      setItems((l) => [...l.slice(-3), { ...t, id }]);
      const ms = t.timeout ?? (t.tone === "bad" ? 9000 : 5000);
      if (ms > 0) setTimeout(() => dismiss(id), ms);
    },
    [dismiss],
  );
  const value = useMemo(() => push, [push]);
  return (
    <Ctx.Provider value={value}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast${t.tone && t.tone !== "neutral" ? ` ${t.tone}` : ""}`}>
            <div>
              <strong>{t.title}</strong>
              {t.body && <p>{t.body}</p>}
              {t.txUrl && <TxLink href={t.txUrl} label="view transaction" />}
            </div>
            <button type="button" className="btn btn-ghost btn-icon" onClick={() => dismiss(t.id)} aria-label="Dismiss">
              <Icon name="close" />
            </button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export const useToast = () => useContext(Ctx);
