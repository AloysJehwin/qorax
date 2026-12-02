import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { formatUnits18, parseUnits18, sameAddress, shortAddr } from "./address.ts";
import { Ledger } from "./Ledger.tsx";
import { useWallet, type WalletState } from "./WalletProvider.tsx";
import { walletApi, type VaultView } from "./walletApi.ts";
import { withdrawWithQorex } from "./l2Withdraw.ts";
import { l2 } from "../data/register.ts";
import { BackendError } from "../data/backend.ts";
import "./wallet.css";

/** A pending L2 withdrawal, kept in this browser so its countdown survives a reload. */
interface Exit {
  exitId: string;
  amountWei: string;
  claimableAt: number;
  claimed?: boolean;
  /** "you": signed in QoreX; "server": the Demo wallet's server key. */
  signedBy?: "you" | "server";
  recipient?: string;
}
const EXITS = "qorax.wallet.exits";
const loadExits = (): Exit[] => {
  try {
    return JSON.parse(localStorage.getItem(EXITS) ?? "[]") as Exit[];
  } catch {
    return [];
  }
};
const saveExits = (x: Exit[]) => {
  try {
    localStorage.setItem(EXITS, JSON.stringify(x.slice(0, 20)));
  } catch {
    // storage unavailable
  }
};

