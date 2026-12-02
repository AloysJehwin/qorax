import { useEffect, useState } from "react";
import type { Status } from "../api.ts";
import { rdkRollups, rdkSource } from "../data/rdk.ts";
import { AGENT_ROLLUP_V1, MEASURED_L2_COST, costPerCharge, weiToQorNumber } from "../data/guardianApi.ts";
import { sources, useLoadable, useSourcesVersion, type L2Batch, type L2Challenge, type L2Info, type L2Receipt, type L2Source, type L2Status, type L2Withdrawal } from "../data/sources.ts";
import { useOptionalWallet } from "../wallet/index.ts";
import {
  AddressChip,
  BlockHeight,
  Countdown,
  EmptyState,
  Field,
  GlassPanel,
  Hash,
  PageHeader,
  Pill,
  Skeleton,
  Stat,
  Tabs,
  TxLink,
  formatInt,
  shortHash,
  timeAgo,
} from "../ui/index.ts";

type View = "qorax" | "rdk";

/** final: verdigris; still inside its challenge window: brass; challenged or refused: ember. */
export const batchTone = (status: string) =>
  /^final/.test(status) ? "ok" : /submitted|pending|anchored|posted|sequenced/.test(status) ? "warn" : /challeng|reject|invalid|revert/.test(status) ? "bad" : "neutral";

/**
 * L2: an explorer for the QoreAgent L2, the optimistic rollup that settles the agents' x402
 * micro-payments on QoreChain (AgentRollup, docs/l2.md), read from its sequencer through
 * /api/l2. The x/rdk view reads every rollup registered on QoreChain's native module.
 */
export function L2({ status }: { status: Status }) {
  useSourcesVersion();
  const qorax = sources.l2();
  const [view, setView] = useState<View>(qorax ? "qorax" : "rdk");
  useEffect(() => {
    if (qorax) setView("qorax");
  }, [qorax]);
  return (
    <>
      <PageHeader
        eyebrow="Chain · L2"
        title="QoreAgent L2"
        meta={
          <Tabs<View>
            label="Rollup source"
            value={view}
            onChange={setView}
            items={[
              { id: "qorax", label: "QoreAgent L2" },
              { id: "rdk", label: "x/rdk explorer · live" },
            ]}
          />
        }
      >
        Every oracle tick the agents buy is an x402 micro-payment on this L2: an instant ML-DSA-87 receipt from the sequencer, then one voucher per payer and payee in the
        next batch on L1, open to challenge until final. A watchtower re-executes every batch.
      </PageHeader>
      {view === "qorax" ? <QoraxL2 source={qorax} status={status} /> : <RdkExplorer />}
    </>
  );
}

/* ------------------------------------------------------------------ QoreAgent L2 (AgentRollup) */

type Who = "agent" | "gateway" | "you";

