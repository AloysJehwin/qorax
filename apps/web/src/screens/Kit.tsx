import { useMemo, useState } from "react";
import { ESCROW, PROOFS, TASK } from "../recorded.ts";
import {
  AddressChip,
  AwaitingPill,
  BlockHeight,
  Button,
  ChainBadge,
  EmptyState,
  Field,
  GlassPanel,
  Hash,
  LiveFeed,
  PageHeader,
  Pill,
  PqBadge,
  PriceChart,
  Seal,
  Skeleton,
  Sparkline,
  Stat,
  Tabs,
  Toggle,
  TxLink,
  useChainHead,
  useToast,
} from "../ui/index.ts";

const TOKENS: [string, string][] = [
  ["--cellar", "ground"],
  ["--parchment", "ink"],
  ["--rose", "secondary"],
  ["--sand", "labels"],
  ["--dust", "meta"],
  ["--wax", "action"],
  ["--blush", "accent ink"],
  ["--verdigris", "verified (sage)"],
  ["--brass", "attention (ochre)"],
  ["--ember", "refused (brick)"],
];

/**
 * #/kit: every design-system component in one place, for wave-2 wiring and review. Chain
 * values (addresses, tx hashes, block height) are real; the chart, sparkline and feed rows
 * are synthetic specimens and say so. Not linked from the navigation.
 */
