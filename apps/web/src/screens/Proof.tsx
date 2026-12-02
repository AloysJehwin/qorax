import { useMemo } from "react";
import type { Status, Task } from "../api.ts";
import { PROOFS } from "../recorded.ts";
import { AddressChip, EmptyState, GlassPanel, LiveFeed, PageHeader, PqBadge, TxLink, type FeedItem } from "../ui/index.ts";

/** Proof: every transaction of the runs in this console, and the setup on chain. */
export function ProofView({ status, tasks }: { status: Status; tasks: Task[] }) {
  const items = useMemo(
    () =>
      tasks.flatMap((t) =>
        (
          [
            t.fundUrl && { label: "Budget deposited in TaskEscrow", url: t.fundUrl, kind: "funded" },
            t.grantUrl && { label: "Grant recorded in PolicyManager", url: t.grantUrl, kind: "grant" },
            ...t.settlements.filter((s) => s.url).map((s) => ({ label: `${s.capability} settled against a verified receipt`, url: s.url!, kind: "settled", pq: true })),
            ...(t.anchored ?? []).map((a) => ({ label: `${a.name} sealed and minted as token #${a.tokenId}`, url: a.explorer, kind: "minted", pq: true })),
            t.closeUrl && { label: "Unused budget refunded", url: t.closeUrl, kind: "refund" },
          ].filter(Boolean) as { label: string; url: string; kind: string; pq?: boolean }[]
        ).map(
          (l, i): FeedItem => ({
            id: `${t.id}-${i}`,
            kind: l.kind,
            tone: l.kind === "settled" || l.kind === "minted" ? "ok" : "neutral",
            stamp: <span className="hash">{t.id.slice(0, 8)}</span>,
            title: l.label,
            meta: (
              <>
                {l.pq && <PqBadge text={l.kind === "minted" ? "✓ agent signature checked by pqcVerify" : "✓ receipt checked by pqcVerify"} />}
                <TxLink href={l.url} label="transaction" />
              </>
            ),
          }),
        ),
      ),
    [tasks],
  );
  return (
    <>
      <PageHeader eyebrow="Chain · Proof" title="Proof" meta={<AddressChip address={status.escrow} label="TaskEscrow" explorer={status.network.explorer} />}>
        Everything this console did, as transactions anyone can open on the explorer.
      </PageHeader>
      <div className="board proof-board">
        <GlassPanel eyebrow="Your runs" title="Transactions">
          <LiveFeed
            items={items}
            label="Your transactions"
            empty={
              <EmptyState title="No transaction from this browser yet" compact>
                Approve a data budget on New mandate; its deposit, grant, settlements, mint and refund appear here.
              </EmptyState>
            }
          />
        </GlassPanel>
        <GlassPanel eyebrow={`Setup on ${status.network.chainId}`} title="Keys and contracts">
          <ul className="proof-list fill">
            {PROOFS.map((p) => (
              <li key={p.label}>
                <div>
                  <strong>{p.label}</strong>
                  <span className="muted">{p.detail}</span>
                </div>
                <TxLink href={p.link} label="open" />
              </li>
            ))}
          </ul>
        </GlassPanel>
      </div>
    </>
  );
}
