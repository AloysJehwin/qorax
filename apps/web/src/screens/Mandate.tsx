import { useEffect, useMemo, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import type { Status } from "../api.ts";
import { planMandate, submitMandate, type MandateStep } from "../data/mandateFlow.ts";
import { sources, useLoadable, type CashOutRule, type MandateDraft, type PoolRef } from "../data/sources.ts";
import { formatUnits18, useOptionalWallet } from "../wallet/index.ts";
import { walletApi } from "../wallet/walletApi.ts";
import { AddressChip, Button, ButtonLink, Field, GlassPanel, PageHeader, Pill, PqBadge, Seal, Tabs, TxLink, useToast } from "../ui/index.ts";
import { ORACLE_PAIR } from "./Guardian.tsx";

const HOURS = [1, 6, 24, 72, 168, 720];
const hoursLabel = (h: number) => (h < 24 ? `${h} hour${h > 1 ? "s" : ""}` : `${h / 24} day${h > 24 ? "s" : ""}`);

type CashKind = "price-below" | "none";

/**
 * New mandate: the permission card as a charter, signed from the user's own wallet. Every
 * clause is enforced on chain: §1–4 and §6 by AgentVault.setMandate, §5 by the agent's L2
 * balance (AgentRollup.deposit). The steps run through POST /api/wallet/prepare and the
 * connected wallet (QoreX signs; the Demo wallet's server key signs and says so).
 */
export function NewMandate({ status }: { status: Status }) {
  const toast = useToast();
  const w = useOptionalWallet();
  const g = sources.guardian();
  const pools = useLoadable<PoolRef[]>(g.pools, "No pool source.", [], 60000);
  const explorer = status.network.explorer;

  // The AMM pair from the wallet config when the runner's pool list is not reachable.
  const configPool = w?.config?.contracts.pool;
  const poolList: PoolRef[] = useMemo(() => {
    if (pools.state === "ready" && pools.data.length) return pools.data;
    if (configPool && w?.config?.contracts.qETH && w.config.contracts.qUSD)
      return [
        {
          id: "config",
          address: configPool as PoolRef["address"],
          token0: { symbol: "qETH", address: w.config.contracts.qETH as PoolRef["address"], decimals: 18 },
          token1: { symbol: "qUSD", address: w.config.contracts.qUSD as PoolRef["address"], decimals: 18 },
          feeBps: 30,
          label: "qETH / qUSD · QoreAMM",
        },
      ];
    return [];
  }, [pools, configPool, w?.config]);

  const [pool, setPool] = useState("");
  const [maxPerTx, setMaxPerTx] = useState("250");
  const [maxPerDay, setMaxPerDay] = useState("1000");
  const [slippageBps, setSlippageBps] = useState(50);
  const [cashKind, setCashKind] = useState<CashKind>("price-below");
  const [cashPrice, setCashPrice] = useState("");
  const [budget, setBudget] = useState("0.1");
  const [hours, setHours] = useState(24);
  const [depositQusd, setDepositQusd] = useState("");
  const [depositQeth, setDepositQeth] = useState("");
  const [steps, setSteps] = useState<MandateStep[]>();
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!pool && poolList[0]) setPool(poolList[0].address);
  }, [pool, poolList]);

  // The price of one oracle tick, from the gateway's published terms (x402), when it lists one.
  const tickCap = status.gateway.capabilities.find((c) => /tick|oracle/i.test(c.id));
  const tickQor = tickCap ? Number(tickCap.priceUqor) / 1e6 : undefined;
  const ticks = tickQor && Number(budget) > 0 ? Math.floor(Number(budget) / tickQor) : undefined;

  const cashOut: CashOutRule = cashKind === "price-below" ? { kind: "price-below", price: cashPrice } : { kind: "none" };
  const draft: MandateDraft = useMemo(
    () => ({ pool, maxPerTx, maxPerDay, maxSlippageBps: slippageBps, cashOut, dataBudgetQor: budget, dataPerCallQor: tickQor ? String(tickQor) : "", maxDataCalls: ticks ?? 0, expiryHours: hours }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pool, maxPerTx, maxPerDay, slippageBps, cashKind, cashPrice, budget, hours, tickQor, ticks],
  );
  const digest = useDigest(draft);
  const selectedPool = poolList.find((p) => p.address.toLowerCase() === pool.toLowerCase());
  const agent = w?.config?.agent?.evm ?? status.agent?.evm;
  const vault = w?.balances?.vaults?.[0];
  const connected = Boolean(w?.address && w.adapter);
  const serverSigned = Boolean(w?.adapter?.serverSigned);
  const plan = steps ?? (w?.address && agent ? planMandate({ draft, owner: w.address.evm, agent, ...(vault ? { vault: vault.address } : {}), depositQusd, depositQeth }) : undefined);
  const capError = Number(maxPerDay) < Number(maxPerTx) ? "The daily cap is below the per-trade cap." : undefined;

  async function sign(e: FormEvent) {
    e.preventDefault();
    if (!w?.address || !agent) return;
    setError(undefined);
    setSigning(true);
    try {
      const r = await submitMandate(
        { draft, owner: w.address.evm, agent, pair: ORACLE_PAIR, ...(vault ? { vault: vault.address } : {}), depositQusd, depositQeth },
        {
          run: (action, label) => w.run(action, label),
          findVault: async () => (await walletApi.balances(w.address!.evm)).vaults[0]?.address,
          onStep: setSteps,
        },
      );
      toast({ tone: "ok", title: "Mandate signed on chain", body: `Vault ${r.vault.slice(0, 10)}…`, ...(r.txHash ? { txUrl: `${explorer}/tx/${r.txHash}` } : {}) });
      void w.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSigning(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="Guard · New mandate"
        title="Sign a mandate"
        meta={
          <>
            {connected ? (
              <Pill tone={serverSigned ? "warn" : "ok"} dot>
                {serverSigned ? "Demo wallet · server-signed" : `${w!.adapter!.name} · signs in your wallet`}
              </Pill>
            ) : (
              <Pill>no wallet connected</Pill>
            )}
            {w?.address && <AddressChip address={w.address.evm} label="signer" explorer={explorer} />}
          </>
        }
      >
        Your agents may act only inside what you sign here. Every clause names the contract that enforces it; none relies on the model behaving.
      </PageHeader>

      <form className="board charter" onSubmit={sign}>
        <div className="charter-clauses">
          <GlassPanel eyebrow="§1 · Pool" title="Which position the agents guard" description="The vault trades this AMM pair only. Any other target is refused by the vault.">
            {poolList.length ? (
              <Field label="Pool" hint={pools.state === "ready" ? undefined : "From the wallet backend's contract list (the Guardian runner's pool list is not reachable)."}>
                <select value={pool} onChange={(e) => setPool(e.target.value)}>
                  {poolList.map((p) => (
                    <option key={p.address} value={p.address}>
                      {p.label}
                      {pools.state === "ready" ? ` · ${p.feeBps / 100}% fee` : ""}
                    </option>
                  ))}
                </select>
              </Field>
            ) : (
              <Field label="Pool contract" hint={pools.state === "awaiting" ? pools.reason : pools.state === "error" ? pools.error : "Reading pools…"}>
                <input className="mono" value={pool} onChange={(e) => setPool(e.target.value.trim())} placeholder="0x… qETH / qUSD pair" pattern="^(0x[0-9a-fA-F]{40})?$" spellCheck={false} />
              </Field>
            )}
            {selectedPool && (
              <div className="clause-facts">
                <AddressChip address={selectedPool.address} label="pair" explorer={explorer} />
                <AddressChip address={selectedPool.token0.address} label={selectedPool.token0.symbol} explorer={explorer} />
                <AddressChip address={selectedPool.token1.address} label={selectedPool.token1.symbol} explorer={explorer} />
                <Pill>test tokens · no value</Pill>
              </div>
            )}
          </GlassPanel>

          <GlassPanel eyebrow="§2 · Trade caps" title="How much the executor may move" description="Valued in qUSD at the oracle price; checked by the vault on every rebalance, per trade and per UTC day.">
            <div className="grid2">
              <Field label="Max per trade" unit="qUSD">
                <input type="number" min="1" step="1" value={maxPerTx} onChange={(e) => setMaxPerTx(e.target.value)} required />
              </Field>
              <Field label="Max per day" unit="qUSD" error={capError}>
                <input type="number" min="1" step="1" value={maxPerDay} onChange={(e) => setMaxPerDay(e.target.value)} required />
              </Field>
            </div>
          </GlassPanel>

          <GlassPanel eyebrow="§3 · Slippage" title="How far from the oracle a trade may land" description="The vault checks an ML-DSA-87-signed oracle report on chain and refuses any fill outside this band.">
            <div className="slip">
              <input
                type="range"
                min={5}
                max={300}
                step={5}
                value={slippageBps}
                onChange={(e) => setSlippageBps(Number(e.target.value))}
                style={{ "--fill": `${((slippageBps - 5) / 295) * 100}%` } as CSSProperties}
                aria-label="Max slippage versus the oracle, in basis points"
                aria-valuetext={`${slippageBps} basis points`}
              />
              <output className="slip-value">
                <strong>±{(slippageBps / 100).toFixed(2)}%</strong>
                <span>{slippageBps} bps</span>
              </output>
            </div>
            <SlipBand bps={slippageBps} />
          </GlassPanel>

          <GlassPanel eyebrow="§4 · Cash-out" title="When the vault exits to qUSD" description="Once the verified oracle price is below this, the executor may sell all qETH for qUSD, within the slippage bound. The only exit it may take on its own.">
            <Tabs<CashKind>
              label="Cash-out rule"
              value={cashKind}
              onChange={setCashKind}
              items={[
                { id: "price-below", label: "Price below" },
                { id: "none", label: "Never" },
              ]}
            />
            <div className="clause-detail">
              {cashKind === "price-below" ? (
                <Field label={`Exit when ${ORACLE_PAIR} falls below`} unit="USD" hint="Empty means off. Stored on chain scaled by 1e8, like the oracle.">
                  <input type="number" min={0} step="0.01" value={cashPrice} onChange={(e) => setCashPrice(e.target.value)} placeholder="e.g. 2400.00" />
                </Field>
              ) : (
                <p className="muted">The agents never exit on their own; only you can withdraw.</p>
              )}
            </div>
          </GlassPanel>

          <GlassPanel eyebrow="§5 · Data budget" title="What the watcher may spend on data" description="Deposited into the agent's account on the QoreAgent L2. Each oracle tick is an x402 micro-payment from that balance, signed with the agent's ML-DSA-87 key and settled on L1 in batches.">
            <div className="budget-grid">
              <Field label="Cash in for the agent" unit="QOR" hint="AgentRollup.deposit(agent) on L1. Recorded in the mandate too.">
                <input type="number" min="0" max="50" step="0.01" value={budget} onChange={(e) => setBudget(e.target.value)} />
              </Field>
              <div className="clause-facts budget-facts">
                {agent && <AddressChip address={agent} label="agent" explorer={explorer} />}
                {tickQor !== undefined ? (
                  <span className="muted">
                    {tickQor} QOR per tick ({tickCap!.id}) · about <strong className="mono">{ticks ?? 0}</strong> ticks
                  </span>
                ) : (
                  <span className="muted">The gateway lists no oracle tick price.</span>
                )}
              </div>
            </div>
          </GlassPanel>

          <GlassPanel eyebrow="§6 · Expiry" title="When every permission ends" description="After this the vault refuses the executor's trades (MandateExpired).">
            <Field label="Expires after">
              <select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                {HOURS.map((h) => (
                  <option key={h} value={h}>
                    {hoursLabel(h)}
                  </option>
                ))}
              </select>
            </Field>
          </GlassPanel>

          <GlassPanel eyebrow="Funding · optional" title="Put tokens in the vault" description="An exact-amount approve, then the deposit, both from your wallet. Test tokens from the Wallet faucet; they carry no value.">
            <div className="grid2">
              <Field label="qUSD" unit="qUSD" hint={w?.balances?.tokens.qUSD ? `You hold ${formatUnits18(w.balances.tokens.qUSD)}` : undefined}>
                <input type="number" min="0" step="any" value={depositQusd} onChange={(e) => setDepositQusd(e.target.value)} placeholder="0" />
              </Field>
              <Field label="qETH" unit="qETH" hint={w?.balances?.tokens.qETH ? `You hold ${formatUnits18(w.balances.tokens.qETH)}` : undefined}>
                <input type="number" min="0" step="any" value={depositQeth} onChange={(e) => setDepositQeth(e.target.value)} placeholder="0" />
              </Field>
            </div>
            {vault && (
              <p className="muted">
                Your vault <AddressChip address={vault.address} plain explorer={explorer} /> holds {formatUnits18(vault.qUSD)} qUSD and {formatUnits18(vault.qETH)} qETH.
              </p>
            )}
          </GlassPanel>
        </div>

        <aside className="charter-seal">
          <GlassPanel tone="accent" eyebrow="What you sign" title="Mandate" as="div">
            <div className="seal-line">
              <Seal size={44} />
              <div>
                <span className="stat-label">draft digest · sha-256</span>
                <span className="hash digest" title={digest}>
                  {digest ? `${digest.slice(0, 18)}…${digest.slice(-8)}` : "…"}
                </span>
                <span className="muted small-note">Computed in this browser from the clauses; the chain stores the clauses themselves.</span>
              </div>
            </div>
            <ol className="clauses">
              <Clause n={1} text={pool ? <>Trade only pool <span className="hash">{pool.slice(0, 8)}…{pool.slice(-4)}</span></> : "Trade only the chosen pool"} by="AgentVault" />
              <Clause n={2} text={`At most ${maxPerTx} qUSD per trade, ${maxPerDay} qUSD per day`} by="AgentVault" />
              <Clause n={3} text={`Fill within ${(slippageBps / 100).toFixed(2)}% of the signed oracle`} by="AgentVault + pqcVerify" />
              <Clause n={4} text={cashKind === "price-below" && cashPrice ? `Exit to qUSD below ${cashPrice} USD` : "No automatic exit"} by="AgentVault" />
              <Clause n={5} text={`Spend up to ${budget || 0} QOR on data, from the agent's L2 balance`} by="AgentRollup" />
              <Clause n={6} text={`Everything ends after ${hoursLabel(hours)}`} by="AgentVault" />
            </ol>
            <h3>Never allowed</h3>
            <ul className="denied">
              <li>Read your keys, your recovery phrase or a provider's API key</li>
              <li>Withdraw from the vault: only you can</li>
              <li>Trade another pool, or past the caps and the slippage band</li>
            </ul>

            <h3>Executor</h3>
            {agent ? (
              <p className="muted executor-line">
                <AddressChip address={agent} label="agent" explorer={explorer} /> is the only account the vault lets trade.
              </p>
            ) : (
              <p className="banner bad">The backend reports no agent, so there is no executor to name.</p>
            )}

            <div className="seal-actions">
              {!connected ? (
                <ConnectInline />
              ) : (
                <>
                  {w!.wrongNetwork && <p className="banner bad">Your wallet is on another network. Switch it to QoreChain Diana (9800).</p>}
                  {error && <p className="banner bad">{error}</p>}
                  <Button variant="primary" type="submit" disabled={signing || !agent || Boolean(capError) || !pool || w!.wrongNetwork} loading={signing}>
                    {signing ? "Signing…" : serverSigned ? "Sign with the Demo wallet (server)" : "Sign the mandate in your wallet"}
                  </Button>
                  <span className={`signer-note${serverSigned ? " server" : ""}`}>
                    {serverSigned ? "The backend's dev wallet signs every step (server-signed). Connect QoreX to sign yourself." : `${w!.adapter!.name} asks you to approve each transaction below.`}
                  </span>
                </>
              )}
              {serverSigned && <PqBadge state={status.owner.pqcKey === "registered" ? "verified" : "unknown"} text={status.owner.pqcKey === "registered" ? "dev wallet key on chain" : "key not registered"} />}
            </div>

            {plan && <StepList steps={plan} explorer={explorer} />}
          </GlassPanel>
        </aside>
      </form>
    </>
  );
}

function ConnectInline() {
  const w = useOptionalWallet();
  if (!w) return <ButtonLink href="#/wallet">Connect a wallet</ButtonLink>;
  return (
    <div className="connect-inline">
      <span className="muted">Connect the wallet that will own the vault.</span>
      <div className="row">
        {w.wallets
          .filter((a) => !a.serverSigned)
          .map((a) => (
            <Button key={a.id} variant="primary" size="sm" onClick={() => void w.connect(a.id)} disabled={w.status === "connecting"}>
              Connect {a.name}
            </Button>
          ))}
        <Button size="sm" onClick={() => void w.connect("demo")} disabled={w.status === "connecting" || !w.config}>
          Demo wallet (server-signed)
        </Button>
      </div>
      {w.error && <p className="banner bad">{w.error}</p>}
    </div>
  );
}

const STEP_TONE: Record<MandateStep["status"], "ok" | "warn" | "bad" | "neutral" | "accent"> = { done: "ok", signing: "warn", failed: "bad", pending: "neutral", skipped: "neutral" };

function StepList({ steps, explorer }: { steps: MandateStep[]; explorer: string }) {
  return (
    <ol className="mandate-steps" aria-label="Signing steps">
      {steps.map((s, i) => (
        <li key={s.key} className={`step-${s.status}`}>
          <span className="clause-n">{i + 1}</span>
          <span className="step-body">
            <span className="step-title">{s.label}</span>
            <span className="muted step-call">{s.call}</span>
            {(s.hashes.length > 0 || s.signer || s.note) && (
              <span className="chain-facts">
                {s.hashes.map((h) => (
                  <TxLink key={h} hash={h} href={`${explorer}/tx/${h}`} />
                ))}
                {s.signer && <span className={`signer-tag${s.signer === "your wallet" ? "" : " server"}`}>{s.signer === "your wallet" ? "signed in your wallet" : "server-signed (Demo wallet)"}</span>}
                {s.note && s.key === "vault" && /^0x/.test(s.note) && <AddressChip address={s.note} label="vault" explorer={explorer} />}
              </span>
            )}
            {s.error && <span className="badmark step-error">{s.error}</span>}
          </span>
          <Pill tone={STEP_TONE[s.status]} pulse={s.status === "signing"}>
            {s.status === "signing" ? "waiting for the wallet" : s.status}
          </Pill>
        </li>
      ))}
    </ol>
  );
}

function Clause({ n, text, by }: { n: number; text: ReactNode; by: string }) {
  return (
    <li>
      <span className="clause-n">§{n}</span>
      <span className="clause-text">{text}</span>
      <span className="clause-by">
        <span>{by}</span>
        <Pill tone="ok">on chain</Pill>
      </span>
    </li>
  );
}

/** A static illustration of the band: the oracle line and the ribbon a fill must land in. */
function SlipBand({ bps }: { bps: number }) {
  const half = Math.min(26, 3 + (bps / 300) * 23);
  return (
    <svg className="slipband" viewBox="0 0 320 64" role="img" aria-label={`A fill must land within ${bps} basis points of the oracle price`} preserveAspectRatio="none">
      <rect x="0" y={32 - half} width="320" height={half * 2} fill="var(--wax-tint)" />
      <line x1="0" x2="320" y1={32 - half} y2={32 - half} stroke="var(--wax-line)" strokeDasharray="3 4" />
      <line x1="0" x2="320" y1={32 + half} y2={32 + half} stroke="var(--wax-line)" strokeDasharray="3 4" />
      <line x1="0" x2="320" y1="32" y2="32" stroke="var(--blush)" strokeWidth="1.5" />
      <circle cx="210" cy={32 - half * 0.5} r="3.5" fill="var(--verdigris)" />
      <circle cx="96" cy={Math.max(4, 32 - half - 9)} r="3.5" fill="var(--ember)" />
    </svg>
  );
}

/** sha-256 of the draft's canonical JSON, recomputed as the clauses change. */
function useDigest(draft: MandateDraft): string {
  const [hex, setHex] = useState("");
  const json = canonical(draft);
  useEffect(() => {
    let live = true;
    if (!crypto?.subtle) return;
    void crypto.subtle.digest("SHA-256", new TextEncoder().encode(json)).then((buf) => {
      if (live) setHex(`0x${[...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("")}`);
    });
    return () => {
      live = false;
    };
  }, [json]);
  return hex;
}

/** JSON with keys sorted at every depth, so equal drafts always hash the same. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}