export function Kit() {
  const toast = useToast();
  const head = useChainHead();
  const [tab, setTab] = useState<"one" | "two" | "three">("one");
  const [on, setOn] = useState(true);
  const synthetic = useMemo(() => {
    const t0 = Date.UTC(2026, 11, 2, 9, 0, 0);
    return Array.from({ length: 60 }, (_, i) => ({ t: t0 + i * 60_000, price: 100 + 3 * Math.sin(i / 7) + 1.2 * Math.sin(i / 2.3) }));
  }, []);
  const settle = PROOFS[5]!.link;
  return (
    <>
      <PageHeader eyebrow="Design system" title="Component kit" meta={<Pill tone="warn" dot>specimens: synthetic values are labelled</Pill>}>
        The tokens and components every screen is built from. Addresses, transactions and the block height here are real; chart and feed values are synthetic.
      </PageHeader>
      <div className="board kit-board">
        <GlassPanel eyebrow="Tokens" title="Palette">
          <ul className="swatches">
            {TOKENS.map(([v, role]) => (
              <li key={v}>
                <span className="swatch" style={{ background: `var(${v})` }} />
                <span>
                  <code>{v}</code>
                  <span className="muted"> {role}</span>
                </span>
              </li>
            ))}
          </ul>
        </GlassPanel>

        <GlassPanel eyebrow="Actions" title="Buttons, pills, tabs">
          <div className="kit-row">
            <Button variant="primary" icon="mandate">
              Primary
            </Button>
            <Button icon="refresh">Secondary</Button>
            <Button variant="ghost">Ghost</Button>
            <Button variant="danger">Revoke</Button>
            <Button variant="primary" loading>
              Signing…
            </Button>
            <Button disabled>Disabled</Button>
            <Button size="sm">Small</Button>
          </div>
          <div className="kit-row">
            <Pill>neutral</Pill>
            <Pill tone="ok" dot>
              finalized
            </Pill>
            <Pill tone="warn" dot>
              in window
            </Pill>
            <Pill tone="bad" dot>
              refused
            </Pill>
            <Pill tone="accent" pulse>
              running
            </Pill>
            <AwaitingPill />
          </div>
          <Tabs label="Specimen tabs" value={tab} onChange={setTab} items={[{ id: "one", label: "Segmented" }, { id: "two", label: "Tabs" }, { id: "three", label: "Keyboard" }]} />
          <div className="kit-row" style={{ marginTop: 12 }}>
            <Toggle checked={on} onChange={setOn} label="Toggle" description="role=switch, keyboard and focus ring" />
          </div>
          <div className="kit-row">
            <Button onClick={() => toast({ tone: "ok", title: "Toast", body: "Bottom-right, polite to screen readers.", txUrl: settle })}>Show a toast</Button>
          </div>
        </GlassPanel>

        <GlassPanel eyebrow="Chain" title="On-chain primitives (real values)">
          <div className="kit-stack">
            <ChainBadge />
            <AddressChip address={ESCROW} label="TaskEscrow" />
            <AddressChip address="qor1mluuy0te6j5fg56p4tfg4s645jczemqn7laxrx" label="rollup creator" />
            <span className="kit-row">
              <TxLink href={settle} label="pqcVerify settlement" /> <Hash value={TASK} chars={6} copy />
            </span>
            {head.block && <BlockHeight value={head.block} label="head" />}
            <span className="kit-row">
              <PqBadge />
              <PqBadge state="pending" />
              <PqBadge state="failed" />
              <PqBadge state="unknown" />
            </span>
            <span className="kit-row">
              <Seal size={44} />
              <span className="muted">The seal: a lattice in wax, the signature mark.</span>
            </span>
          </div>
        </GlassPanel>

        <GlassPanel eyebrow="Figures" title="Stat" className="kit-wide">
          <div className="stats-row">
            <Stat hero label="Hero figure" value="1,024.50" unit="qUSD" delta={{ value: "2.4%", direction: "up" }} foot={<span>synthetic</span>} />
            <Stat label="With delta" value="37" delta={{ value: "3", direction: "down", good: true }} foot={<span>synthetic</span>} />
            <Stat label="Awaiting" awaitingText="vault · wave 2" />
            <Stat label="Live block" value={head.block?.toLocaleString("en-US")} awaitingText="connecting" />
          </div>
        </GlassPanel>

        <GlassPanel eyebrow="Charts · synthetic series" title="PriceChart with a ±0.5% mandate band" className="kit-wide">
          <PriceChart
            points={synthetic}
            bandPct={0.5}
            trades={[
              { t: synthetic[20]!.t, price: synthetic[20]!.price * 1.002, ok: true },
              { t: synthetic[44]!.t, price: synthetic[44]!.price * 1.008, ok: false },
            ]}
            label="Synthetic price series"
            unit="units"
          />
          <div className="kit-row">
            <Sparkline values={synthetic.map((p) => p.price)} label="Synthetic sparkline" width={160} />
            <Sparkline values={synthetic.map((p) => -p.price)} tone="ok" label="Synthetic sparkline, sage" width={160} />
          </div>
        </GlassPanel>

        <GlassPanel eyebrow="Feed · synthetic rows" title="LiveFeed">
          <LiveFeed
            label="Specimen feed"
            items={[
              { id: "a", at: Date.UTC(2026, 11, 2, 9, 1), kind: "tick", tone: "ok", title: "Signed tick, verified", meta: <PqBadge /> },
              { id: "b", at: Date.UTC(2026, 11, 2, 9, 2), kind: "rebalance", tone: "accent", title: "Executor proposal inside the band" },
              { id: "c", at: Date.UTC(2026, 11, 2, 9, 3), kind: "refused", tone: "bad", title: "Fill outside the band refused by the vault" },
              { id: "d", at: Date.UTC(2026, 11, 2, 9, 4), kind: "info", title: "Plain row" },
            ]}
          />
        </GlassPanel>

        <GlassPanel eyebrow="Forms" title="Field">
          <Field label="Max per transaction" unit="qUSD" hint="Hint text sits under the control.">
            <input type="number" defaultValue={250} />
          </Field>
          <Field label="With an error" error="The daily cap is below the per-transaction cap.">
            <input defaultValue="100" />
          </Field>
        </GlassPanel>

        <GlassPanel eyebrow="States" title="Empty and loading">
          <EmptyState title="Awaiting data" compact>
            Every placeholder says what it waits for and who wires it.
          </EmptyState>
          <div style={{ marginTop: 16 }}>
            <Skeleton lines={3} height={12} />
          </div>
        </GlassPanel>
      </div>
    </>
  );
}
