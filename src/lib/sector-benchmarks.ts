import { SITE_NAME, SITE_URL } from "./site.ts";

/** The index fields sector benchmarks read, so pages and agents share one calculation. */
export interface SectorBenchmarkRow {
  ticker: string;
  name: string;
  sector: string;
  marketCap: number;
  trueFcfMargin: number;
  sbcPctRevenue: number;
  netDilutionCagr: number | null;
  impliedCagr: number | null;
  priceAsOf?: string | null;
  scenarioBasis: { equityLensOnly?: boolean };
}

export interface SectorMedians {
  trueFcfMargin: number | null;
  sbcPctRevenue: number | null;
  netDilutionCagr: number | null;
  impliedCagr: number | null;
}

export interface SectorSummary {
  sector: string;
  slug: string;
  count: number;
  medians: SectorMedians;
  priceAsOf: string | null;
}

export function sectorSlug(sector: string): string {
  return sector
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** Margins exclude equity-lens businesses such as banks, whose operating cash flow is not comparable. */
function hasComparableCashFlow(row: SectorBenchmarkRow) {
  return !row.scenarioBasis.equityLensOnly;
}

export function summarizeSector(sector: string, rows: readonly SectorBenchmarkRow[]): SectorSummary {
  const members = rows.filter(row => row.sector === sector);
  const margins = members.filter(hasComparableCashFlow).map(row => row.trueFcfMargin);
  const implied = members.flatMap(row => row.impliedCagr !== null && Number.isFinite(row.impliedCagr) ? [row.impliedCagr] : []);
  const dates = members.flatMap(row => row.priceAsOf ? [row.priceAsOf] : []).sort();
  return {
    sector,
    slug: sectorSlug(sector),
    count: members.length,
    medians: {
      // Fewer than three companies makes a median read like a single company's figure.
      trueFcfMargin: margins.length >= 3 ? median(margins) : null,
      sbcPctRevenue: members.length >= 3 ? median(members.map(row => row.sbcPctRevenue)) : null,
      netDilutionCagr: median(members.flatMap(row => row.netDilutionCagr ?? [])),
      impliedCagr: median(implied),
    },
    priceAsOf: dates.at(-1) ?? null,
  };
}

export function summarizeSectors(rows: readonly SectorBenchmarkRow[]): SectorSummary[] {
  return [...new Set(rows.map(row => row.sector))]
    .map(sector => summarizeSector(sector, rows))
    .sort((a, b) => b.count - a.count || a.sector.localeCompare(b.sector));
}

export function findSector(rows: readonly SectorBenchmarkRow[], query: string): string | null {
  const target = query.trim().toLowerCase();
  if (!target) return null;
  return rows.find(row => row.sector.toLowerCase() === target || sectorSlug(row.sector) === target)?.sector ?? null;
}

const round = (value: number | null, digits = 2) => value === null ? null : Number(value.toFixed(digits));

function summaryPayload(summary: SectorSummary) {
  return {
    sector: summary.sector,
    sector_slug: summary.slug,
    companies: summary.count,
    median_true_fcf_margin_pct: round(summary.medians.trueFcfMargin),
    median_sbc_pct_revenue: round(summary.medians.sbcPctRevenue),
    median_net_dilution_4y_cagr_pct: round(summary.medians.netDilutionCagr),
    median_implied_10y_revenue_cagr_pct: round(summary.medians.impliedCagr),
    prices_as_of: summary.priceAsOf,
    url: `${SITE_URL}/sectors/${summary.slug}`,
    api_url: `${SITE_URL}/api/v1/sectors/${summary.slug}`,
  };
}

function companyPayload(row: SectorBenchmarkRow) {
  const cash = hasComparableCashFlow(row);
  return {
    ticker: row.ticker,
    name: row.name,
    market_cap_m: Math.round(row.marketCap),
    true_fcf_margin_pct: cash ? round(row.trueFcfMargin) : null,
    sbc_pct_revenue: round(row.sbcPctRevenue),
    net_dilution_4y_cagr_pct: round(row.netDilutionCagr),
    implied_10y_revenue_cagr_pct: round(row.impliedCagr),
    url: `${SITE_URL}/t/${row.ticker}`,
  };
}

const METHOD = "Medians across Amber's covered companies in the sector. True FCF is operating cash flow less capital spending and stock compensation; banks and other equity-lens businesses are left out of the margin median. Priced-in growth is the 10-year revenue growth implied by the latest close.";

export function buildSectorList(rows: readonly SectorBenchmarkRow[]) {
  return { method: METHOD, sectors: summarizeSectors(rows).map(summaryPayload) };
}

/** One sector's benchmark and members by market cap, with an optional company placed against the medians. */
export function buildSectorDetail(rows: readonly SectorBenchmarkRow[], sector: string, ticker?: string) {
  const summary = summarizeSector(sector, rows);
  const members = rows.filter(row => row.sector === sector).sort((a, b) => b.marketCap - a.marketCap);
  const focus = ticker ? members.find(row => row.ticker === ticker.toUpperCase()) : undefined;
  const versus = (value: number | null, benchmark: number | null) =>
    value === null || benchmark === null ? null : round(value - benchmark);
  return {
    method: METHOD,
    ...summaryPayload(summary),
    ...(focus ? {
      company_vs_median: {
        ticker: focus.ticker,
        true_fcf_margin_pts: versus(hasComparableCashFlow(focus) ? focus.trueFcfMargin : null, summary.medians.trueFcfMargin),
        sbc_pct_revenue_pts: versus(focus.sbcPctRevenue, summary.medians.sbcPctRevenue),
        net_dilution_4y_cagr_pts: versus(focus.netDilutionCagr, summary.medians.netDilutionCagr),
        implied_10y_revenue_cagr_pts: versus(focus.impliedCagr, summary.medians.impliedCagr),
      },
    } : {}),
    members: members.map(companyPayload),
  };
}

const pct = (value: number | null) => value === null ? "N/A" : `${value.toFixed(1)}%`;
const signed = (value: number | null) => value === null ? "N/A" : `${value > 0 ? "+" : ""}${value.toFixed(1)}%`;
const points = (value: number | null) => value === null ? "N/A" : `${value > 0 ? "+" : ""}${value.toFixed(1)} pts`;

export function formatSectorListMarkdown(list: ReturnType<typeof buildSectorList>) {
  return [
    `# ${SITE_NAME} sector benchmarks`,
    "",
    `> ${list.method}`,
    "",
    "| Sector | Companies | Median True FCF margin | Median SBC / revenue | Median share change (4Y/yr) | Median priced-in growth (10Y) |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...list.sectors.map(s =>
      `| [${s.sector}](${s.url}) | ${s.companies} | ${pct(s.median_true_fcf_margin_pct)} | ${pct(s.median_sbc_pct_revenue)} | ${signed(s.median_net_dilution_4y_cagr_pct)} | ${pct(s.median_implied_10y_revenue_cagr_pct)} |`),
    "",
    `Each sector has JSON and Markdown at ${SITE_URL}/api/v1/sectors/{sector_slug}.`,
    "",
  ].join("\n");
}