function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const countdown = (s: number) => {
  if (s <= 0) return "claimable now";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h ? `${h}h ` : ""}${m}m ${String(sec).padStart(2, "0")}s`;
};

function Signer({ server }: { server: boolean }) {
  return <span className={`qw-signer${server ? " qw-signer-server" : ""}`}>{server ? "server-signed (dev wallet)" : "signed in your wallet"}</span>;
}

/** Runs one action and reports its outcome inline. */
function useAction(w: WalletState) {
  const [busy, setBusy] = useState<string>();
  const [msg, setMsg] = useState<{ text: string; bad?: boolean; url?: string }>();
  const go = async (label: string, fn: () => Promise<{ text: string; url?: string } | void>) => {
    setBusy(label);
    setMsg(undefined);
    try {
      const r = await fn();
      setMsg(r ? r : { text: `${label}: done` });
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), bad: true });
    } finally {
      setBusy(undefined);
    }
  };
  const runAction = (label: string, action: Parameters<WalletState["run"]>[0]) =>
    go(label, async () => {
      const r = await w.run(action, label);
      const last = r.hashes[r.hashes.length - 1];
      return { text: `${label}: confirmed (${r.signedBy})`, ...(last && w.config ? { url: `${w.config.network.explorer}/tx/${last}` } : {}) };
    });
  const note = msg ? (
    <p className={`qw-note${msg.bad ? " qw-note-bad" : ""}`} role={msg.bad ? "alert" : "status"}>
      {msg.text}{" "}
      {msg.url && (
        <a href={msg.url} target="_blank" rel="noreferrer">
          tx ↗
        </a>
      )}
    </p>
  ) : null;
  return { busy, go, runAction, note };
}

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="qw-card">
      <div className="qw-card-head">
        <h2>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** The wallet screen: balances, cash in and out, the agent's gas, who signs what, and the charges ledger. */
export function WalletHub() {
  const w = useWallet();
  if (!w.config) {
    return (
      <div className="qw qw-hub">
        <section className="qw-card qw-empty">
          <h2>Your wallet</h2>
          <p className={w.configError ? "qw-note qw-note-bad" : "qw-dim"}>{w.configError ? `The wallet API is unreachable (${w.configError}); retrying.` : "Loading the wallet API…"}</p>
        </section>
      </div>
    );
  }
  if (!w.address || !w.adapter) {
    return (
      <div className="qw qw-hub">
        <section className="qw-card qw-empty">
          <h2>Your wallet</h2>
          <p className="qw-dim">
            Connect QoreX to deposit, withdraw and fund your agents from your own wallet, or use the Demo wallet, which the backend signs for. Every
            charge your money paid is listed below once you connect.
          </p>
          <div className="qw-row qw-connect-row">
            {w.wallets.map((a) => (
              <button
                key={a.id}
                type="button"
                className={a.serverSigned ? "qw-btn qw-btn-ghost" : "qw-btn"}
                onClick={() => void w.connect(a.id)}
                disabled={w.status === "connecting"}
              >
                {w.status === "connecting" ? "Connecting…" : `Connect ${a.name}`}
              </button>
            ))}
            <button type="button" className="qw-btn qw-btn-ghost" onClick={() => void w.connect("demo")} disabled={w.status === "connecting"}>
              Use the Demo wallet (server-signed)
            </button>
          </div>
          {!w.wallets.some((a) => a.kind === "qorex") && (
            <p className="qw-dim">
              QoreX is not detected in this browser.{" "}
              <a href="https://docs.qorechain.io/qorex/browser-extension/" target="_blank" rel="noreferrer">
                Install the extension
              </a>{" "}
              to sign with your own post-quantum keys.
            </p>
          )}
          {w.error && <p className="qw-note qw-note-bad">{w.error}</p>}
          {w.configError && <p className="qw-note qw-note-bad">The wallet API is unreachable: {w.configError}</p>}
        </section>
      </div>
    );
  }
  return (
    <div className="qw qw-hub">
      <Overview />
      <div className="qw-grid">
        <CashInOut />
        <FundAgent />
      </div>
      <Vaults />
      <div className="qw-grid">
        <WhoSigns />
        <Activity />
      </div>
      <Ledger address={w.address.evm} />
    </div>
  );
}

function Overview() {
  const w = useWallet();
  const b = w.balances;
  const now = useNow(5000);
  const l2 = b?.l2;
  const age = b ? Math.max(0, Math.round((now - Date.parse(b.at)) / 1000)) : null;
  return (
    <Section
      title="Balances"
      aside={
        <span className="qw-dim qw-small">
          {b ? `block ${Number(b.block).toLocaleString("en-US")} · ${age}s ago` : w.balancesError ? `not updated: ${w.balancesError}` : "loading…"}
        </span>
      }
    >
      <div className="qw-account">
        <span className="qw-mono" title="EVM spelling">{w.address!.evm}</span>
        <span className="qw-mono qw-dim" title="QoreChain spelling">{w.address!.qor}</span>
        <Signer server={w.adapter!.serverSigned} />
      </div>
      {w.wrongNetwork && <p className="qw-note qw-note-bad">Your wallet is on chain {w.chainId}, not QoreChain Diana (9800). Switch it before signing anything.</p>}
      <div className="qw-tiles">
        <Tile label="L1 QOR" value={formatUnits18(b?.l1.qorWei ?? null)} unit="QOR" />
        {l2 && "pendingWei" in l2 ? (
          <>
            <Tile label="L2 finalized" value={formatUnits18(l2.finalizedWei)} unit="QOR" />
            <Tile label="L2 pending" value={formatUnits18(l2.pendingWei)} unit="QOR" hint="sequenced, not yet in a final batch" />
          </>
        ) : (
          <Tile label="L2" value="-" hint={l2 && "error" in l2 ? l2.error : "the rollup client is not in this build yet"} />
        )}
        <Tile label="qUSD" value={b?.tokens.qUSD === undefined ? "-" : formatUnits18(b.tokens.qUSD)} hint={b?.tokens.qUSD === undefined ? "token not deployed in this build" : "test token, no value"} />
        <Tile label="qETH" value={b?.tokens.qETH === undefined ? "-" : formatUnits18(b.tokens.qETH)} hint={b?.tokens.qETH === undefined ? "token not deployed in this build" : "test token, no value"} />
      </div>
    </Section>
  );
}

function Tile({ label, value, unit, hint }: { label: string; value: string; unit?: string; hint?: string }) {
  return (
    <div className="qw-tile" title={hint}>
      <span className="qw-tile-label">{label}</span>
      <span className="qw-tile-value qw-mono">
        {value}
        {unit && value !== "-" ? <small> {unit}</small> : null}
      </span>
      {hint && <span className="qw-tile-hint">{hint}</span>}
    </div>
  );
}

function CashInOut() {
  const w = useWallet();
  const a = useAction(w);
  const c = w.config!;
  const server = w.adapter!.serverSigned;
  const isDemoAccount = sameAddress(w.address!.evm, c.demoWallet.evm);
  const [amount, setAmount] = useState("1");
  const [to, setTo] = useState<"me" | "agent">("me");
  const [outAmount, setOutAmount] = useState("0.05");
  const [outTo, setOutTo] = useState("");
  const [exits, setExits] = useState<Exit[]>(loadExits);
  const [fromSeq, setFromSeq] = useState<Exit[]>([]);
  const now = useNow();
  const rollup = Boolean(c.contracts.rollup);
  const me = w.address!.evm;

  // The account's exits as the sequencer knows them (GET /l2/exits/<address>), merged with this browser's.
  useEffect(() => {
    let live = true;
    const load = () =>
      l2
        .exits(me)
        // exits/<addr> does not say whether a final exit was paid; exit/<id> does.
        .then((xs) => Promise.all(xs.map((x) => (x.final && x.claimed === undefined ? l2.exit(x.exitId).catch(() => x) : x))))
        .then((xs) => live && setFromSeq(xs.map((x) => ({ exitId: x.exitId, amountWei: x.amountWei, claimableAt: x.claimableAt, ...(x.claimed ? { claimed: true } : {}), recipient: x.recipient }))))
        .catch(() => {});
    void load();
    const t = setInterval(load, 15000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [me, exits.length]);
  const l2Exits: Exit[] = [
    ...fromSeq.map((x) => ({ ...exits.find((e) => e.exitId === x.exitId), ...x, claimed: x.claimed || exits.some((e) => e.exitId === x.exitId && e.claimed) })),
    ...exits.filter((e) => !fromSeq.some((x) => x.exitId === e.exitId)),
  ].slice(0, 12);

  const deposit = (e: FormEvent) => {
    e.preventDefault();
    const account = to === "agent" ? c.agent?.evm : w.address!.evm;
    if (!account) return;
    let wei: bigint;
    try {
      wei = parseUnits18(amount);
    } catch (err) {
      return void a.go("Deposit", async () => {
        throw err;
      });
    }
    void a.runAction(to === "agent" ? "Fund the agent's L2 budget" : "Deposit into the L2", { action: "l2Deposit", account, amountWei: wei.toString() });
  };

  const remember = (x: Exit) => {
    const next = [x, ...exits.filter((e) => e.exitId !== x.exitId)];
    setExits(next);
    saveExits(next);
  };
  const canSignL2 = !server && Boolean(w.signPqBytes);

  const withdraw = (e: FormEvent) => {
    e.preventDefault();
    if (server) {
      void a.go("Withdraw from the L2", async () => {
        const r = await walletApi.l2Withdraw(parseUnits18(outAmount).toString());
        remember({ exitId: r.exitId, amountWei: parseUnits18(outAmount).toString(), claimableAt: r.claimableAt, signedBy: "server" });
        return { text: `Withdrawal ${r.exitId} requested (${r.signedBy}); claimable ${new Date(r.claimableAt * 1000).toLocaleString()}` };
      });
      return;
    }
    // QoreX signs the rollup's withdraw message (QoreSign form, AgentRollup v2); the sequencer checks it with the contract's rule.
    void a.go("Withdraw from the L2", async () => {
      const amountWei = parseUnits18(outAmount);
      const recipient = outTo.trim() || w.address!.evm;
      const update = w.note({ label: `Withdraw ${formatUnits18(amountWei.toString())} QOR from the L2 (signArbitrary)`, signedBy: "your wallet", status: "waiting for your wallet" });
      try {
        const r = await withdrawWithQorex(
          { info: l2.info, nonce: l2.nonce, withdraw: l2.withdraw, signBytes: (chainId, signer, data) => w.signPqBytes!(chainId, signer, data) },
          { account: { evm: w.address!.evm, qor: w.address!.qor }, recipient, amountWei },
        );
        update({ status: "sent" });
        remember({ exitId: r.exitId, amountWei: amountWei.toString(), claimableAt: r.claimableAt, signedBy: "you", recipient });
        void w.refresh();
        return { text: `Withdrawal signed in QoreX and accepted by the sequencer: exit ${r.exitId}${r.batchIndex !== undefined ? ` in batch ${r.batchIndex}` : ""}, claimable ${new Date(r.claimableAt * 1000).toLocaleString()}.` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // A refusal from POST /l2/withdraw: the sequencer checked the signature (or the balance) with the contract's rule.
        const plain = err instanceof BackendError && err.path.endsWith("/withdraw") ? `The sequencer refused the withdrawal: ${msg.trim()}. Nothing was batched or sent.` : msg;
        update({ status: "failed", error: plain });
        throw new Error(plain);
      }
    });
  };

  const claim = (x: Exit) => {
    if (server) {
      void a.go("Claim", async () => {
        const r = await walletApi.l2Claim(x.exitId);
        remember({ ...x, claimed: true });
        void w.refresh();
        return { text: `Claimed ${formatUnits18(x.amountWei)} QOR (${r.signedBy})` };
      });
      return;
    }
    // Anyone may relay a claim: the user's wallet sends AgentRollup.claim with the sequencer's Merkle proof.
    void a.go("Claim", async () => {
      const e = await l2.exit(x.exitId);
      if (e.claimed) {
        remember({ ...x, exitId: e.exitId, claimed: true });
        return { text: `Exit ${e.exitId} is already paid.` };
      }
      const r = await w.run(
        { action: "l2Claim", batchIndex: String(e.batchIndex), withdrawalIndex: String(e.withdrawalIndex), account: e.account, recipient: e.recipient, amountWei: e.amountWei, nonce: e.nonce, proof: e.proof },
        `Claim ${formatUnits18(e.amountWei)} QOR from exit ${e.exitId}`,
      );
      remember({ ...x, exitId: e.exitId, claimed: true });
      const last = r.hashes.at(-1);
      return { text: `Claimed ${formatUnits18(e.amountWei)} QOR (${r.signedBy})`, ...(last ? { url: `${c.network.explorer}/tx/${last}` } : {}) };
    });
  };

  return (
    <Section title="Cash in and out" aside={<Signer server={server} />}>
      <h3>Deposit QOR into the L2</h3>
      {!rollup && <p className="qw-note">The rollup contract is not deployed in this build yet; deposits open once it is.</p>}
      <form className="qw-form" onSubmit={deposit}>
        <label>
          <span>Amount (QOR)</span>
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <label>
          <span>Credit</span>
          <select value={to} onChange={(e) => setTo(e.target.value as "me" | "agent")}>
            <option value="me">My L2 account</option>
            <option value="agent" disabled={!c.agent}>
              The agent's L2 budget {c.agent ? `(${shortAddr(c.agent.evm)})` : ""}
            </option>
          </select>
        </label>
        <button className="qw-btn" type="submit" disabled={!rollup || Boolean(a.busy) || w.wrongNetwork}>
          {a.busy?.startsWith("Deposit") || a.busy?.startsWith("Fund the agent's L2") ? "Waiting for the wallet…" : "Deposit"}
        </button>
      </form>
      <p className="qw-dim qw-small">The L2 pays oracle ticks per call as micro-payments; the agent's L2 budget is what it can spend there.</p>

      <h3>Withdraw from the L2</h3>
      {server ? (
        isDemoAccount ? (
          <form className="qw-form" onSubmit={withdraw}>
            <label>
              <span>Amount (QOR)</span>
              <input inputMode="decimal" value={outAmount} onChange={(e) => setOutAmount(e.target.value)} />
            </label>
            <button className="qw-btn" type="submit" disabled={!c.l2.available || Boolean(a.busy)}>
              Withdraw
            </button>
            <span className="qw-signer qw-signer-server">server-signed (Demo wallet)</span>
          </form>
        ) : null
      ) : canSignL2 ? (
        <form className="qw-form" onSubmit={withdraw}>
          <label>
            <span>Amount (QOR)</span>
            <input inputMode="decimal" value={outAmount} onChange={(e) => setOutAmount(e.target.value)} />
          </label>
          <label>
            <span>To (L1)</span>
            <input className="qw-mono" value={outTo} onChange={(e) => setOutTo(e.target.value)} placeholder={shortAddr(w.address!.evm, 6)} />
          </label>
          <button className="qw-btn" type="submit" disabled={Boolean(a.busy) || w.wrongNetwork}>
            {a.busy === "Withdraw from the L2" ? "Sign in QoreX…" : "Sign and withdraw"}
          </button>
          <span className="qw-signer">signed in your wallet (QoreX, ML-DSA-87)</span>
        </form>
      ) : (
        <p className="qw-note">
          Only QoreX can sign an L2 withdrawal in the browser: the rollup checks an ML-DSA-87 signature (QoreX's signArbitrary, QoreSign form). Connect QoreX, or use the Demo
          wallet, whose withdrawals the server signs.
        </p>
      )}
      <p className="qw-dim qw-small">
        {server
          ? "The Demo wallet withdraws its own L2 balance with the server's key."
          : "QoreX shows the 135-byte withdraw message and signs it with your ML-DSA-87 key; the sequencer checks it exactly as AgentRollup would, and batches it. After the challenge window your wallet sends the claim."}
      </p>
      {l2Exits.length > 0 && (
        <ul className="qw-list">
          {l2Exits.map((x) => {
            const left = Math.ceil(x.claimableAt - now / 1000);
            return (
              <li key={x.exitId}>
                <span className="qw-mono">{formatUnits18(x.amountWei)} QOR</span>
                <span className="qw-dim">
                  exit {x.exitId.includes(":") ? x.exitId : shortAddr(x.exitId, 6)}
                  {x.signedBy === "server" ? " · server-signed" : x.signedBy === "you" ? " · signed in QoreX" : ""}
                </span>
                <span className={left <= 0 ? "qw-ok" : "qw-dim"}>{x.claimed ? "claimed" : countdown(left)}</span>
                <button type="button" className="qw-btn qw-btn-small" disabled={x.claimed || left > 0 || Boolean(a.busy) || (!server && w.wrongNetwork)} onClick={() => claim(x)}>
                  {server ? "Claim (server)" : "Claim in my wallet"}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <h3>Test tokens</h3>
      <div className="qw-row qw-row-start">
        {(["qUSD", "qETH"] as const).map((t) => (
          <button key={t} type="button" className="qw-btn qw-btn-ghost" disabled={!c.contracts[t] || Boolean(a.busy) || w.wrongNetwork} onClick={() => void a.runAction(`Faucet ${t}`, { action: "faucet", token: t })}>
            Get test {t}
          </button>
        ))}
        <span className="qw-dim qw-small">{c.contracts.qUSD ? "Testnet faucet, daily cap per address; no value." : "The test tokens are not deployed in this build yet."}</span>
      </div>
      {a.note}
    </Section>
  );
}

function FundAgent() {
  const w = useWallet();
  const a = useAction(w);
  const c = w.config!;
  const agent = w.balances?.agent ?? (c.agent ? { ...c.agent, gasWei: null, low: false, lowGasWei: c.lowGasWei } : null);
  const [amount, setAmount] = useState("1");
  const server = w.adapter!.serverSigned;
  if (!agent) return <Section title="Fund the agent">{<p className="qw-dim">This backend has no agent configured.</p>}</Section>;
  return (
    <Section title="Fund the agent" aside={<Signer server={false} />}>
      <dl className="qw-kv">
        <dt>Agent</dt>
        <dd className="qw-mono" title={agent.cosmos}>
          {shortAddr(agent.evm, 6)} · {shortAddr(agent.cosmos, 6)}
        </dd>
        <dt>Gas balance</dt>
        <dd className={agent.low ? "qw-warn" : ""}>
          {formatUnits18(agent.gasWei)} QOR {agent.low && <strong> · low</strong>}
        </dd>
      </dl>
      {agent.low && (
        <p className="qw-note qw-note-warn">
          Below {formatUnits18(agent.lowGasWei)} QOR. The agent pays its own gas and EVM window fees; when it runs dry its next charge fails.
        </p>
      )}
      <form
        className="qw-form"
        onSubmit={(e) => {
          e.preventDefault();
          let wei: string;
          try {
            wei = parseUnits18(amount).toString();
          } catch (err) {
            return void a.go("Fund", async () => {
              throw err;
            });
          }
          void a.runAction("Fund the agent's gas", { action: "fundAgentGas", agent: agent.evm, amountWei: wei });
        }}
      >
        <label>
          <span>Amount (QOR)</span>
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <button className="qw-btn" type="submit" disabled={server || Boolean(a.busy) || w.wrongNetwork}>
          {a.busy ? "Waiting for the wallet…" : "Send from my wallet"}
        </button>
      </form>
      <p className="qw-dim qw-small">
        {server
          ? "Funding the agent is a transfer you sign in your own wallet. The Demo wallet does not send it; connect QoreX."
          : "A plain QOR transfer to the agent's account. QoreX shows it and opens a window for exactly this transfer."}
      </p>
      {a.note}
    </Section>
  );
}

function Vaults() {
  const w = useWallet();
  const a = useAction(w);
  const c = w.config!;
  const vaults = w.balances?.vaults ?? [];
  if (!c.contracts.vaultFactory && !c.contracts.vault) {
    return (
      <Section title="Vault">
        <p className="qw-dim">The mandate vault is not deployed in this build yet. Once it is, you deposit qUSD and qETH here and sign the mandate the executor agent trades within.</p>
      </Section>
    );
  }
  return (
    <Section title="Vault" aside={<Signer server={w.adapter!.serverSigned} />}>
      {vaults.length === 0 ? (
        <div className="qw-row qw-row-start">
          <button className="qw-btn" type="button" disabled={Boolean(a.busy) || !c.contracts.vaultFactory || w.wrongNetwork} onClick={() => void a.runAction("Create your vault", { action: "vaultCreate" })}>
            Create my vault
          </button>
          <span className="qw-dim qw-small">You own it; only you can deposit, withdraw and set the mandate.</span>
        </div>
      ) : (
        vaults.map((v) => <VaultCard key={v.address} v={v} run={a.runAction} busy={Boolean(a.busy)} />)
      )}
      {a.note}
    </Section>
  );
}

function VaultCard({ v, run, busy }: { v: VaultView; run: (label: string, action: { action: string; [k: string]: unknown }) => Promise<void>; busy: boolean }) {
  const w = useWallet();
  const c = w.config!;
  const [token, setToken] = useState<"qUSD" | "qETH">("qUSD");
  const [amount, setAmount] = useState("100");
  const [showMandate, setShowMandate] = useState(false);
  const toWei = (s: string) => parseUnits18(s).toString();
  return (
    <div className="qw-vault">
      <div className="qw-row">
        <span className="qw-mono" title={v.address}>
          Vault {shortAddr(v.address, 6)}
        </span>
        <span className="qw-dim">
          {formatUnits18(v.qUSD)} qUSD · {formatUnits18(v.qETH)} qETH{v.paused ? " · paused" : ""}
        </span>
      </div>
      {v.mandate ? (
        <p className="qw-small">
          Mandate: executor {shortAddr(v.mandate.executor)}, at most {formatUnits18(v.mandate.maxTradeQuotePerTx)} qUSD per trade and {formatUnits18(v.mandate.maxTradeQuotePerDay)} per day
          {v.remainingToday ? ` (${formatUnits18(v.remainingToday)} left today)` : ""}, {v.mandate.maxSlippageBps / 100}% max slippage vs the oracle, data budget {formatUnits18(v.mandate.dataBudgetWei)} QOR, until{" "}
          {new Date(v.mandate.expiresAt * 1000).toLocaleString()}.
        </p>
      ) : (
        <p className="qw-small qw-dim">No mandate yet: no agent can trade.</p>
      )}
      <form className="qw-form" onSubmit={(e) => e.preventDefault()}>
        <label>
          <span>Token</span>
          <select value={token} onChange={(e) => setToken(e.target.value as "qUSD" | "qETH")}>
            <option>qUSD</option>
            <option>qETH</option>
          </select>
        </label>
        <label>
          <span>Amount</span>
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <button className="qw-btn" type="button" disabled={busy || w.wrongNetwork} onClick={() => void run(`Deposit ${token} into the vault`, { action: "vaultDeposit", vault: v.address, token, amount: toWei(amount) })}>
          Deposit
        </button>
        <button className="qw-btn qw-btn-ghost" type="button" disabled={busy || w.wrongNetwork} onClick={() => void run(`Withdraw ${token} from the vault`, { action: "vaultWithdraw", vault: v.address, token, amount: toWei(amount), to: w.address!.evm })}>
          Withdraw to me
        </button>
      </form>
      <div className="qw-row qw-row-start">
        <button type="button" className="qw-btn qw-btn-ghost qw-btn-small" onClick={() => setShowMandate((s) => !s)} aria-expanded={showMandate}>
          {showMandate ? "Hide mandate" : v.mandate ? "Change the mandate" : "Set the mandate"}
        </button>
        {v.mandate && (
          <button type="button" className="qw-btn qw-btn-ghost qw-btn-small" disabled={busy || w.wrongNetwork} onClick={() => void run("Revoke the executor", { action: "revokeExecutor", vault: v.address })}>
            Revoke the agent
          </button>
        )}
      </div>
      {showMandate && <MandateForm vault={v.address} pool={c.contracts.pool} executor={c.agent?.evm} run={run} busy={busy} />}
    </div>
  );
}

function MandateForm({ vault, pool, executor, run, busy }: { vault: string; pool?: string; executor?: string; run: (label: string, action: { action: string; [k: string]: unknown }) => Promise<void>; busy: boolean }) {
  const w = useWallet();
  const [f, setF] = useState({ pool: pool ?? "", executor: executor ?? "", perTx: "100", perDay: "500", slippage: "0.5", cashOut: "0", dataBudget: "1", hours: "24" });
  const [pq, setPq] = useState<{ text: string; bad?: boolean }>();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const mandateText = () =>
    [
      "Qorax mandate v1",
      `chain ${w.config!.network.chainId} / ${w.config!.network.evmChainId}`,
      `vault ${vault}`,
      `executor ${f.executor}`,
      `pool ${f.pool}`,
      "pair ETH/USD",
      `max per trade ${f.perTx} qUSD`,
      `max per day ${f.perDay} qUSD`,
      `max slippage vs oracle ${f.slippage}%`,
      `cash out below ${f.cashOut} USD`,
      `data budget ${f.dataBudget} QOR`,
      `valid ${f.hours} hours from ${new Date().toISOString()}`,
    ].join("\n");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    try {
      submitMandate();
    } catch (err) {
      setPq({ text: err instanceof Error ? err.message : String(err), bad: true });
    }
  };
  const submitMandate = () => {
    const bps = Math.round(Number(f.slippage) * 100);
    void run("Sign the mandate", {
      action: "setMandate",
      vault,
      pools: [f.pool],
      mandate: {
        executor: f.executor,
        expiresAt: String(Math.floor(Date.now() / 1000 + Number(f.hours) * 3600)),
        pair: "ETH/USD",
        maxTradeQuotePerTx: parseUnits18(f.perTx).toString(),
        maxTradeQuotePerDay: parseUnits18(f.perDay).toString(),
        maxSlippageBps: bps,
        cashOutBelowPrice: parseUnits18(f.cashOut, 8).toString(),
        dataBudgetWei: parseUnits18(f.dataBudget).toString(),
      },
    });
  };
  const signPq = async () => {
    setPq(undefined);
    try {
      const text = mandateText();
      const s = await w.signPq(text);
      const v = await walletApi.verifySigned(s.signer, text, s.signature);
      setPq({ text: `Mandate text signed with ML-DSA-87 in QoreX and verified: ${v.checked}.` });
    } catch (e) {
      setPq({ text: e instanceof Error ? e.message : String(e), bad: true });
    }
  };
  return (
    <form className="qw-form qw-mandate" onSubmit={submit}>
      <label>
        <span>Pool</span>
        <input className="qw-mono" value={f.pool} onChange={set("pool")} placeholder="0x…" />
      </label>
      <label>
        <span>Executor agent</span>
        <input className="qw-mono" value={f.executor} onChange={set("executor")} placeholder="0x…" />
      </label>
      <label>
        <span>Max per trade (qUSD)</span>
        <input inputMode="decimal" value={f.perTx} onChange={set("perTx")} />
      </label>
      <label>
        <span>Max per day (qUSD)</span>
        <input inputMode="decimal" value={f.perDay} onChange={set("perDay")} />
      </label>
      <label>
        <span>Max slippage vs oracle (%)</span>
        <input inputMode="decimal" value={f.slippage} onChange={set("slippage")} />
      </label>
      <label>
        <span>Cash out below (USD, 0 = off)</span>
        <input inputMode="decimal" value={f.cashOut} onChange={set("cashOut")} />
      </label>
      <label>
        <span>Data budget (QOR)</span>
        <input inputMode="decimal" value={f.dataBudget} onChange={set("dataBudget")} />
      </label>
      <label>
        <span>Valid for (hours)</span>
        <input inputMode="numeric" value={f.hours} onChange={set("hours")} />
      </label>
      <div className="qw-row qw-row-start">
        <button className="qw-btn" type="submit" disabled={busy || w.wrongNetwork}>
          Sign the mandate on chain
        </button>
        {w.adapter?.signPq && (
          <button className="qw-btn qw-btn-ghost" type="button" onClick={() => void signPq()}>
            Also sign it with ML-DSA-87
          </button>
        )}
      </div>
      <p className="qw-dim qw-small">
        The on-chain mandate is a transaction your wallet signs (classical secp256k1 on the EVM lane, inside a window QoreX opens with your
        post-quantum key). The ML-DSA-87 signature over the same terms is extra evidence, checked against your key on chain.
      </p>
      {pq && <p className={`qw-note${pq.bad ? " qw-note-bad" : ""}`}>{pq.text}</p>}
    </form>
  );
}

function WhoSigns() {
  const w = useWallet();
  return (
    <Section title="Who signs what">
      <table className="qw-table">
        <thead>
          <tr>
            <th>Action</th>
            <th>Signed by</th>
          </tr>
        </thead>
        <tbody>
          {w.config!.signing.map((s) => (
            <tr key={s.action}>
              <td>
                {s.action}
                <div className="qw-dim qw-small">{s.note}</div>
              </td>
              <td className={/server/.test(s.user) && !/your wallet/.test(s.user) ? "qw-warn" : "qw-ok"}>{s.user}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}

function Activity() {
  const w = useWallet();
  return (
    <Section title="This session">
      {w.activity.length === 0 ? (
        <p className="qw-dim">Nothing signed yet in this session.</p>
      ) : (
        <ol className="qw-list">
          {w.activity.map((x) => (
            <li key={x.id}>
              <span>{x.label}</span>
              <span className={x.signedBy === "your wallet" ? "qw-signer" : "qw-signer qw-signer-server"}>{x.signedBy}</span>
              <span className={x.status === "confirmed" ? "qw-ok" : x.status === "failed" || x.status === "reverted" ? "qw-bad-text" : "qw-dim"}>{x.status}</span>
              {x.url ? (
                <a href={x.url} target="_blank" rel="noreferrer">
                  tx ↗
                </a>
              ) : (
                <span />
              )}
              {x.error && <span className="qw-bad-text qw-small qw-span">{x.error}</span>}
            </li>
          ))}
        </ol>
      )}
    </Section>
  );
}
