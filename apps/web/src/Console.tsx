import { useCallback, useEffect, useState, type ReactNode } from "react";
import { accessCode, api, type Status, type Task } from "./api.ts";
import { Developers } from "./Developers.tsx";
import { hostedTasks } from "./hostedTasks.ts";
import { Market } from "./Market.tsx";
import { Guardian } from "./screens/Guardian.tsx";
import { Kit } from "./screens/Kit.tsx";
import { L2 } from "./screens/L2.tsx";
import { Live } from "./screens/Live.tsx";
import { NewMandate } from "./screens/Mandate.tsx";
import { ProofView } from "./screens/Proof.tsx";
import { Wallet } from "./screens/Wallet.tsx";
import { Security } from "./Security.tsx";
import { WalletPillSlot } from "./slots.tsx";
import { Studio } from "./Studio.tsx";
import { Button, Shell, useHashRoute, type NavGroup } from "./ui/index.ts";
import { followL2Account, registerBackendSources } from "./data/register.ts";
import { useGuardianSession } from "./data/session.ts";
import { useOptionalWallet } from "./wallet/index.ts";

// The Guardian runner (/api/guardian/*) and the QoreAgent L2 (/api/l2/*), once per page, before the first render.
registerBackendSources();

export const ROUTES = ["guardian", "mandate", "live", "l2", "proof", "market", "wallet", "security", "studio", "developers", "kit"] as const;
export type Route = (typeof ROUTES)[number];

/**
 * The live console. `wallet` is the top-bar wallet pill (agent C); without it the shell shows
 * the placeholder from slots.tsx, whose "Connect wallet" opens the Wallet screen.
 */
export function Console({ initial, wallet, onConnect }: { initial: Status; wallet?: ReactNode; onConnect?: () => void }) {
  const [status, setStatus] = useState<Status>(initial);
  const hosted = status.mode === "hosted";
  const connected = useOptionalWallet();
  followL2Account("agent", status.agent?.evm);
  followL2Account("gateway", status.provider);
  followL2Account("you", connected?.address?.evm);
  const [route, go] = useHashRoute(ROUTES, "guardian");
  const [tasks, setTasks] = useState<Task[]>(() => (hosted ? hostedTasks.list() : []));
  const [selected, setSelected] = useState<string | undefined>();

  const refreshStatus = useCallback(() => api.status().then(setStatus).catch(() => {}), []);
  // Locally the control API keeps task history; online the browser does (hostedTasks).
  const refreshTasks = useCallback(
    () => (hosted ? Promise.resolve(setTasks(hostedTasks.list())) : api.tasks().then(setTasks).catch(() => {})),
    [hosted],
  );

  useEffect(() => {
    void refreshTasks();
    const unsubscribe = hosted ? hostedTasks.subscribe(() => setTasks(hostedTasks.list())) : undefined;
    const t = hosted ? undefined : setInterval(() => void refreshTasks(), 2000);
    const s = setInterval(() => void refreshStatus(), 15000);
    return () => {
      unsubscribe?.();
      if (t) clearInterval(t);
      clearInterval(s);
    };
  }, [hosted, refreshTasks, refreshStatus]);

  const session = useGuardianSession();
  const active = tasks.find((t) => t.status === "funding" || t.status === "granting" || t.status === "running") ?? (session.status === "running" ? session : undefined);

  const groups: NavGroup<Route>[] = [
    {
      label: "Guard",
      items: [
        { id: "guardian", label: "Guardian", icon: "guardian" },
        { id: "mandate", label: "New mandate", icon: "mandate" },
        { id: "studio", label: "Agent Studio", icon: "studio" },
        { id: "live", label: "Live", icon: "live", badge: active ? <span className="live-dot" role="img" aria-label="an agent is running" /> : undefined },
      ],
    },
    {
      label: "Chain",
      items: [
        { id: "l2", label: "L2", icon: "l2" },
        { id: "proof", label: "Proof", icon: "proof" },
        { id: "market", label: "Market", icon: "market" },
      ],
    },
    {
      label: "Account",
      items: [
        { id: "wallet", label: "Wallet", icon: "wallet" },
        { id: "security", label: "Security", icon: "security" },
      ],
    },
    {
      label: "Build",
      items: [
        { id: "developers", label: "Developers", icon: "developers" },
      ],
    },
  ];

  return (
    <Shell
      groups={groups}
      active={route}
      wallet={wallet ?? <WalletPillSlot onConnect={onConnect ?? (() => go("wallet"))} />}
      footer={
        <>
          {hosted ? "Hosted demo" : "Local stack"} on QoreChain {status.network.chainId}.{" "}
          <a href="https://github.com/AloysJehwin/qorax" target="_blank" rel="noreferrer">
            Source
          </a>
        </>
      }
    >
      {!status.gateway.online && (
        <p className="banner bad">
          The gateway is offline at <code>{status.gateway.url}</code>. Start it with <code>pnpm gateway</code> to run tasks.
        </p>
      )}
      {hosted && (
        <div className="banner hosted">
          <span>
            <span className="long">
              Hosted demo on the QoreChain testnet. Owner, gateway and agents run in one Vercel function here, each signing with its own keys; locally they are
              separate processes.
            </span>
            <span className="short">Hosted testnet demo · one function, separate keys</span>
          </span>
          {status.accessRequired && <AccessCodeField />}
        </div>
      )}

      {route === "guardian" && <Guardian status={status} tasks={tasks} />}
      {route === "mandate" && <NewMandate status={status} />}
      {route === "live" && <Live status={status} tasks={tasks} selected={selected ?? tasks[0]?.id} hosted={hosted} onSelect={setSelected} onChange={refreshTasks} />}
      {route === "l2" && <L2 status={status} />}
      {route === "proof" && <ProofView status={status} tasks={tasks} />}
      {route === "market" && <Market />}
      {route === "wallet" && <Wallet status={status} onChange={refreshStatus} />}
      {route === "security" && <Security status={status} hosted={hosted} onChange={refreshStatus} />}
      {route === "studio" && <Studio hosted={hosted} tasks={tasks} />}
      {route === "developers" && <Developers status={status} hosted={hosted} />}
      {route === "kit" && <Kit />}
    </Shell>
  );
}

/** The hosted console's access code: asked once, kept for this browser session. */
function AccessCodeField() {
  const [saved, setSaved] = useState(() => Boolean(accessCode.get()));
  const [value, setValue] = useState("");
  if (saved) {
    return (
      <Button size="sm" onClick={() => setSaved(false)}>
        Access code set · change
      </Button>
    );
  }
  return (
    <form
      className="access"
      onSubmit={(e) => {
        e.preventDefault();
        accessCode.set(value.trim());
        setSaved(Boolean(value.trim()));
      }}
    >
      <label>
        <span className="sr-only">Access code</span>
        <input type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Access code to run tasks" autoComplete="off" />
      </label>
      <Button variant="primary" size="sm" type="submit">
        Save
      </Button>
    </form>
  );
}