export function formatSectorMarkdown(detail: ReturnType<typeof buildSectorDetail>) {
  const lines = [
    `# ${detail.sector} sector benchmarks`,
    "",
    `> ${detail.companies} companies${detail.prices_as_of ? `, prices as of ${detail.prices_as_of}` : ""}. ${detail.method} Interactive page: ${detail.url}`,
    "",
    "| Median | Value |",
    "| --- | ---: |",
    `| True FCF margin | ${pct(detail.median_true_fcf_margin_pct)} |`,
    `| Stock compensation / revenue | ${pct(detail.median_sbc_pct_revenue)} |`,
    `| Share change, 4Y annualized | ${signed(detail.median_net_dilution_4y_cagr_pct)} |`,
    `| Priced-in revenue growth, 10Y | ${pct(detail.median_implied_10y_revenue_cagr_pct)} |`,
    "",
  ];
  if ("company_vs_median" in detail && detail.company_vs_median) {
    const v = detail.company_vs_median;
    lines.push(
      `## ${v.ticker} against the median (percentage points)`,
      "",
      `True FCF margin ${points(v.true_fcf_margin_pts)}, SBC / revenue ${points(v.sbc_pct_revenue_pts)}, share change ${points(v.net_dilution_4y_cagr_pts)}, priced-in growth ${points(v.implied_10y_revenue_cagr_pts)}.`,
      "",
    );
  }
  lines.push(
    "## Companies by market cap",
    "",
    "| Ticker | Company | Market cap ($M) | True FCF margin | SBC / revenue | Share change (4Y/yr) | Priced-in growth (10Y) |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    ...detail.members.map(c =>
      `| [${c.ticker}](${c.url}) | ${c.name.replace(/\|/g, "/")} | ${c.market_cap_m.toLocaleString("en-US")} | ${pct(c.true_fcf_margin_pct)} | ${pct(c.sbc_pct_revenue)} | ${signed(c.net_dilution_4y_cagr_pct)} | ${pct(c.implied_10y_revenue_cagr_pct)} |`),
    "",
  );
  return lines.join("\n");
}
