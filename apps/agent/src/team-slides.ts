/**
 * The team's extra slides and report sections: the analysis charts (PNG from the sandbox),
 * a native chart of your prices against the competitors', and who did what with which grant.
 * Called from writeDeliverables (deliverable.ts) when the run had a team.
 */
import type pptxgenImport from "pptxgenjs";
import { formatUqor, txUrl, WEI_PER_UQOR, type QoreNetwork } from "@qorax/core";
import type { AnalysisForDeck } from "./analysis.ts";
import type { Competitor } from "./planner.ts";
import type { TeamState } from "./team.ts";

type Pptx = InstanceType<typeof pptxgenImport.default>;
type Slide = ReturnType<Pptx["addSlide"]>;

const INK = "1B2430";
const MUTED = "5B6B7A";
const ACCENT = "2F6FED";
const FONT = "Calibri";
const qor = (wei: string) => formatUqor(BigInt(wei) / WEI_PER_UQOR);
const short = (h: string) => `${h.slice(0, 10)}...${h.slice(-6)}`;

function header(slide: Slide, title: string): void {
  slide.background = { color: "FFFFFF" };
  slide.addShape("rect", { x: 0, y: 0, w: 13.33, h: 0.12, fill: { color: ACCENT } });
  slide.addText(title, { x: 0.6, y: 0.4, w: 12.1, h: 0.8, fontFace: FONT, fontSize: 28, bold: true, color: INK });
}

function footer(slide: Slide, text: string): void {
  slide.addText(text, { x: 0.6, y: 7.0, w: 12.1, h: 0.3, fontFace: FONT, fontSize: 10, color: MUTED });
}

const cellText = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "number" ? (Number.isInteger(v) ? v.toLocaleString("en-US") : v.toLocaleString("en-US", { maximumFractionDigits: 2 })) : String(v));

/** Charts from the sandbox, a price comparison chart and the main table. */
export function addAnalysisSlides(pptx: Pptx, a: AnalysisForDeck, competitors: Competitor[], trail: string): void {
  const source = `Source: ${a.source.name}, ${a.source.rows} rows, analysed in an isolated sandbox (${a.sandbox.backend}); only aggregates left it`;
  for (const c of a.charts) {
    const slide = pptx.addSlide();
    header(slide, c.name.replace(/_/g, " "));
    slide.addImage({ data: `image/png;base64,${c.base64}`, x: 1.3, y: 1.4, w: 10.7, h: 4.8 });
    slide.addText(source, { x: 0.8, y: 6.35, w: 11.7, h: 0.4, fontFace: FONT, fontSize: 11, color: MUTED });
    footer(slide, trail);
  }

  const priced = competitors.filter((c): c is Competitor & { monthlyPriceUsd: number } => c.monthlyPriceUsd != null);
  if (a.pricePoints.length && priced.length) {
    const slide = pptx.addSlide();
    header(slide, "Your prices and the market");
    const labels = [...a.pricePoints.map((p) => `You: ${p.name}`), ...priced.map((c) => `${c.name}${c.plan === "Lowest paid plan" ? "" : ` ${c.plan}`}`)];
    const values = [...a.pricePoints.map((p) => p.avgPrice), ...priced.map((c) => c.monthlyPriceUsd)];
    slide.addChart("bar", [{ name: "USD per month", labels, values }], {
      x: 0.8,
      y: 1.4,
      w: 11.7,
      h: 4.9,
      barDir: "bar",
      chartColors: [ACCENT],
      showValue: true,
      dataLabelFormatCode: "$0.00",
      valAxisLabelFormatCode: "$0",
      catAxisLabelFontSize: 12,
      valAxisLabelFontSize: 11,
      dataLabelFontSize: 10,
      catAxisLabelFontFace: FONT,
    });
    const unit = a.priceColumn ? a.priceColumn.replace(/_/g, " ") : "price";
    slide.addText(`Your bars: average ${unit} by ${a.category ?? "category"} from your spreadsheet. Competitor bars: published entry prices found by the research agent. Compare like for like (per seat, billing period) before acting.`, {
      x: 0.8, y: 6.35, w: 11.7, h: 0.5, fontFace: FONT, fontSize: 11, color: MUTED,
    });
    footer(slide, trail);
  }

  const table = a.tables.find((t) => a.category && t.columns[0] === a.category) ?? a.tables[0];
  if (table && table.rows.length) {
    const slide = pptx.addSlide();
    header(slide, table.name.replace(/_/g, " "));
    const head = table.columns.map((t) => ({ text: t.replace(/_/g, " "), options: { bold: true, color: "FFFFFF", fill: { color: INK } } }));
    const rows = table.rows.slice(0, 12).map((r) => r.map((v) => ({ text: cellText(v) })));
    slide.addTable([head, ...rows], { x: 0.8, y: 1.6, w: 11.7, fontFace: FONT, fontSize: 14, border: { type: "solid", pt: 0.5, color: "D5DCE3" } });
    slide.addText(source, { x: 0.8, y: 6.35, w: 11.7, h: 0.4, fontFace: FONT, fontSize: 11, color: MUTED });
    footer(slide, trail);
  }
}

