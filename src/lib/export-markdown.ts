import type { OfficialValuation } from "./official-valuation.ts";
import {
  type CompanySnapshot,
  type ComputedAnnual,
  computeEnterpriseValue,
  computeNetDilutionCagr,
  formatCurrencyCompact,
  formatPct,
  asciiSigns,
  isFinancialInstitution,
} from "@/lib/finance";
import { canonicalComparisonSlug, type ComparisonEntry } from "@/lib/compare";
import { SITE_URL } from "@/lib/site";

function valuationLine(value?: ComparisonEntry["officialValuation"]) {
  if (value?.status === "unavailable") return `Amber valuation unavailable. ${value.reason}`;
  if (!value) return "Amber valuation unavailable.";
  return `Amber fair value at ${value.valuationDate}: $${value.fairValue.toFixed(2)} per share. Five-year target: $${value.fiveYearTarget.toFixed(2)}.`;
}

export function buildTickerMarkdown(
  company: CompanySnapshot,
  series: ComputedAnnual[],
  impliedCagr: number | null,
  siteOrigin = SITE_URL,
  valuation?: OfficialValuation,
): string {
  const latest = series[series.length - 1];
  const ev = computeEnterpriseValue(company);
  const dilution = computeNetDilutionCagr(company.annuals);
  const showFcf = !isFinancialInstitution(company);
  const sbcRatios = [`${formatPct(latest.revenue > 0 ? latest.sbcPctRevenue : null)} of rev`];
  if (showFcf && latest.sbcPctReportedFcf !== null) {
    sbcRatios.push(`${formatPct(latest.sbcPctReportedFcf, false, 0)} of Reported FCF`);
  }

  const lines = [
    `### ${company.name} (${company.ticker}): Fundamental Snapshot`,
    "",
    valuationLine(valuation),
    `- **Price / Market Cap / EV:** $${company.price.toFixed(2)} | ${formatCurrencyCompact(company.marketCap)} Mkt Cap | ${formatCurrencyCompact(ev)} EV`,
    showFcf
      ? `- **True Free Cash Flow (${latest.fiscalYear}):** **${formatCurrencyCompact(latest.trueFcf)}** (${formatPct(latest.revenue > 0 ? latest.trueFcfMargin : null)} margin) vs. ${formatCurrencyCompact(latest.reportedFcf)} Reported FCF`
      : "- **True Free Cash Flow:** Unavailable for this sector",
    `- **Stock-Based Comp (SBC):** ${formatCurrencyCompact(latest.sbc)} (${sbcRatios.join(" | ")})`,
    `- **Net Share Dilution (4Y CAGR):** ${formatPct(dilution, true)} (${latest.dilutedShares.toLocaleString("en-US")}M diluted shares)`,
    `- **Market-Implied 10Y Revenue CAGR:** ${impliedCagr === null ? "Unavailable" : `${formatPct(impliedCagr)}/yr`}`,
    "",
    "| Period | Revenue | Reported FCF | SBC | True FCF | True Margin | Shares (M) |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...[...series].reverse().map(
      (r) =>
        `| ${r.fiscalYear} | ${formatCurrencyCompact(r.revenue)} | ${showFcf ? formatCurrencyCompact(r.reportedFcf) : "N/A"} | ${formatCurrencyCompact(r.sbc)} | ${showFcf ? `**${formatCurrencyCompact(r.trueFcf)}**` : "N/A"} | ${showFcf ? formatPct(r.revenue > 0 ? r.trueFcfMargin : null) : "N/A"} | ${r.dilutedShares.toLocaleString("en-US")}M |`
    ),
    "",
    `*Source: SEC EDGAR ${company.lastFiling.type} (${company.lastFiling.date}) | Interactive model on [Amber](${siteOrigin}/t/${company.ticker})*`,
  ];

  return asciiSigns(lines.join("\n"));
}

export function buildTickerPlainText(
  company: CompanySnapshot,
  series: ComputedAnnual[],
  impliedCagr: number | null,
  siteOrigin = SITE_URL,
  valuation?: OfficialValuation,
): string {
  const latest = series[series.length - 1];
  const ev = computeEnterpriseValue(company);
  const dilution = computeNetDilutionCagr(company.annuals);
  const showFcf = !isFinancialInstitution(company);

  return asciiSigns([
    `${company.name} (${company.ticker}) - $${company.price.toFixed(2)}`,
    valuationLine(valuation),
    `Market Cap: ${formatCurrencyCompact(company.marketCap)} | Enterprise Value: ${formatCurrencyCompact(ev)}`,
    `Revenue (${latest.fiscalYear}): ${formatCurrencyCompact(latest.revenue)}`,
    showFcf
      ? `True FCF: ${formatCurrencyCompact(latest.trueFcf)} (${formatPct(latest.revenue > 0 ? latest.trueFcfMargin : null)} margin) vs. ${formatCurrencyCompact(latest.reportedFcf)} Reported FCF`
      : "True FCF: Unavailable for this sector",
    `Stock-Based Comp: ${formatCurrencyCompact(latest.sbc)} (${formatPct(latest.revenue > 0 ? latest.sbcPctRevenue : null)} of rev)`,
    `Share Count (4Y CAGR): ${formatPct(dilution, true)}/yr (${latest.dilutedShares.toLocaleString("en-US")}M shares)`,
    `Implied 10Y Revenue Growth: ${impliedCagr === null ? "Unavailable" : `${formatPct(impliedCagr)}/yr`}`,
    "",
    `Source: SEC EDGAR ${company.lastFiling.type} (${company.lastFiling.date}) - ${siteOrigin}/t/${company.ticker}`,
  ].join("\n"));
}

