import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import pptxgenImport from "pptxgenjs";
import { formatUqor, txUrl, WEI_PER_UQOR, type QoreNetwork } from "@qorax/core";
import type { AnalysisForDeck } from "./analysis.ts";
import type { Competitor, Deck, ResearchInfo } from "./planner.ts";
import type { TeamState } from "./team.ts";
import { addAnalysisSlides, addTeamSlides, analysisMarkdown, teamMarkdown } from "./team-slides.ts";

const price = (c: Competitor) =>
  c.monthlyPriceUsd == null ? "not published" : `$${c.monthlyPriceUsd}${c.billing === "annual" ? " (annual)" : c.billing === "monthly" ? " (monthly)" : ""}`;

/** "www.notion.com (official)" for the table; the full URL stays as the link. */
function sourceLabel(c: Competitor): string {
  if (!c.source) return "-";
  let host = c.source;
  try {
    host = new URL(c.source).hostname.replace(/^www\./, "");
  } catch {
    // keep the raw value
  }
  return c.official ? `${host} (official)` : host;
}

// pptxgenjs ships CommonJS-style typings (class under `.default`) but Node loads its ES
// build, whose default export is the class itself. Accept both shapes.
type PptxCtor = typeof pptxgenImport.default;
const PptxGenJS = ((pptxgenImport as unknown as { default?: PptxCtor }).default ?? pptxgenImport) as PptxCtor;
type Slide = ReturnType<InstanceType<PptxCtor>["addSlide"]>;

/** One paid call and how it settled. */
export interface PaidCall {
  capability: string;
  amountWei: string;
  receiptId: string;
  txHash?: string;
  /** Why settlement failed, when it did. */
  error?: string;
  /** Which team member made the call (lead, research, analysis, presentation). */
  role?: string;
}

export interface DeliverableInput {
  goal: string;
  deck: Deck;
  competitors: Competitor[];
  calls: PaidCall[];
  net: QoreNetwork;
  taskId: string;
  escrow: string;
  mode: "claude" | "scripted";
  /** Where the research data came from; shown under the pricing table. */
  research?: ResearchInfo;
  /** The analysis agent's aggregates and charts (never raw rows). */
  analysis?: AnalysisForDeck;
  /** The agent team: who did what under which grant, and what was refused. */
  team?: TeamState;
}

const qor = (wei: string) => formatUqor(BigInt(wei) / WEI_PER_UQOR);
const short = (h: string) => `${h.slice(0, 10)}...${h.slice(-6)}`;

const INK = "1B2430";
const MUTED = "5B6B7A";
const ACCENT = "2F6FED";
const FONT = "Calibri";

function header(slide: Slide, title: string): void {
  slide.background = { color: "FFFFFF" };
  slide.addShape("rect", { x: 0, y: 0, w: 13.33, h: 0.12, fill: { color: ACCENT } });
  slide.addText(title, { x: 0.6, y: 0.4, w: 12.1, h: 0.8, fontFace: FONT, fontSize: 28, bold: true, color: INK });
}

function footer(slide: Slide, text: string): void {
  slide.addText(text, { x: 0.6, y: 7.0, w: 12.1, h: 0.3, fontFace: FONT, fontSize: 10, color: MUTED });
}

