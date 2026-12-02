# Console design system

This page describes the console's design system (`apps/web`) for **Qorax Liquidity Guardian**: post-quantum agents that watch a pool and act only inside a signed on-chain mandate. It covers the tokens, the components and their props, the layout rules, and the data layer that connects the screens to the Guardian runner, the QoreAgent L2 and the chain.

Screenshots are in [`docs/ui/`](ui/), named `<screen>-<width>.jpg`:

- **Widths:** 1440, 1920, and 375 (rendered at 2×).
- **Screens:** `guardian`, `mandate`, `live`, `l2`, `proof`, `market`, `wallet`, `security`, `studio`, `developers`, `kit` and `recorded`.
- **Data:** `guardian`, `mandate`, `live`, `l2` and `wallet` were retaken on 2 Dec 2026 (wave 4) against a local control API with the L2 sequencer mounted (`L2_SEQUENCER=on`, batch timer off; it posted nothing), the Demo wallet (server-signed) connected, and the live Diana chain. The Guardian runner's endpoints were not deployed in that build, so their panels show the "backend not reachable" state. The other screens are from the hosted backend's read-only data, taken earlier the same day.

The kit page at `#/kit` shows every component. It is not linked from the navigation.

## Direction

- **Web3 first.** Every screen shows what makes it on-chain:
  - addresses (with a blockie identicon, copy, explorer link);
  - transaction hashes, block heights and the live chain head;
  - ML-DSA-87 signatures and what verified them;
  - contracts named as the enforcer of each rule.

  Generic SaaS form cards are gone. The permission card is now a charter of numbered clauses, each naming its contract.
- **Muted, "stale" burgundy.** The palette uses dusty wine, oxblood and mauve-grey on a dark aubergine-grey ground. There is one accent (the wax), and the status colours are low-chroma: sage, ochre and brick. Glass is kept subtle.
- **One font.** The system UI stack is used everywhere, with no web fonts and no monospace family. Addresses, hashes, amounts and block numbers use `font-variant-numeric: tabular-nums` and a little tracking so that they still line up.
- **Full page.**
  - There is no centred column. Content fills the viewport with a 16–24 px gutter.
  - Each screen's main grid (`.board`) takes the remaining height and gains columns as the width grows (1 → 2 → 3 → 4).
  - Rows stretch to the bottom. Feeds and long lists scroll inside their panel, and empty states fill their cell.
- **Signature element: the seal.** It is a wax seal whose face is a small 2-D lattice, the structure ML-DSA's security rests on. It appears in five places:
  - the brand mark and favicon;
  - every `PqBadge`;
  - the mandate's "What you sign" digest;
  - sealed ERC-721 deliverables;
  - empty states.

  The same lattice shows faintly as a dot grid behind the console.

The user's feedback in this wave replaced the first draft's Google Fonts (a serif display face and a mono face) and its saturated palette with the system stack and the muted tokens below. It also replaced the 1360 px content column with full-width boards.

## Tokens (`apps/web/src/ui/tokens.css`)

| Token | Hex / value | Role |
|---|---|---|
| `--cellar` | `#141015` | page ground (dark aubergine-grey) |
| `--glass-1` / `-2` / `-3` | `rgba(236,222,228,.025 / .042 / .065)` | panel fills, a few percent apart |
| `--well` | `rgba(6,3,6,.38)` | inset wells: inputs, code, the digest |
| `--hair-soft` / `--hair` / `--hair-strong` | `rgba(236,222,228,.05 / .08 / .14)` | hairline borders |
| `--parchment` | `#ece4e6` | primary ink |
| `--rose` | `#c7b3b9` | secondary ink (mauve-grey) |
| `--sand` | `#ab9aa0` | labels, eyebrows |
| `--dust` | `#928489` | meta, timestamps |
| `--wax` / `--wax-hi` | `#7a3a4c` / `#874456` | the accent: primary action fill, hover |
| `--wax-deep` | `#4a2430` | seal ground |
| `--wax-tint` / `--wax-line` | `rgba(122,58,76,.2)` / `rgba(196,128,146,.38)` | accent tint and border |
| `--blush` | `#d3a3ae` | accent ink: links, active nav, the seal |
| `--verdigris` | `#98b59f` | sage: verified, finalized, enforced today |
| `--brass` | `#c4a77a` | ochre: in a challenge window, awaiting |
| `--ember` | `#c98c84` | brick: refused, failed |
| `--font-ui` | `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif` | the only family |
| type scale | 11 · 12 · 14 · 16 · 18 · 22 · 28 · 32 px | 14 px base, ratio about 1.25 |
| space | 4 · 8 · 12 · 16 · 20 · 24 · 32 · 40 · 48 px | 4 px grid |
| radius | chip 6 · control 8 · panel 14 · pill 999 | concentric: panel = control + 6 |
| motion | `cubic-bezier(.23,1,.32,1)`, 140 / 200 ms | only transform and opacity animate |