export function buildTickerAiContext(
  company: CompanySnapshot,
  series: ComputedAnnual[],
  impliedCagr: number | null,
  siteOrigin = SITE_URL,
  valuation?: OfficialValuation,
): string {
  const latest = series[series.length - 1];
  const ev = computeEnterpriseValue(company);
  const dilution = computeNetDilutionCagr(company.annuals);
  const topDiffs = company.filingDiffs.slice(0, 4);
  const showFcf = !isFinancialInstitution(company);

  const lines = [
    `Analyze ${company.name} (${company.ticker}) using the SEC EDGAR data below:`,
    "",
    valuationLine(valuation),
    `Valuation & Balance Sheet:`,
    `- Share Price: $${company.price.toFixed(2)}`,
    `- Market Cap: ${formatCurrencyCompact(company.marketCap)} | Enterprise Value: ${formatCurrencyCompact(ev)}`,
    `- Cash & Equivalents: ${formatCurrencyCompact(company.cashAndEquiv)} | Total Debt: ${formatCurrencyCompact(company.totalDebt)}`,
    `- Implied 10Y Revenue CAGR (Reverse DCF): ${impliedCagr === null ? "Unavailable" : `${formatPct(impliedCagr)}/yr`}`,
    `- 4Y Net Share Dilution CAGR: ${formatPct(dilution, true)}/yr (${latest.dilutedShares.toLocaleString("en-US")}M diluted shares)`,
    "",
    `Financial History ($M):`,
    ...series.map(
      (r) =>
        `- ${r.fiscalYear}: Rev ${formatCurrencyCompact(r.revenue)}${showFcf ? `, Rep FCF ${formatCurrencyCompact(r.reportedFcf)}` : ""}, SBC ${formatCurrencyCompact(r.sbc)} (${formatPct(r.revenue > 0 ? r.sbcPctRevenue : null)})${showFcf ? `, True FCF ${formatCurrencyCompact(r.trueFcf)} (${formatPct(r.revenue > 0 ? r.trueFcfMargin : null)} margin)` : ""}, Shares ${r.dilutedShares.toLocaleString("en-US")}M`
    ),
  ];

  if (topDiffs.length > 0) {
    lines.push("", "Recent SEC Filing Changes / 8-K Events:");
    for (const d of topDiffs) {
      lines.push(
        `- [${d.filingType} ${d.filingDate} | ${d.category}] ${d.headline}: ${d.summary}`
      );
    }
  }

  lines.push(
    "",
    `Source: SEC EDGAR via Amber (${siteOrigin}/t/${company.ticker})`
  );
  return asciiSigns(lines.join("\n"));
}

export function buildComparisonMarkdown(
  items: ComparisonEntry[],
  siteOrigin = SITE_URL
): string {
  if (items.length === 0) return "";
  const title = items.map((i) => i.ticker).join(" vs. ");
  const slug =
    items.length === 2
      ? `${siteOrigin}/compare/${canonicalComparisonSlug(items.map(({ ticker }) => ticker))}`
      : `${siteOrigin}/compare?t=${items.map((i) => i.ticker).join(",")}`;

  const lines = [
    `### ${title}: True FCF, SBC & Valuation Comparison`,
    "",
    "| Metric | " + items.map((i) => `**${i.ticker}**`).join(" | ") + " |",
    "| :--- | " + items.map(() => "---:").join(" | ") + " |",
    "| Amber valuation | " + items.map(i => valuationLine(i.officialValuation)).join(" | ") + " |",
    "| Market Cap | " + items.map((i) => formatCurrencyCompact(i.marketCap)).join(" | ") + " |",
    "| Revenue | " + items.map((i) => formatCurrencyCompact(i.revenue)).join(" | ") + " |",
    "| Reported FCF | " + items.map((i) => i.reportedFcf === null ? "N/A" : formatCurrencyCompact(i.reportedFcf)).join(" | ") + " |",
    "| Stock-Based Comp | " + items.map((i) => formatCurrencyCompact(i.sbc)).join(" | ") + " |",
    "| **True FCF (FCF − SBC)** | " + items.map((i) => i.trueFcf === null ? "N/A" : `**${formatCurrencyCompact(i.trueFcf)}**`).join(" | ") + " |",
    "| True FCF Margin | " + items.map((i) => formatPct(i.trueFcfMargin)).join(" | ") + " |",
    "| SBC % of Revenue | " + items.map((i) => formatPct(i.sbcPctRevenue)).join(" | ") + " |",
    "| Net Dilution (4Y) | " + items.map((i) => formatPct(i.netDilutionCagr, true)).join(" | ") + " |",
    "| **Implied 10Y Rev CAGR** | " + items.map((i) => `**${formatPct(i.impliedCagr)}**`).join(" | ") + " |",
    "",
    `*Source: SEC EDGAR XBRL | Interactive comparison on [Amber](${slug})*`,
  ];

  return asciiSigns(lines.join("\n"));
}
