import { writeFileSync } from "node:fs";
import path from "node:path";
import { computeCompanyValuation, isFinancialInstitution, type CompanySnapshot } from "../src/lib/finance.ts";
import { SITE_URL } from "../src/lib/site.ts";

export interface SnapshotCompany {
  ticker: string;
  name: string;
  sector: string;
  marketCap: number;
  revenue: number;
  sbcPctRevenue: number;
  trueFcfMargin: number;
  netDilutionCagr: number;
  impliedCagr: number | null;
  equityLensOnly: boolean;
}

export interface SnapshotInsider {
  ticker: string;
  filingDate: string;
  insiderName: string;
  insiderTitle: string;
  totalValue: number;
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

function fmtUsd(dollars: number): string {
  if (Math.abs(dollars) >= 1e6) return `$${(dollars / 1e6).toFixed(2)}M`;
  if (Math.abs(dollars) >= 1e3) return `$${(dollars / 1e3).toFixed(0)}K`;
  return `$${Math.round(dollars)}`;
}

async function loadFromPublicApi(): Promise<{ companies: SnapshotCompany[]; insiders: SnapshotInsider[] } | null> {
  if (process.argv.includes("--local")) return null;
  try {
    const [sbcRes, buybackRes, fcfRes, signalsRes] = await Promise.all([
      fetch(`${siteUrl}/api/v1/lenses/hidden-dilution?limit=15`),
      fetch(`${siteUrl}/api/v1/lenses/buybacks?limit=15`),
      fetch(`${siteUrl}/api/v1/lenses/cash-machines?limit=15`),
      fetch(`${siteUrl}/api/v1/signals?type=insiders&limit=10`),
    ]);
    if (!sbcRes.ok || !buybackRes.ok || !fcfRes.ok || !signalsRes.ok) return null;

    type ApiCompany = {
      ticker: string;
      name: string;
      sector: string;
      market_cap_m: number;
      sbc_pct_revenue: number;
      true_fcf_margin_pct: number | null;
      net_dilution_4y_cagr_pct: number;
      implied_10y_revenue_cagr_pct: number | null;
    };

    const [sbcJson, buybackJson, fcfJson, signalsJson] = (await Promise.all([
      sbcRes.json(),
      buybackRes.json(),
      fcfRes.json(),
      signalsRes.json(),
    ])) as [
      { companies?: ApiCompany[] },
      { companies?: ApiCompany[] },
      { companies?: ApiCompany[] },
      {
        insider_buys?: {
          ticker: string;
          filing_date: string;
          insider_name: string;
          insider_title: string;
          total_value_usd: number;
        }[];
      },
    ];

    const byTicker = new Map<string, SnapshotCompany>();
    for (const row of [
      ...(sbcJson.companies ?? []),
      ...(buybackJson.companies ?? []),
      ...(fcfJson.companies ?? []),
    ]) {
      byTicker.set(row.ticker, {
        ticker: row.ticker,
        name: row.name,
        sector: row.sector,
        marketCap: row.market_cap_m,
        revenue: 1000,
        sbcPctRevenue: row.sbc_pct_revenue,
        trueFcfMargin: row.true_fcf_margin_pct ?? 0,
        netDilutionCagr: row.net_dilution_4y_cagr_pct,
        impliedCagr: row.implied_10y_revenue_cagr_pct,
        equityLensOnly: row.true_fcf_margin_pct === null,
      });
    }

    const insiders: SnapshotInsider[] = (signalsJson.insider_buys ?? []).map((item) => ({
      ticker: item.ticker,
      filingDate: item.filing_date,
      insiderName: item.insider_name,
      insiderTitle: item.insider_title,
      totalValue: item.total_value_usd,
    }));

    if (byTicker.size === 0) return null;
    return { companies: [...byTicker.values()], insiders };
  } catch {
    return null;
  }
}

async function loadFromBundledFallback(): Promise<{ companies: SnapshotCompany[]; insiders: SnapshotInsider[] }> {
  const [{ default: companiesJson }, { default: insiderMap }] = await Promise.all([
    import("../src/data/generated/companies.json", { with: { type: "json" } }),
    import("../src/data/generated/insider-trades.json", { with: { type: "json" } }),
  ]);

  const raw = companiesJson as unknown;
  const snapshots: CompanySnapshot[] = Array.isArray(raw)
    ? (raw as CompanySnapshot[])
    : Object.values(raw as Record<string, CompanySnapshot>);
  const companies: SnapshotCompany[] = snapshots
    .filter((c) => c.annuals && c.annuals.length > 0 && c.marketCap > 0)
    .map((c) => {
      const val = computeCompanyValuation(c);
      return {
        ticker: c.ticker,
        name: c.name,
        sector: c.sector,
        marketCap: c.marketCap,
        revenue: val.latest.revenue,
        sbcPctRevenue: val.latest.sbcPctRevenue,
        trueFcfMargin: val.latest.trueFcfMargin,
        netDilutionCagr: val.netDilutionCagr,
        impliedCagr: val.reverseDcf ? val.reverseDcf.impliedRevenueCagrPct : null,
        equityLensOnly: isFinancialInstitution(c),
      };
    });

  const insiders: SnapshotInsider[] = Object.entries(
    insiderMap as Record<
      string,
      { filingDate: string; insiderName: string; insiderTitle: string; transactionType: string; totalValue: number }[]
    >
  )
    .flatMap(([ticker, list]) =>
      list
        .filter((t) => t.transactionType === "Buy")
        .map((t) => ({
          ticker,
          filingDate: t.filingDate,
          insiderName: t.insiderName,
          insiderTitle: t.insiderTitle,
          totalValue: t.totalValue,
        }))
    )
    .sort((a, b) => b.filingDate.localeCompare(a.filingDate) || b.totalValue - a.totalValue)
    .slice(0, 10);

  return { companies, insiders };
}

export function buildWeeklySnapshotMarkdown(
  companies: readonly SnapshotCompany[],
  insiders: readonly SnapshotInsider[],
  asOfDate: string
): string {
  const industrial = companies.filter((c) => !c.equityLensOnly && c.revenue >= 500);

  const highestSbc = [...industrial]
    .sort((a, b) => b.sbcPctRevenue - a.sbcPctRevenue)
    .slice(0, 10);

  const buybackCannibals = [...industrial]
    .filter((c) => c.marketCap >= 10_000 && c.netDilutionCagr < 0)
    .sort((a, b) => a.netDilutionCagr - b.netDilutionCagr)
    .slice(0, 10);

  const topTrueFcf = [...industrial]
    .filter((c) => c.trueFcfMargin <= 80 && c.sbcPctRevenue <= 10)
    .sort((a, b) => b.trueFcfMargin - a.trueFcfMargin)
    .slice(0, 10);

  const lines: string[] = [
    "# Amber Weekly SEC Fundamental Snapshot",
    "",
    `Updated ${asOfDate} directly from SEC EDGAR filings via [Amber](${siteUrl}). Explore interactive charts, full rankings, and keyless CSV/JSON/MCP endpoints at [${siteUrl}](${siteUrl}).`,
    "",
    "## Highest Stock-Based Compensation (% of Revenue)",
    "",
    `Full live ranking: [${siteUrl}/rankings/highest-stock-based-compensation](${siteUrl}/rankings/highest-stock-based-compensation)`,
    "",
    "| Company | Sector | Market Cap | SBC % Rev | True FCF Margin | 4Y Share Trend |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    ...highestSbc.map(
      (c) =>
        `| [${c.ticker}](${siteUrl}/t/${c.ticker}/sbc) (${c.name}) | ${c.sector} | ${fmtCap(c.marketCap)} | ${fmtPct(c.sbcPctRevenue)} | ${fmtPct(c.trueFcfMargin)} | ${fmtPct(c.netDilutionCagr, true)}/yr |`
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
        `| [${c.ticker}](${siteUrl}/t/${c.ticker}/sbc) (${c.name}) | ${c.sector} | ${fmtCap(c.marketCap)} | ${fmtPct(c.netDilutionCagr, true)}/yr | ${fmtPct(c.trueFcfMargin)} | ${fmtPct(c.sbcPctRevenue)} |`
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
      "## Notable Open-Market Insider Purchases (SEC Form 4)",
      "",
      `Full live feed: [${siteUrl}/rankings/largest-insider-buys](${siteUrl}/rankings/largest-insider-buys)`,
      "",
      "| Filing Date | Ticker | Insider | Role | Purchase Value |",
      "| --- | --- | --- | --- | ---: |",
      ...insiders.map(
        (t) =>
          `| ${t.filingDate} | [${t.ticker}](${siteUrl}/t/${t.ticker}/insiders) | ${t.insiderName} | ${t.insiderTitle} | ${fmtUsd(t.totalValue)} |`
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
  const data = (await loadFromPublicApi()) ?? (await loadFromBundledFallback());
  const asOfDate = new Date().toISOString().slice(0, 10);
  const markdown = buildWeeklySnapshotMarkdown(data.companies, data.insiders, asOfDate);
  writeFileSync(outputPath, markdown, "utf8");
  console.log(`Wrote ${outputPath} (${data.companies.length} companies, ${data.insiders.length} insider buys).`);
}