/** Who did what, under which grant, at what cost; and what was refused. */
export function addTeamSlides(pptx: Pptx, team: TeamState, net: QoreNetwork, trail: string): void {
  const slide = pptx.addSlide();
  header(slide, "The agent team");
  slide.addText(
    `A lead agent planned (${team.mode === "claude" ? "with Claude" : "scripted plan"}) and delegated a PolicyManager grant to each child, bounded by its own. Each child had its own ML-DSA-87 key, made for this task and committed in its grant.`,
    { x: 0.8, y: 1.2, w: 11.7, h: 0.7, fontFace: FONT, fontSize: 13, color: MUTED },
  );
  const head = ["Agent", "Grant", "May use", "Budget", "Calls", "Settled"].map((t) => ({ text: t, options: { bold: true, color: "FFFFFF", fill: { color: INK } } }));
  const rows = team.agents.map((a) => [
    { text: a.name },
    a.grantHash ? (a.grantUrl ? { text: short(a.grantHash), options: { hyperlink: { url: a.grantUrl }, color: ACCENT } } : { text: short(a.grantHash) }) : { text: "-" },
    { text: a.capabilities.join(", ") },
    { text: qor(a.budgetWei) },
    { text: `${a.calls} of ${a.maxCalls}` },
    { text: qor(a.settledWei) },
  ]);
  slide.addTable([head, ...rows], { x: 0.8, y: 2.0, w: 11.7, colW: [2.2, 2.2, 3.1, 1.4, 1.2, 1.6], fontFace: FONT, fontSize: 12, border: { type: "solid", pt: 0.5, color: "D5DCE3" } });
  footer(slide, trail);

  if (team.blocked.length) {
    const b = pptx.addSlide();
    header(b, "Blocked actions");
    b.addText(
      team.blocked.map((x) => ({
        text: `${x.probe ? "[check] " : ""}${x.role}: ${x.action}. Refused by ${x.refusedBy}: ${x.reason}`,
        options: { bullet: true, breakLine: true, ...(x.url ? { hyperlink: { url: x.url } } : {}) },
      })),
      { x: 0.8, y: 1.5, w: 11.7, h: 5.0, fontFace: FONT, fontSize: 15, color: INK, valign: "top", paraSpaceAfter: 8 },
    );
    footer(b, `[check] marks a refusal the team triggers on purpose to show the boundary holds · ${net.chainId}`);
  }
}

export function analysisMarkdown(a: AnalysisForDeck): string[] {
  // The headline numbers are already in the deck's "Your sales data" section above.
  const md = ["## Sales analysis tables", "", `Source: \`${a.source.name}\` (${a.source.rows} rows, sha256 \`${a.source.sha256.slice(0, 16)}…\`), analysed in an isolated sandbox (${a.sandbox.backend}, ${a.sandbox.durationMs} ms). Only aggregates left it; the charts are in the deck.`, ""];
  for (const t of a.tables.slice(0, 3)) {
    md.push(`### ${t.name}`, "", `| ${t.columns.join(" | ")} |`, `|${t.columns.map(() => "---").join("|")}|`);
    for (const r of t.rows.slice(0, 12)) md.push(`| ${r.map(cellText).join(" | ")} |`);
    md.push("");
  }
  return md;
}

export function teamMarkdown(team: TeamState, net: QoreNetwork): string[] {
  const md = ["## The agent team", "", `Planned ${team.mode === "claude" ? "by Claude through the gateway" : "with the scripted team plan"}${team.note ? ` (${team.note})` : ""}. Task grant in PolicyManager: \`${team.rootGrant}\`.`, ""];
  md.push("| Agent | Grant | May use | Budget | Calls | Settled | Received |", "|---|---|---|---|---|---|---|");
  for (const a of team.agents) {
    const g = a.grantHash ? (a.grantUrl ? `[${short(a.grantHash)}](${a.grantUrl})` : `\`${short(a.grantHash)}\``) : "-";
    md.push(`| ${a.name} | ${g} | ${a.capabilities.join(", ")} | ${qor(a.budgetWei)} | ${a.calls} of ${a.maxCalls} | ${qor(a.settledWei)} | ${a.inputs.join("; ") || "-"} |`);
  }
  md.push("");
  if (team.blocked.length) {
    md.push("### Blocked actions", "");
    for (const b of team.blocked) md.push(`- ${b.probe ? "**Check:** " : ""}${b.role}: ${b.action}. Refused by ${b.refusedBy}: ${b.reason}${b.url ? ` ([tx](${b.url.startsWith("http") ? b.url : txUrl(net, b.url)}))` : ""}`);
    md.push("");
  }
  return md;
}