/** Writes presentation.pptx and report.md into `dir`. */
export async function writeDeliverables(dir: string, d: DeliverableInput): Promise<{ pptxPath: string; reportPath: string }> {
  mkdirSync(dir, { recursive: true });
  const settled = d.calls.filter((c) => c.txHash);
  const total = settled.reduce((s, c) => s + BigInt(c.amountWei), 0n).toString();
  const trail = `Prepared by a Qorax agent - task ${short(d.taskId)} - payments verified on chain with ML-DSA-87`;

  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE";
  pptx.title = d.deck.title;
  pptx.company = "Qorax";

  const cover = pptx.addSlide();
  cover.background = { color: INK };
  cover.addText(d.deck.title, { x: 0.8, y: 2.3, w: 11.7, h: 1.2, fontFace: FONT, fontSize: 40, bold: true, color: "FFFFFF" });
  cover.addText(d.deck.subtitle, { x: 0.8, y: 3.5, w: 11.7, h: 1.0, fontFace: FONT, fontSize: 18, color: "C9D3DD" });
  const how = d.mode === "claude" ? "planned by Claude via the Qorax gateway" : "scripted plan";
  cover.addText(`${new Date().toISOString().slice(0, 10)} - ${how}`, {
    x: 0.8, y: 6.4, w: 11.7, h: 0.4, fontFace: FONT, fontSize: 12, color: "8FA1B3",
  });

  for (const s of d.deck.slides) {
    const slide = pptx.addSlide();
    header(slide, s.title);
    slide.addText(
      s.bullets.map((b) => ({ text: b, options: { bullet: true, breakLine: true } })),
      { x: 0.8, y: 1.5, w: 11.7, h: 5.2, fontFace: FONT, fontSize: 20, color: INK, valign: "top", paraSpaceAfter: 10 },
    );
    footer(slide, trail);
  }

  if (d.competitors.length) {
    const slide = pptx.addSlide();
    header(slide, "Pricing comparison");
    const head = ["Competitor", "Plan", "Price / month", "Source"].map((t) => ({
      text: t,
      options: { bold: true, color: "FFFFFF", fill: { color: INK } },
    }));
    const rows = d.competitors.map((c) => [
      { text: c.name },
      { text: c.monthlyPriceUsd == null ? "-" : c.plan },
      { text: price(c) },
      c.source ? { text: sourceLabel(c), options: { hyperlink: { url: c.source }, color: ACCENT } } : { text: "-" },
    ]);
    slide.addTable([head, ...rows], {
      x: 0.8, y: 1.6, w: 11.7, colW: [2.6, 2.2, 2.0, 4.9], fontFace: FONT, fontSize: 14,
      border: { type: "solid", pt: 0.5, color: "D5DCE3" },
    });
    if (d.research) {
      slide.addText(`${d.research.note}${d.research.retrieved ? ` Retrieved ${d.research.retrieved}.` : ""}`, {
        x: 0.8, y: 6.3, w: 11.7, h: 0.6, fontFace: FONT, fontSize: 11, color: d.research.provider === "sample" ? "B42318" : MUTED,
      });
    }
    footer(slide, trail);
  }
  if (d.analysis) addAnalysisSlides(pptx, d.analysis, d.competitors, trail);

  const rec = pptx.addSlide();
  header(rec, "Recommendation");
  rec.addText(d.deck.recommendation, { x: 0.8, y: 1.7, w: 11.7, h: 3.5, fontFace: FONT, fontSize: 24, color: INK, valign: "top" });
  footer(rec, trail);

  const paid = pptx.addSlide();
  header(paid, "How this was paid for");
  paid.addText(`${d.calls.length} metered calls - ${qor(total)} settled from the task escrow - every receipt checked on chain by pqcVerify`, {
    x: 0.8, y: 1.3, w: 11.7, h: 0.5, fontFace: FONT, fontSize: 14, color: MUTED,
  });
  const phead = ["Capability", "Price", "Settlement"].map((t) => ({
    text: t,
    options: { bold: true, color: "FFFFFF", fill: { color: INK } },
  }));
  const prows = d.calls.map((c) => [
    { text: c.capability },
    { text: qor(c.amountWei) },
    c.txHash
      ? { text: short(c.txHash), options: { hyperlink: { url: txUrl(d.net, c.txHash) }, color: ACCENT } }
      : { text: c.error ?? "not settled", options: { color: "B42318" } },
  ]);
  paid.addTable([phead, ...prows], {
    x: 0.8, y: 2.0, w: 11.7, colW: [4.2, 2.5, 5.0], fontFace: FONT, fontSize: 13,
    border: { type: "solid", pt: 0.5, color: "D5DCE3" },
  });
  footer(paid, `TaskEscrow ${d.escrow} - ${d.net.chainId}`);
  if (d.team) addTeamSlides(pptx, d.team, d.net, trail);

  const pptxPath = resolve(dir, "presentation.pptx");
  await pptx.writeFile({ fileName: pptxPath });

  const md: string[] = [
    `# ${d.deck.title}`,
    "",
    `> ${d.goal}`,
    "",
    `Prepared by a Qorax agent (${how}) on ${new Date().toISOString().slice(0, 10)}.`,
    "",
    ...d.deck.slides.flatMap((s) => [`## ${s.title}`, "", ...s.bullets.map((b) => `- ${b}`), ""]),
  ];
  if (d.competitors.length) {
    md.push("## Pricing comparison", "", "| Competitor | Plan | Price / month | Source |", "|---|---|---|---|");
    for (const c of d.competitors) {
      md.push(`| ${c.name} | ${c.monthlyPriceUsd == null ? "-" : c.plan} | ${price(c)} | ${c.source ? `[${sourceLabel(c)}](${c.source})` : "-"} |`);
    }
    md.push("");
    if (d.research) md.push(`*${d.research.note}${d.research.retrieved ? ` Retrieved ${d.research.retrieved}.` : ""}*`, "");
    const quoted = d.competitors.filter((c) => c.evidence);
    if (quoted.length) {
      md.push("### Where each price comes from", "");
      for (const c of quoted) md.push(`- **${c.name}** (${c.official ? "official pricing page" : "third-party source"}): "${c.evidence}" (${c.source})`);
      md.push("");
    }
  }
  if (d.analysis) md.push(...analysisMarkdown(d.analysis));
  md.push("## Recommendation", "", d.deck.recommendation, "", "## How this was paid for", "");
  md.push(
    `Task \`${d.taskId}\` on TaskEscrow \`${d.escrow}\` (${d.net.chainId}). Each call was metered by the gateway, which signed a usage receipt with its ML-DSA-87 key; the contract verified that signature on chain before paying the provider.`,
    "",
  );
  md.push("| Capability | Price | Settlement |", "|---|---|---|");
  for (const c of d.calls) {
    const where = c.txHash ? `[${short(c.txHash)}](${txUrl(d.net, c.txHash)})` : (c.error ?? "not settled");
    md.push(`| ${c.capability} | ${qor(c.amountWei)} | ${where} |`);
  }
  md.push("", `Total settled: ${qor(total)}.`, "");
  if (d.team) md.push(...teamMarkdown(d.team, d.net));
  const reportPath = resolve(dir, "report.md");
  writeFileSync(reportPath, md.join("\n"));
  return { pptxPath, reportPath };
}
