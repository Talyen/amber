import { writeFileSync } from "node:fs";
import path from "node:path";
import type { SearchIndexEntry } from "../src/data/search-index.ts";
import { buildRankingRows, type RankingSlug } from "../src/lib/rankings.ts";
import { formatAnnualRate } from "../src/lib/finance.ts";
import { SITE_URL } from "../src/lib/site.ts";

export interface SnapshotInsider {
  ticker: string;
  filing_date: string;
  insider_name: string;
  insider_title: string;
  total_value_m: number;
}

const siteUrl = (process.env.AMBER_PROD_URL || process.env.NEXT_PUBLIC_SITE_URL || SITE_URL).replace(/\/$/, "");
const outputPath = path.resolve(process.cwd(), "docs/WEEKLY_SNAPSHOT.md");

function fmtCap(millions: number): string {
  if (Math.abs(millions) >= 1_000_000) return `$${(millions / 1_000_000).toFixed(2)}T`;
  if (Math.abs(millions) >= 1_000) return `$${(millions / 1_000).toFixed(1)}B`;
  return `$${Math.round(millions)}M`;
}

function fmtPct(value: number, signed = false): string {
  const prefix = signed && value > 0 ? "+" : "";
  return `${prefix}${value.toFixed(1)}%`;
}

function fmtPurchase(millions: number): string {
  return Math.abs(millions) >= 1 ? `$${millions.toFixed(2)}M` : `$${Math.round(millions * 1_000)}K`;
}

async function fetchJson<T>(pathname: string): Promise<T> {
  const response = await fetch(`${siteUrl}${pathname}`, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${pathname} returned HTTP ${response.status}.`);
  return response.json() as Promise<T>;
}

export function buildWeeklySnapshotMarkdown(
  companies: readonly SearchIndexEntry[],
  insiders: readonly SnapshotInsider[],
  asOfDate: string
): string {
  const top = (slug: RankingSlug) => buildRankingRows(slug, companies, {}, 10).map(({ entry }) => entry);
  const highestSbc = top("highest-stock-based-compensation");
  const buybackCannibals = top("biggest-share-buybacks");
  const topTrueFcf = top("highest-true-fcf-margin");
  const latestClose = companies.map((c) => c.priceAsOf ?? "").sort().at(-1);

  const lines: string[] = [
    "# Amber Weekly SEC Fundamental Snapshot",
    "",
    `Updated ${asOfDate} from SEC EDGAR filings via [Amber](${siteUrl})${latestClose ? `, with closing prices through ${latestClose}` : ""}. Explore interactive charts, full rankings, and keyless CSV/JSON/MCP endpoints at [${siteUrl}](${siteUrl}).`,
    "",
    "## Highest Stock-Based Compensation (% of Revenue)",
    "",
    `Full live ranking: [${siteUrl}/rankings/highest-stock-based-compensation](${siteUrl}/rankings/highest-stock-based-compensation)`,
    "",
    "| Company | Sector | Market Cap | SBC % Rev | True FCF Margin | 4Y Share Trend |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    ...highestSbc.map(
      (c) =>
        `| [${c.ticker}](${siteUrl}/t/${c.ticker}/sbc) (${c.name}) | ${c.sector} | ${fmtCap(c.marketCap)} | ${fmtPct(c.sbcPctRevenue)} | ${fmtPct(c.trueFcfMargin)} | ${formatAnnualRate(c.netDilutionCagr)} |`
    ),
    "",
    "## Fastest Share-Count Shrinkers (Buyback Cannibals)",
    "",
    `Full live ranking: [${siteUrl}/rankings/biggest-share-buybacks](${siteUrl}/rankings/biggest-share-buybacks)`,
    "",
    "| Company | Sector | Market Cap | 4Y Share Trend | True FCF Margin | SBC % Rev |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    ...buybackCannibals.map(
      (c) =>
        `| [${c.ticker}](${siteUrl}/t/${c.ticker}/sbc) (${c.name}) | ${c.sector} | ${fmtCap(c.marketCap)} | ${formatAnnualRate(c.netDilutionCagr)} | ${fmtPct(c.trueFcfMargin)} | ${fmtPct(c.sbcPctRevenue)} |`
    ),
    "",
    "## Highest True Free Cash Flow Margins (FCF Minus SBC)",
    "",
    `Full live ranking: [${siteUrl}/rankings/highest-true-fcf-margin](${siteUrl}/rankings/highest-true-fcf-margin)`,
    "",
    "| Company | Sector | Market Cap | True FCF Margin | SBC % Rev | Priced-In 10Y Growth |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    ...topTrueFcf.map(
      (c) =>
        `| [${c.ticker}](${siteUrl}/t/${c.ticker}/valuation) (${c.name}) | ${c.sector} | ${fmtCap(c.marketCap)} | ${fmtPct(c.trueFcfMargin)} | ${fmtPct(c.sbcPctRevenue)} | ${c.impliedCagr !== null ? `${fmtPct(c.impliedCagr, true)}/yr` : "N/A"} |`
    ),
  ];

  if (insiders.length > 0) {
    lines.push(
      "",
      "## Recent Open-Market Insider Purchases (SEC Form 4)",
      "",
      `Largest purchases: [${siteUrl}/rankings/largest-insider-buys](${siteUrl}/rankings/largest-insider-buys)`,
      "",
      "| Filing Date | Ticker | Insider | Role | Purchase Value |",
      "| --- | --- | --- | --- | ---: |",
      ...insiders.map(
        (t) =>
          `| ${t.filing_date} | [${t.ticker}](${siteUrl}/t/${t.ticker}/insiders) | ${t.insider_name} | ${t.insider_title} | ${fmtPurchase(t.total_value_m)} |`
      )
    );
  }

  lines.push(
    "",
    "## Free Tools & APIs",
    "",
    `- [Reverse DCF Calculator](${siteUrl}/reverse-dcf-calculator)`,
    `- [SBC Dilution Calculator](${siteUrl}/sbc-dilution-calculator)`,
    `- [True FCF Yield Calculator](${siteUrl}/fcf-yield-calculator)`,
    `- [Rule of 40 Calculator](${siteUrl}/rule-of-40-calculator)`,
    `- [Keyless REST API & Google Sheets CSV](${siteUrl}/developers)`,
    `- [Live Embeddable Charts & SVG Badges](${siteUrl}/widgets)`,
    ""
  );

  return lines.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Fail on a bad response so last week's snapshot keeps its own date.
  const [companies, { insider_buys: insiders }] = await Promise.all([
    fetchJson<SearchIndexEntry[]>("/api/search-index"),
    fetchJson<{ insider_buys: SnapshotInsider[] }>("/api/v1/signals?type=insiders&limit=10"),
  ]);
  if (!companies.length) throw new Error("The search index is empty.");
  const markdown = buildWeeklySnapshotMarkdown(companies, insiders, new Date().toISOString().slice(0, 10));
  writeFileSync(outputPath, markdown, "utf8");
  console.log(`Wrote ${outputPath} (${companies.length} companies, ${insiders.length} insider buys).`);
}