**Contrast** is WCAG 2.1, computed (all inks pass AA for body text):

| Ink | On `--cellar` |
|---|---|
| parchment | 15.1:1 |
| rose | 9.5:1 |
| sand | 7.1:1 |
| dust | 5.3:1 |
| blush | 8.6:1 |
| sage | 8.5:1 |
| ochre | 8.2:1 |
| brick | 6.8:1 |

- On the lightest glass (`#25202a`) every ink stays at 4.5:1 or above.
- Parchment on the wax button is 6.6:1, and 5.6:1 on hover.

**Depth.** Glass panels use a translucent fill, a 14 px backdrop blur, a hairline border and a 1 px inner highlight. There are no drop shadows except under toasts. The background has one slow radial wine glow and the lattice dot grid. Both are fixed, and under `prefers-reduced-motion` the glow stops and every transition is cut to near zero.

**Focus.** Every control shows a 2 px blush outline on `:focus-visible`. Inputs use a wax ring instead. A "Skip to content" link appears on the first Tab.

### Palette research

These sources informed the palette and spacing only; no assets or designs were copied.

- [Colorindicator, Burgundy UI palette](https://colorindicator.com/academy/burgundy-ui-branding-color-palette): the near-black cherry canvas with a mauve text accent, and its advice to keep dark burgundy off body text.
- [Filmora, "Muted Wine Grid" and "Storm Cellar Reserve"](https://filmora.wondershare.com/video-creative-tips/wine-burgundy-color-palette.html): the dusty mid-burgundies and the warm grey neutral (`#28252a`), the starting point for `--cellar`.
- [Media.io, "Dusty Mauve"](https://www.media.io/color-palette/burgundy-color-palette.html): the mauve-grey secondary ink range (`#BFA0AA`, `#3B3B40`).
- [Icons8, Muted Burgundy](https://icons8.com/colors/muted-burgundy): a brown-leaning, desaturated burgundy (`#704241`). It confirmed that the wax should sit around 35 % saturation.
- [Pierluigi Giglio, Dark Dashboard UI (Dribbble)](https://dribbble.com/shots/3450447-Dark-Dashboard-UI): low-chroma rose and mauve accents on a desaturated slate base, the model for the status colours staying quiet.

## Layout

| Part | Rule |
|---|---|
| Shell (`ui/Shell.tsx`) | Top bar 60 px: mark, `ChainBadge`, wallet slot. Navigation rail 228 px, sticky, grouped Guard · Chain · Account · Build |
| Content | Full width, `min-height: 100dvh - 60px`, a column whose `.board` grows to fill |
| Boards | `screens.css` defines one grid per screen with `grid-template-areas` or spans at 960 / 1100 / 1360 / 1800 px |
| Panels | A `GlassPanel` is a flex column. `.empty-state` and `.feed.fill` grow to the cell and scroll inside |
| Under 900 px | The rail becomes a sticky, horizontally scrolling strip under the top bar. Everything is one column |
| At 375 px | No horizontal scroll on any screen (checked in the browser on every route; wide tables scroll inside `.scroll-x`) |

## Components (`apps/web/src/ui/`, exported from `ui/index.ts`)

| Component | Props | Notes |
|---|---|---|
| `Shell` | `groups?: NavGroup[]`, `active?`, `wallet?: ReactNode`, `onConnect?`, `chain?: ChainConfig`, `footer?`, `children` | Without `groups`: no rail (Approve, Recorded). Without `wallet`: a "Connect wallet" button calling `onConnect` |
| `useHashRoute(routes, fallback)` | returns `[route, go]` | Routes are `#/guardian`, `#/live` and so on; `#approve=` is left alone |
| `ConnectWalletButton` | `onConnect?` | Placeholder wallet pill |
| `GlassPanel` | `title?`, `eyebrow?`, `description?`, `actions?`, `tone?: "default"\|"raised"\|"accent"`, `flush?`, `as?`, `className?` | Labelled by its title |
| `PageHeader` | `eyebrow?`, `title`, `children` (one line), `meta?` | Chain facts sit on the right |
| `Stat` | `label`, `value?`, `unit?`, `delta?: {value, direction: "up"\|"down"\|"flat", good?}`, `foot?`, `hero?`, `awaitingText?` | `value` undefined renders "— awaiting", never a made-up number. Use it inside `.stats-row` |
| `AddressChip` | `address` (0x or qor1), `explorer?: string\|false`, `label?`, `chars?`, `copy?`, `identicon?`, `kind?: "address"\|"token"`, `plain?` | Blockie identicon in the cellar's warm range, copy button, explorer link |
| `Blockie` | `seed`, `size?` | 8×8 mirrored identicon |
| `TxLink` | `hash?`, `href?`, `explorer?`, `label?`, `chars?` | Pass `href` when the backend already gave the URL |
| `Hash` | `value`, `chars?`, `copy?` | Shortened, with the full value on hover |
| `BlockHeight` | `value`, `explorer?: string\|false`, `label?` | Links to `/block/N` |
| `PqBadge` | `state?: "verified"\|"pending"\|"failed"\|"unknown"`, `algorithm?` (default `ML-DSA-87`), `text?`, `href?`, `title?` | Renders "ML-DSA-87 ✓ verified on chain" |
| `ChainBadge` | `chain?: ChainConfig` (default Diana · 9800) | Live head from `eth_blockNumber`, polled every 4 s and paused while the tab is hidden |
| `Countdown` | `until` (unix s), `doneLabel?` | Finality and claim countdowns |
| `LiveFeed` | `items: FeedItem[]`, `label`, `empty?`, `maxHeight?: number\|"none"\|"fill"`, `announce?` | `FeedItem = {id, at?, kind, tone?, title, meta?, stamp?}`. New rows slide in. `fill` grows to the panel |
| `PriceChart` | `points: {t, price}[]`, `bandPct?`, `trades?: {t, price, ok}[]`, `compare?: {label, points}`, `height?`, `label`, `unit?`, `decimals?`, `empty?` | Plain SVG at real pixel width. The ribbon is the mandate's ± slippage band; `compare` draws a second series dashed in ochre (the pool's price against the oracle) |
| `Sparkline` | `values`, `width?`, `height?`, `tone?`, `label` | |
| `Pill` / `AwaitingPill` | `tone?: "neutral"\|"ok"\|"warn"\|"bad"\|"accent"\|"awaiting"`, `dot?`, `pulse?` | `AwaitingPill` is the label every placeholder carries |
| `Tabs` | `items`, `value`, `onChange`, `label`, `variant?: "segmented"\|"underline"` | `role=tablist`; arrow keys, Home and End |
| `Button` / `ButtonLink` | `variant?: "primary"\|"secondary"\|"ghost"\|"danger"`, `size?: "sm"\|"md"`, `icon?`, `loading?` + native props | Press scale 0.97 |
| `Field` | `label`, `hint?`, `error?`, `unit?`, a single control as child | Wires `id`, `aria-describedby` and `aria-invalid` |
| `Toggle` | `checked`, `onChange`, `label`, `description?` | `role=switch` |
| `EmptyState` | `title`, `children?`, `action?`, `compact?`, `icon?` | Fills its panel |
| `Skeleton` | `width?`, `height?`, `lines?` | Static under reduced motion |
| `ToastProvider` / `useToast()` | `toast({tone?, title, body?, txUrl?, timeout?})` | Mounted by `Shell`; `aria-live` polite |
| `Seal`, `QoraxMark`, `Icon` | `size?`, `title?`, `filled?` / `name` | The signature mark and 20 stroke icons |
| Chain helpers (`ui/chain.ts`) | `DIANA`, `rpc()`, `useChainHead()`, `useRecentBlocks()`, `explorerUrl`, `shortHash`, `formatInt`, `timeAgo`, `duration` | Read-only JSON-RPC. One shared poller |

## Screens and their data

| Screen | Real now | From the Guardian runner (shown as "backend not reachable" until it answers) |
|---|---|---|
| **Guardian** `#/guardian` | vault value at the oracle price (the connected owner's vaults from `/api/wallet/balances`, qETH valued at `QoreOracle.latest(ETH/USD)` read on chain); the vault's mandate and caps used today (`remainingToday` from the vault); the agent's gas, with a warning below 0.5 QOR; QoreAgent L2 batches, finality countdown, the agent's receipts and the cost per charge (`/api/l2`); escrow settlements and ML-DSA-87 re-checks (Sentinel); escrow budgets; x/rdk figures; live block | mandates and positions (`/api/guardian/mandates`, `/positions`), latest decisions (`/decisions`), the agents' status and spend (`/agents`), the latest tick (`/ticks`) |
| **New mandate** `#/mandate` | signed from the connected wallet by `submitMandate` (`data/mandateFlow.ts`): create the vault if needed, approve and deposit test tokens (optional), `setMandate` (executor = the agent from `/api/wallet/config`), cash in the data budget (`AgentRollup.deposit(agent)`). Each step shows its txs, explorer links, status and signer: **signed in your wallet** or **server-signed (Demo wallet)**. The pool comes from the wallet config when `/pools` is missing; the tick price from the gateway's `demo.tick` terms | the pool list (`/api/guardian/pools`) |
| **Live** `#/live` | without a session: `QoreOracle.latest` and `QoreAMM.spotPrice` read on chain every 8 s, charted with the vault mandate's slippage band, and the pool-vs-oracle gap; latest Diana blocks; the agent's L2 receipts and the data budget; Mission Control for task runs (when there are any) | "Start watching" posts `/api/guardian/sessions` and renders its NDJSON stream: ticks (each with its L2 receipt: sequenced → posted → final, the batch link and a finality countdown, its cost), the analyst's deviation, depth, volatility and remaining cap, decisions, trades, refusals in plain words, L2 batches, the sealed report token, the running L2 spend against the budget; "Stop" posts `/sessions/stop` |
| **L2** `#/l2` | QoreAgent L2 (`/api/l2`, AgentRollup v2): batches with posted tx, status, finality countdown, gas and fee; receipts of the agent, the gateway (provider) or you; challenges (rejected batches on the current contract, and the upheld challenge of batch 21 on v1, labelled "previous contract"); exits with their claim state; the cost per charge measured on 2026-12-01 (docs/l2.md §6) and a live upper bound from the listed batches. The x/rdk tab is unchanged | none |
| **Proof** `#/proof` | each run's deposit, grant, settlements, mints and refund; the setup keys and contracts | none |
| **Market, Studio, Security, Developers** | unchanged behaviour and API calls, re-skinned; addresses as `AddressChip`, hashes as `Hash` and `TxLink` | none |
| **Wallet** `#/wallet` | accounts, balances, ML-DSA-87 keys, contracts, agent spending limits; L2 withdrawals signed in QoreX (`signArbitrary`) and claimed from your wallet; the Demo wallet's server-signed path; "who signs what" from the backend ([docs/wallet.md](wallet.md)) | none |
| **Approve** `#approve=…`, **Recorded** | the same flows inside the shell | none |

## Data layer (wave 4)

| File | What |
|---|---|
| `data/backend.ts` | A pure JSON client (`get`, `post`, NDJSON `stream`). A 404 or an unreachable backend throws `BackendMissing`; `useLoadable` shows it as an awaiting state whose reason reads "Backend not reachable: GET … answered 404", and keeps polling, so a screen lights up when the endpoint appears. The access code goes on writes only |
| `data/guardianApi.ts` | Typed fetchers for `/api/guardian/*` (pools, mandates, positions, ticks, decisions, agents, sessions, stop) and `/api/l2/*` (info, status, batches, receipts, balance, exits, exit, nonce, withdraw); mappers from the sequencer's wire shapes to `L2Info` (`simulated: false`), `L2Batch`, `L2Receipt`, `L2Withdrawal`, `L2Challenge`; the session event readers (`tickFromEvent`, `decisionFromEvent`, `analysisFromEvent`), tolerant of nested or flattened payloads |
| `data/register.ts` | `registerGuardianSources(guardianSourcesFrom(...))` and `registerL2Source(l2SourceFrom(...))` once at console start; `followL2Account` sets the accounts the explorer follows (agent, gateway, you) |
| `data/session.ts` | The watch session outside React, so it survives a change of screen |
| `data/mandateFlow.ts` | `planMandate`, `setMandateAction`, `submitMandate(input, { run, findVault, onStep })` |
| `data/onchain.ts` | `QoreOracle.latest` and `QoreAMM.spotPrice` as raw `eth_call`s (selectors computed with viem) |
| `wallet/l2Withdraw.ts` | The withdraw message (byte for byte `withdrawMessage`), the ML-DSA-87 half of a QoreSign signature, and `withdrawWithQorex` |

Tests (`pnpm --filter @qorax/web test`): `data/guardianApi.test.ts` (fetchers against a fake fetch, NDJSON splitting, mappers, events, on-chain decoders with real testnet answers), `data/mandateFlow.test.ts`, `wallet/l2Withdraw.test.ts`, `wallet/wallet.test.ts`.

The session stream's event payloads are read defensively because the runner was built in parallel: a tick may be `{type:"tick", tick:{…}}` or flattened; a decision `{decision:{…}}` or flattened; a trade, refusal, batch or seal gives its tx as `txHash`, `tx` or `url`. Unknown fields are ignored and missing numbers show "—".

## Integration (wave 2, kept for reference)

### Agent B (DeFi primitives)

Register the sources once at startup, for example in `main.tsx`:

```ts
import { registerGuardianSources } from "./data/sources.ts";
registerGuardianSources({
  pools: () => amm.listPools(),                                  // PoolRef[]
  mandates: () => vault.mandatesOf(owner),                       // Mandate[]
  positions: () => vault.positionsOf(owner),                     // Position[]
  oracleTicks: (pair, limit) => oracle.latest(pair, limit),      // OracleTick[], oldest first
  submitMandate: (draft) => vault.signAndSend(draft, wallet),    // { txHash, mandateId }
});
```

### Agent A (L2)

Implement `L2Source` (`info`, `batches`, and optionally `receipts`, `challenges`, `withdrawals`) and call `registerL2Source(source)`. Set `info().simulated` to `true` when the settlement layer is the local simulation; the screen then shows a warning banner. `data/rdk.ts` (`rdkSource(rollupId)`) already adapts any x/rdk rollup to the same interface. If the Qorax rollup is registered on chain, `registerL2Source(rdkSource("<id>"))` is enough for batches.

### Agent C (wallet)

Replace the two bodies in `apps/web/src/slots.tsx`:

- `WalletPillSlot` is the top-bar pill (`data-slot="wallet-pill"`).
- `WalletPanelSlot` is the Wallet screen's main cell (`data-slot="wallet-panel"`): balances, cash in and out, and the charges ledger.

`Console` also accepts `wallet` and `onConnect` props if the wallet state lives higher up. Until then, "Connect wallet" opens the Wallet screen.

### Lead

`decisions` and `agents` take the guardian agents' sealed decisions (ERC-721) and statuses.

## Preview

To preview, run `pnpm dev` and open http://localhost:5173 (local control API).

To see the QoreAgent L2 explorer with real data locally, start the control API with the sequencer mounted and its batch timer off, so it reads L1 and posts a batch only for a valid withdrawal or a flush: `L2_SEQUENCER=on L2_BATCH_INTERVAL_MS=0 L2_SEQUENCER_URL=http://127.0.0.1:8788 pnpm control` (the last setting gives the wallet routes their L2 client). On other ports: `CONTROL_PORT=8798 CONTROL_ALLOWED_ORIGINS=http://localhost:5183` for the control API and `VITE_CONTROL_URL=http://127.0.0.1:8798 pnpm --filter @qorax/web exec vite --port 5183` for the console.

The hosted API does not send CORS headers for another origin. To browse the hosted data from a local dev server, proxy `/api` to it with a Vite `server.proxy` entry and build with `VITE_CONTROL_URL=""`. That is read-only; tasks still need the access code.