function QoraxL2({ source, status }: { source?: L2Source; status: Status }) {
  const w = useOptionalWallet();
  const reason = "No L2 source.";
  const explorer = status.network.explorer;
  const info = useLoadable<L2Info>(source ? () => source.info() : undefined, reason, [source], 60000);
  const seq = useLoadable<L2Status>(source?.status ? () => source.status!() : undefined, reason, [source], 10000);
  const batches = useLoadable<L2Batch[]>(source ? () => source.batches() : undefined, reason, [source], 10000);
  const challenges = useLoadable<L2Challenge[]>(source?.challenges ? () => source.challenges!() : undefined, reason, [source], 30000);
  const withdrawals = useLoadable<L2Withdrawal[]>(source?.withdrawals ? () => source.withdrawals!() : undefined, reason, [source, w?.address?.evm], 15000);
  const accounts: Record<Who, string | undefined> = { agent: status.agent?.evm, gateway: status.provider, you: w?.address?.evm };
  const [who, setWho] = useState<Who>("agent");
  const addr = accounts[who];
  const receipts = useLoadable<L2Receipt[]>(source?.receiptsOf && addr ? () => source.receiptsOf!(addr) : undefined, who === "you" ? "Connect a wallet to see your own receipts." : "No account.", [source, addr], 10000);
  const windowSec = info.state === "ready" ? info.data.challengeWindowSec : undefined;
  const pending = batches.state === "ready" ? batches.data.filter((b) => b.status === "pending" && b.finalTime).sort((a, b) => a.finalTime! - b.finalTime!)[0] : undefined;
  const cost = batches.state === "ready" ? costPerCharge(batches.data) : undefined;
  const unreachable = info.state === "awaiting" || info.state === "error";

  return (
    <>
      {unreachable && (
        <p className="banner warn">
          {info.state === "awaiting" ? info.reason : info.error} The sequencer's API is mounted at <code>/api/l2</code> when the backend runs with <code>L2_SEQUENCER=on</code>. The x/rdk
          tab reads QoreChain directly.
        </p>
      )}
      {info.state === "ready" && info.data.simulated && <p className="banner warn">Settlement layer simulated.</p>}
      <GlassPanel className="ledger" aria-label="L2 summary">
        <div className="stats-row">
          <Stat
            label="Batches on L1"
            value={batches.state === "ready" ? formatInt(batches.data.length) : undefined}
            awaitingText={unreachable ? "not reachable" : "reading"}
            foot={seq.state === "ready" && seq.data.tip !== null ? <span>tip #{seq.data.tip}</span> : undefined}
          />
          <Stat
            label="Waiting for a batch"
            value={seq.state === "ready" ? formatInt(seq.data.pendingPayments) : undefined}
            unit="payments"
            awaitingText={unreachable ? "not reachable" : "reading"}
            foot={seq.state === "ready" ? <span>{formatInt(seq.data.receipts)} receipts since start</span> : undefined}
          />
          <Stat
            label="Next finality"
            value={pending?.finalTime ? <Countdown until={pending.finalTime} /> : batches.state === "ready" ? "all final" : undefined}
            awaitingText={unreachable ? "not reachable" : "reading"}
            foot={windowSec !== undefined ? <span>{windowSec} s challenge window</span> : undefined}
          />
          <Stat
            label="Cost per charge"
            value={cost?.perChargeQor !== undefined ? `≤ ${cost.perChargeQor.toFixed(4)}` : undefined}
            unit="QOR"
            awaitingText={unreachable ? "not reachable" : "no fee data"}
            foot={cost?.perChargeQor !== undefined ? <span>{formatInt(cost.payments)} payments, {cost.batches} batches · L1 escrow 0.029</span> : <span>measured: 0.00107 at 50/batch</span>}
          />
          <Stat
            label="Upheld challenges"
            value={challenges.state === "ready" ? challenges.data.filter((c) => c.status === "upheld").length : undefined}
            awaitingText={unreachable ? "not reachable" : "reading"}
            foot={<span>incl. the previous contract</span>}
          />
        </div>
      </GlassPanel>

      <div className="board ql2-board">
        <GlassPanel
          eyebrow="Batches"
          title="Settled to L1"
          className="a-batches"
          description={
            info.state === "ready" ? (
              <span className="chain-facts">
                <AddressChip address={info.data.rollupId} label="AgentRollup v2" explorer={explorer} />
                {info.data.cosmosChainId && <Pill tone="ok">accepts QoreX signatures</Pill>}
                {info.data.sequencerId && <span className="muted">sequencer {shortHash(info.data.sequencerId, 4)} · bonded ML-DSA-87 key</span>}
              </span>
            ) : undefined
          }
        >
          {batches.state === "ready" ? (
            batches.data.length ? (
              <QoraxBatchTable batches={batches.data} explorer={explorer} />
            ) : (
              <EmptyState title="No batch yet" compact>
                The sequencer posts a batch when payments are pending (or on flush).
              </EmptyState>
            )
          ) : (
            <Awaiting what="GET /api/l2/batches" state={batches} />
          )}
          {seq.state === "ready" && seq.data.blockedBy && <p className="banner bad">The sequencer is waiting: {seq.data.blockedBy}</p>}
        </GlassPanel>

        <GlassPanel
          eyebrow="Receipts"
          title="Micro-payments"
          className="a-receipts"
          description="Each receipt is signed by the sequencer's bonded ML-DSA-87 key and checked by the payee before it serves the call."
        >
          <div className="receipts-head">
            <Tabs<Who>
              label="Whose receipts"
              value={who}
              onChange={setWho}
              items={[
                { id: "agent", label: "Agent" },
                { id: "gateway", label: "Gateway" },
                { id: "you", label: "You" },
              ]}
            />
            {addr && <AddressChip address={addr} label={who === "gateway" ? "provider" : who} explorer={explorer} />}
          </div>
          {receipts.state === "ready" ? (
            receipts.data.length ? (
              <ul className="kv fill receipts">
                {receipts.data.slice(0, 80).map((r) => (
                  <li key={r.id}>
                    <span>
                      <span className="mono">{(weiToQorNumber(r.amountWei ?? "0") || Number(r.amountUqor) / 1e6).toFixed(4)} QOR</span>{" "}
                      <span className="muted">
                        {r.capability ?? ""} · {r.payer.toLowerCase() === addr?.toLowerCase() ? "paid" : "earned"} · {timeAgo(r.at)}
                      </span>
                    </span>
                    <span className="chain-facts">
                      <Hash value={r.id} chars={4} />
                      {r.status && <Pill tone={batchTone(r.status)}>{r.status}</Pill>}
                      {r.batchIndex !== undefined && <span className="mono muted">#{r.batchIndex}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState title="No receipt for this account" compact>
                The sequencer keeps the receipts it signed since it started; older payments are in the batches' calldata.
              </EmptyState>
            )
          ) : (
            <Awaiting what={`GET /api/l2/receipts/${addr ?? "<address>"}`} state={receipts} />
          )}
        </GlassPanel>

        <GlassPanel
          eyebrow="Challenges · watchtower"
          title="Fraud proofs"
          className="a-challenges"
          description="The watchtower holds only an L1 reader and its own writer: it rebuilds every batch from L1 calldata, re-executes it, and challenges the first bad step. The contract re-runs that step, pqcVerify included."
        >
          {challenges.state === "ready" ? (
            <ul className="kv fill">
              {challenges.data.map((c) => (
                <li key={c.id} className="challenge">
                  <span>
                    batch <span className="mono">#{c.batchIndex}</span> <Pill tone={c.status === "upheld" ? "bad" : c.status === "open" ? "warn" : "ok"}>{c.status}</Pill>{" "}
                    {c.contract === "previous" ? <Pill>previous contract (v1)</Pill> : <Pill tone="accent">current contract</Pill>}
                    {c.reason && <span className="muted challenge-reason">{c.reason}</span>}
                  </span>
                  <span className="chain-facts">
                    {c.challenger ? <AddressChip address={c.challenger} plain /> : c.contract === "previous" ? <AddressChip address={status.owner.evm} label="relayed by owner" plain /> : null}
                    {c.rollup && <AddressChip address={c.rollup} label={c.rollup.toLowerCase() === AGENT_ROLLUP_V1.toLowerCase() ? "v1" : "rollup"} plain explorer={explorer} />}
                    {c.tx && <TxLink hash={c.tx} href={`${explorer}/tx/${c.tx}`} label="challenge" />}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <Awaiting what="GET /api/l2/batches (rejected batches)" state={challenges} />
          )}
        </GlassPanel>

        <GlassPanel eyebrow="Withdrawals" title="Exits to L1" className="a-exits" description="An exit is claimable once its batch is final; anyone may relay the claim, and the money goes to the recipient the account signed.">
          {withdrawals.state === "ready" ? (
            withdrawals.data.length ? (
              <ul className="kv fill">
                {withdrawals.data.map((x) => (
                  <li key={x.id}>
                    <span>
                      <span className="mono">{(Number(x.amountUqor) / 1e6).toFixed(4)} QOR</span> <span className="muted">exit {x.exitId ?? x.id}</span> → <AddressChip address={x.to} plain />
                    </span>
                    <span className="chain-facts">
                      <Pill tone={x.status === "claimed" ? "ok" : x.status === "claimable" ? "accent" : "warn"}>{x.status}</Pill>
                      {x.status === "pending" && x.claimableAt && <Countdown until={x.claimableAt} doneLabel="claimable" />}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState title="No exit for the followed accounts" compact>
                Withdraw from your L2 balance on the Wallet screen; QoreX signs it.
              </EmptyState>
            )
          ) : (
            <Awaiting what="GET /api/l2/exits/<address>" state={withdrawals} />
          )}
        </GlassPanel>

        <GlassPanel
          eyebrow="Cost"
          title="What a charge costs on L1"
          className="a-cost"
          description={
            <>
              Measured on the testnet on {MEASURED_L2_COST.measuredOn} at {MEASURED_L2_COST.measuredAt} ({MEASURED_L2_COST.source}). A batch costs about {MEASURED_L2_COST.batchQor} QOR whatever it
              carries, so the cost per charge falls with the payments per batch.
            </>
          }
        >
          <div className="scroll-x">
            <table className="data">
              <thead>
                <tr>
                  <th>Run</th>
                  <th className="r">Payments</th>
                  <th className="r">Batches</th>
                  <th className="r">QOR per charge</th>
                  <th>vs L1 escrow ({MEASURED_L2_COST.l1ChargeQor})</th>
                </tr>
              </thead>
              <tbody>
                {MEASURED_L2_COST.rows.map((r) => (
                  <tr key={r.label}>
                    <td>
                      {r.label} <span className="muted">· measured</span>
                    </td>
                    <td className="r mono">{r.payments}</td>
                    <td className="r mono">{r.batches}</td>
                    <td className="r mono">{r.perChargeQor}</td>
                    <td>{r.vsL1}</td>
                  </tr>
                ))}
                {cost?.perChargeQor !== undefined && (
                  <tr className="on">
                    <td>
                      Batches listed above <span className="muted">· live, from their L1 fees; a batch rebuilt from L1 counts one payment per voucher, so this is an upper bound</span>
                    </td>
                    <td className="r mono">{cost.payments}</td>
                    <td className="r mono">{cost.batches}</td>
                    <td className="r mono">≤ {cost.perChargeQor.toFixed(5)}</td>
                    <td>
                      {cost.perChargeQor <= MEASURED_L2_COST.l1ChargeQor
                        ? `${(MEASURED_L2_COST.l1ChargeQor / cost.perChargeQor).toFixed(1)}x cheaper`
                        : `${(cost.perChargeQor / MEASURED_L2_COST.l1ChargeQor).toFixed(1)}x dearer (few payments per batch)`}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </GlassPanel>

      </div>
    </>
  );
}

function QoraxBatchTable({ batches, explorer }: { batches: L2Batch[]; explorer: string }) {
  return (
    <div className="scroll-x">
      <table className="data">
        <thead>
          <tr>
            <th>Batch</th>
            <th>Status</th>
            <th className="r">Ops</th>
            <th className="r">Payments</th>
            <th>State root</th>
            <th>Posted on L1</th>
            <th>Final</th>
            <th className="r">Gas</th>
            <th className="r">Fee</th>
          </tr>
        </thead>
        <tbody>
          {batches.map((b) => (
            <tr key={b.index}>
              <td className="mono">#{b.index}</td>
              <td>
                <Pill tone={batchTone(b.status)} dot>
                  {b.status}
                </Pill>
              </td>
              <td className="r mono">{b.txCount}</td>
              <td className="r mono">
                {b.payments ?? <span title="Rebuilt from L1: the batch carries one cumulative voucher per payer and payee, and the number of payments behind it is not on chain.">—</span>}
              </td>
              <td>
                <Hash value={b.stateRoot} chars={5} copy />
              </td>
              <td>
                {b.l1Tx ? <TxLink hash={b.l1Tx} href={b.l1TxUrl ?? `${explorer}/tx/${b.l1Tx}`} /> : <span className="muted">—</span>}
                {b.submittedTime ? <span className="muted"> · {timeAgo(b.submittedTime * 1000)}</span> : null}
              </td>
              <td>
                {b.status === "rejected" ? (
                  <span className="badmark">never</span>
                ) : b.status === "pending" && b.finalTime ? (
                  <Countdown until={b.finalTime} doneLabel="final" />
                ) : b.finalTime ? (
                  <span className="muted nowrap">{timeAgo(b.finalTime * 1000)}</span>
                ) : (
                  "—"
                )}
              </td>
              <td className="r mono">{b.gasUsed ? formatInt(Number(b.gasUsed)) : "—"}</td>
              <td className="r mono">{b.feeWei ? `${weiToQorNumber(b.feeWei).toFixed(4)}` : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Awaiting({ what, state }: { what: string; state: { state: string; reason?: string; error?: string } }) {
  return (
    <EmptyState title={state.state === "loading" ? "Reading…" : state.state === "error" ? "Could not read" : "Not reachable"} compact>
      {state.state === "loading" ? (
        <code>{what}</code>
      ) : (
        <>
          {state.state === "error" ? state.error : state.reason} Expects <code>{what}</code>.
        </>
      )}
    </EmptyState>
  );
}

/* ------------------------------------------------------------------ x/rdk explorer (real) */

function RdkExplorer() {
  const rollups = useLoadable<L2Info[]>(rdkRollups, "", [], 60000);
  const [id, setId] = useState<string>();
  const list = rollups.state === "ready" ? rollups.data : [];
  const chosen = list.find((r) => r.rollupId === id) ?? list.find((r) => r.status === "active" && r.executionVm === "qledger-v1") ?? list[0];
  const batches = useLoadable<L2Batch[]>(chosen ? () => rdkSource(chosen.rollupId).batches() : undefined, "Pick a rollup.", [chosen?.rollupId], 15000);

  if (rollups.state !== "ready")
    return (
      <GlassPanel>{rollups.state === "error" ? <p className="banner bad">x/rdk unreachable: {rollups.error}</p> : <Skeleton lines={6} height={14} />}</GlassPanel>
    );
  const active = list.filter((r) => r.status === "active").length;
  const finalized = batches.state === "ready" ? batches.data.filter((b) => b.status === "finalized").length : undefined;
  return (
    <>
      <GlassPanel className="ledger" aria-label="x/rdk summary">
        <div className="stats-row">
          <Stat label="Rollups registered" value={list.length} foot={<span>{active} active</span>} />
          <Stat label="Batches" value={batches.state === "ready" ? batches.data.length : undefined} awaitingText="reading" foot={chosen && <span className="mono">{chosen.rollupId}</span>} />
          <Stat label="Finalized" value={finalized} awaitingText="reading" />
          <Stat label="Challenge window" value={chosen?.challengeWindowSec} unit="s" />
          <Stat label="Txs in batches" value={batches.state === "ready" ? formatInt(batches.data.reduce((s, b) => s + b.txCount, 0)) : undefined} awaitingText="reading" />
        </div>
      </GlassPanel>

      <div className="board l2-board">
        <GlassPanel
          eyebrow="x/rdk · read-only"
          title={chosen?.rollupId ?? "Rollup"}
          className="a-batches"
          actions={
            <Field label="Rollup" className="inline-field">
              <select value={chosen?.rollupId} onChange={(e) => setId(e.target.value)}>
                {list.map((r) => (
                  <option key={r.rollupId} value={r.rollupId}>
                    {r.rollupId} · {r.status}
                  </option>
                ))}
              </select>
            </Field>
          }
        >
          {chosen && (
            <div className="chain-facts rollup-facts">
              {chosen.creator && <AddressChip address={chosen.creator} label="creator" />}
              <Pill tone={chosen.status === "active" ? "ok" : "neutral"} dot>
                {chosen.status}
              </Pill>
              {chosen.executionVm && <Pill>{chosen.executionVm}</Pill>}
              {chosen.da && <Pill>DA {chosen.da}</Pill>}
              {chosen.createdHeight && <BlockHeight value={chosen.createdHeight} label="created" />}
            </div>
          )}
          {batches.state === "ready" ? (
            batches.data.length ? (
              <BatchTable batches={batches.data} windowSec={chosen?.challengeWindowSec ?? 3600} />
            ) : (
              <EmptyState title="No batch submitted yet" compact>
                This rollup is registered but has not posted a batch to QoreChain.
              </EmptyState>
            )
          ) : batches.state === "error" ? (
            <p className="banner bad">{batches.error}</p>
          ) : (
            <Skeleton lines={5} height={14} />
          )}
        </GlassPanel>
        <GlassPanel eyebrow="x/rdk · read-only" title="Registered rollups" className="a-rollups" description={`${list.length} on ${"qorechain-diana"}, newest first.`}>
          <div className="scroll-x">
            <table className="data rollups">
              <thead>
                <tr>
                  <th>Rollup</th>
                  <th>Status</th>
                  <th className="r">Created</th>
                </tr>
              </thead>
              <tbody>
                {list.map((r) => (
                  <tr key={r.rollupId} className={r.rollupId === chosen?.rollupId ? "on" : undefined}>
                    <td>
                      <button type="button" className="linkish" onClick={() => setId(r.rollupId)} aria-current={r.rollupId === chosen?.rollupId}>
                        {r.rollupId}
                      </button>
                    </td>
                    <td>
                      <Pill tone={r.status === "active" ? "ok" : "neutral"}>{r.status}</Pill>
                    </td>
                    <td className="r">{r.createdHeight ? <BlockHeight value={r.createdHeight} label="" /> : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </GlassPanel>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ batch table */

function BatchTable({ batches, windowSec }: { batches: L2Batch[]; windowSec: number }) {
  return (
    <div className="scroll-x">
      <table className="data">
        <thead>
          <tr>
            <th>Batch</th>
            <th>Status</th>
            <th className="r">Txs</th>
            <th>State root</th>
            <th>Data hash</th>
            <th>Submitted</th>
            <th>Final</th>
          </tr>
        </thead>
        <tbody>
          {batches.map((b) => (
            <tr key={b.index}>
              <td className="mono">#{b.index}</td>
              <td>
                <Pill tone={batchTone(b.status)} dot>
                  {b.status}
                </Pill>
              </td>
              <td className="r mono">{b.txCount}</td>
              <td>
                <Hash value={b.stateRoot} chars={6} copy />
              </td>
              <td>
                <Hash value={b.dataHash} chars={4} />
              </td>
              <td>
                <BlockHeight value={b.submittedHeight} label="" />
              </td>
              <td>
                {b.finalizedHeight ? (
                  <BlockHeight value={b.finalizedHeight} label="" />
                ) : b.submittedTime ? (
                  <Countdown until={b.submittedTime + windowSec} doneLabel="due" />
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
