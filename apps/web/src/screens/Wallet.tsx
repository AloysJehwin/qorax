import { useState } from "react";
import { api, type Status } from "../api.ts";
import { WalletPanelSlot } from "../slots.tsx";
import { AddressChip, Button, Field, GlassPanel, PageHeader, Pill, PqBadge, Stat, TxLink, useToast } from "../ui/index.ts";

const qorBal = (b: string) => Number.parseFloat(b).toFixed(2);

/**
 * Wallet: the wallet module's panel (agent C, slots.tsx) on top; below, what is live today:
 * the owner, agent and gateway accounts with their ML-DSA-87 keys, the contracts, and the
 * agent's on-chain spending limits.
 */
export function Wallet({ status, onChange }: { status: Status; onChange: () => void }) {
  const explorer = status.network.explorer;
  const toast = useToast();
  const [working, setWorking] = useState<string>();
  const [perTx, setPerTx] = useState("1");
  const [daily, setDaily] = useState("3");
  const [hours, setHours] = useState(24);

  async function act(label: string, fn: () => Promise<{ message?: string; url?: string }>) {
    setWorking(label);
    try {
      const r = await fn();
      toast({ tone: "ok", title: r.message ?? `${label}: done`, txUrl: r.url });
      onChange();
    } catch (err) {
      toast({ tone: "bad", title: `${label} failed`, body: err instanceof Error ? err.message : String(err) });
    } finally {
      setWorking(undefined);
    }
  }

  const rows = [
    { who: "owner" as const, name: "You (owner)", a: status.owner, key: status.owner.pqcKey, note: `window ${status.owner.window.live ? "live" : "closed"}` },
    status.agent && {
      who: "agent" as const,
      name: "Agent",
      a: status.agent,
      key: status.agent.pqcKey,
      note: status.agent.window.live ? `window live, ${status.agent.window.remainingTxs} txs, escrow only` : "window opens per run",
    },
    status.gateway.cosmos && {
      who: "gateway" as const,
      name: "Gateway",
      a: { cosmos: status.gateway.cosmos, balance: status.gateway.balance, evm: "" },
      key: "",
      note: status.gateway.model ? "Claude enabled" : "Claude off (no API key)",
    },
  ].filter(Boolean) as { who: "owner" | "agent" | "gateway"; name: string; a: { cosmos: string; evm: string; balance: string }; key: string; note: string }[];

  return (
    <>
      <PageHeader eyebrow="Account · Wallet" title="Wallet" meta={<AddressChip address={status.owner.cosmos} label="owner" explorer={explorer} />}>
        Your accounts, keys and the limits the chain enforces on the agent's spending.
      </PageHeader>

      <div className="board wallet-board">
        <div className="a-slot" data-slot="wallet-panel">
          <WalletPanelSlot />
        </div>
        <GlassPanel className="a-accounts" eyebrow="On chain today" title="Accounts and keys">
          <div className="scroll-x">
            <table className="data accounts">
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Address</th>
                  <th className="r">Balance</th>
                  <th>ML-DSA-87 key</th>
                  <th>Window</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.who}>
                    <td>
                      <strong>{r.name}</strong>
                    </td>
                    <td>
                      <AddressChip address={r.a.cosmos} explorer={explorer} />
                    </td>
                    <td className="r mono">
                      {qorBal(r.a.balance)} <span className="muted">QOR</span>
                    </td>
                    <td>
                      {r.who === "gateway" ? (
                        <PqBadge text="signs receipts" />
                      ) : r.key === "registered" ? (
                        <PqBadge text="registered on chain" />
                      ) : (
                        <Button size="sm" disabled={Boolean(working)} loading={working === `Register ${r.who}`} onClick={() => act(`Register ${r.who}`, () => api.register(r.who))}>
                          Register key
                        </Button>
                      )}
                    </td>
                    <td className="muted">{r.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <h3>Contracts</h3>
          <ul className="kv">
            <li>
              <span>TaskEscrow</span>
              <AddressChip address={status.escrow} explorer={explorer} />
            </li>
            <li>
              <span>Approved provider</span>
              <AddressChip address={status.provider} explorer={explorer} />
            </li>
            <li>
              <span>Gateway</span>
              <span>{status.gateway.online ? <Pill tone="ok" dot>online</Pill> : <Pill tone="bad" dot>offline</Pill>}</span>
            </li>
          </ul>
        </GlassPanel>

        <GlassPanel className="a-limits" eyebrow="Smart-account link" title="Agent spending limits" description="The agent can pay from your account only inside these limits. The chain checks them on every payment, not the agent.">
          {status.limits && !status.limits.revoked ? (
            <div className="stats-row compact">
              <Stat label="Per payment" value={status.limits.perTx} />
              <Stat label="Per day" value={status.limits.daily} />
              <Stat label="Payments made" value={status.limits.paymentsMade} foot={<span>expires {new Date(status.limits.expires).toLocaleDateString()}</span>} />
            </div>
          ) : (
            <p className="banner">{status.limits?.revoked ? "The agent's key is revoked." : "No spending limits set: the agent cannot pay from your account."}</p>
          )}
          {status.limits && !status.limits.revoked && <p className="muted">May: {status.limits.permissions.join(", ")}</p>}
          <form
            className="grid3 limits-form"
            onSubmit={(e) => {
              e.preventDefault();
              void act("Limits saved", () => api.setLimits({ perTxQor: perTx, dailyQor: daily, hours }).then((r) => ({ ...r, message: "Limits saved on chain" })));
            }}
          >
            <Field label="Per payment" unit="QOR">
              <input type="number" min="0.01" step="0.01" value={perTx} onChange={(e) => setPerTx(e.target.value)} />
            </Field>
            <Field label="Per day" unit="QOR">
              <input type="number" min="0.01" step="0.01" value={daily} onChange={(e) => setDaily(e.target.value)} />
            </Field>
            <Field label="Valid for" unit="hours">
              <input type="number" min="1" max="720" value={hours} onChange={(e) => setHours(Number(e.target.value))} />
            </Field>
            <div className="row actions">
              <Button variant="primary" type="submit" disabled={Boolean(working)} loading={working === "Limits saved"}>
                Save limits on chain
              </Button>
              <Button
                variant="danger"
                disabled={Boolean(working) || !status.limits || status.limits.revoked}
                loading={working === "Revoked"}
                onClick={() => act("Revoked", () => api.revokeLimits().then((r) => ({ ...r, message: "Agent key revoked" })))}
              >
                Revoke now
              </Button>
            </div>
          </form>
          {status.agent?.spendingKey && (
            <p className="muted">
              Linked key <span className="hash">{status.agent.spendingKey.slice(0, 18)}…</span>
            </p>
          )}
          <p className="panel-foot">
            <TxLink href={`${explorer}/address/${status.owner.cosmos}`} label="all owner transactions" />
          </p>
        </GlassPanel>
      </div>
    </>
  );
}
