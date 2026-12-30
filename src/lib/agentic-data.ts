import { operatingWithheldReason } from "./operating-valuation/withheld-reason.ts";
import { describeOperatingCheck } from "./operating-valuation/five-year-operating-check.ts";
import type { InsiderTradeItem } from "@/components/InsiderRadar";
import type { SearchIndexEntry } from "@/data/search-index";
import {
  computeCompanyValuation,
  formatCurrencyCompact,
  formatAnnualRate,
  formatPct,
  formatShareCount,
  asciiSigns,
  isFinancialInstitution,
  reverseDcfTargetMargin,
  type CompanySnapshot,
} from "./finance.ts";
import { formatReverseDcfGrowth } from "./reverse-dcf-display.ts";
import { formatInsiderName, formatInsiderShares, formatInsiderTitle } from "./insider-format.ts";
import { DISCOVERY_LENSES, type LensFilterContext } from "./insights.ts";
import { SITE_NAME, SITE_URL } from "./site.ts";
import { topRanked } from "./top-ranked.ts";
import type { OperatingCompanyShadow } from "./operating-valuation/company-shadow.ts";
import { companyValuationEvidence } from "./valuation-evidence.ts";
import { officialValuation, type OfficialValuation } from "./official-valuation.ts";

import { sectorSlug } from "./sector-benchmarks.ts";
export { sectorSlug };

export interface PublicCompanyPayload {
  ticker: string;
  name: string;
  exchange: string;
  sector: string;
  sector_slug: string;
  cik: string;
  price_usd: number;
  price_as_of: string | null;
  market_cap_m: number;
  enterprise_value_m: number;
  cash_and_equiv_m: number;
  total_debt_m: number;
  net_cash_m: number;
  latest_period: string;
  last_filing: {
    type: string;
    date: string;
    accession_number: string;
  };
  metrics: {
    revenue_m: number;
    reported_fcf_m: number | null;
    sbc_m: number;
    sbc_pct_revenue: number;
    true_fcf_m: number | null;
    true_fcf_margin_pct: number | null;
    diluted_shares_m: number;
    net_dilution_4y_cagr_pct: number | null;
    implied_10y_revenue_cagr_pct: number | null;
    reverse_dcf: {
      status: "solved" | "low" | "high" | "negative-ev";
      implied_revenue_cagr_pct: number | null;
      wacc_pct: number;
      terminal_ev_to_true_fcf: number;
      year_10_reported_fcf_margin_pct: number;
      sbc_drag_pct: number;
      year_10_true_fcf_margin_pct: number;
    } | null;
  };
  recent_filing_diffs: Array<{
    id: string;
    filing_type: string;
    filing_date: string;
    section: string;
    category: string;
    materiality: string;
    headline: string;
    summary: string;
    url: string;
  }>;
  recent_insider_buys: Array<{
    filing_date: string;
    insider_name: string;
    insider_title: string;
    shares: number;
    price_per_share: number;
    total_value_m: number;
  }>;
  urls: {
    overview: string;
    sbc_and_true_fcf: string;
    valuation: string;
    filings: string;
    rss: string;
    embed_sankey: string | null;
    embed_true_fcf: string | null;
  };
  attribution: string;
  researchValuation?: ReturnType<typeof companyValuationEvidence>["researchValuation"];
  valuationSensitivity?: ReturnType<typeof companyValuationEvidence>["valuationSensitivity"];
  officialValuation: OfficialValuation;
  operatingValuation?: OperatingCompanyShadow;
  operatingValuationShadow?: OperatingCompanyShadow;
}

export function buildPublicCompanyPayload(
  company: CompanySnapshot,
  insiderTrades: InsiderTradeItem[] = [],
  operatingValuationShadow?: OperatingCompanyShadow,
  official?: OfficialValuation,
): PublicCompanyPayload {
  const { latest, enterpriseValue, netDilutionCagr, reverseDcf, defaultDcf } =
    computeCompanyValuation(company);
  const resolvedValuation = official ?? officialValuation(company.ticker, company.cik, operatingValuationShadow);
  const netCash = company.cashAndEquiv - company.totalDebt;
  const equityLensOnly = isFinancialInstitution(company);

  const recentDiffs = company.filingDiffs.slice(0, 5).map((d) => ({
    id: d.id,
    filing_type: d.filingType,
    filing_date: d.filingDate,
    section: d.section,
    category: d.category,
    materiality: d.materiality,
    headline: d.headline,
    summary: d.summary,
    url: `${SITE_URL}/filings/${encodeURIComponent(d.id)}`,
  }));

  const recentBuys = insiderTrades
    .filter((t) => t.transactionType === "Buy")
    .slice(0, 5)
    .map((t) => ({
      filing_date: t.filingDate,
      insider_name: formatInsiderName(t.insiderName),
      insider_title: formatInsiderTitle(t.insiderTitle),
      shares: t.shares,
      price_per_share: Number(t.pricePerShare.toFixed(2)),
      total_value_m: t.totalValue,
    }));

  return {
    ticker: company.ticker,
    name: company.name,
    exchange: company.exchange,
    sector: company.sector,
    sector_slug: sectorSlug(company.sector),
    cik: company.cik,
    price_usd: company.price,
    price_as_of: company.priceAsOf ?? null,
    market_cap_m: Math.round(company.marketCap),
    enterprise_value_m: Math.round(enterpriseValue),
    cash_and_equiv_m: Math.round(company.cashAndEquiv),
    total_debt_m: Math.round(company.totalDebt),
    net_cash_m: Math.round(netCash),
    latest_period: latest.fiscalYear,
    last_filing: {
      type: company.lastFiling.type,
      date: company.lastFiling.date,
      accession_number: company.lastFiling.accessionNumber,
    },
    metrics: {
      revenue_m: Math.round(latest.revenue),
      reported_fcf_m: equityLensOnly ? null : Math.round(latest.reportedFcf),
      sbc_m: Math.round(latest.sbc),
      sbc_pct_revenue: Number(latest.sbcPctRevenue.toFixed(2)),
      true_fcf_m: equityLensOnly ? null : Math.round(latest.trueFcf),
      true_fcf_margin_pct: equityLensOnly ? null : Number(latest.trueFcfMargin.toFixed(2)),
      diluted_shares_m: Number(latest.dilutedShares.toFixed(1)),
      net_dilution_4y_cagr_pct: netDilutionCagr === null ? null : Number(netDilutionCagr.toFixed(2)),
      implied_10y_revenue_cagr_pct:
        reverseDcf && reverseDcf.clamped !== "negative-ev"
          ? Number(reverseDcf.impliedRevenueCagrPct.toFixed(2))
          : null,
      reverse_dcf: reverseDcf ? {
        status: reverseDcf.clamped ?? "solved",
        implied_revenue_cagr_pct: reverseDcf.clamped === "negative-ev" ? null : reverseDcf.impliedRevenueCagrPct,
        wacc_pct: defaultDcf.wacc,
        terminal_ev_to_true_fcf: defaultDcf.terminalMultiple,
        year_10_reported_fcf_margin_pct: defaultDcf.targetFcfMargin,
        sbc_drag_pct: defaultDcf.sbcDragPct,
        year_10_true_fcf_margin_pct: reverseDcfTargetMargin(defaultDcf.targetFcfMargin, defaultDcf.sbcDragPct),
      } : null,
    },
    recent_filing_diffs: recentDiffs,
    recent_insider_buys: recentBuys,
    urls: {
      overview: `${SITE_URL}/t/${company.ticker}`,
      sbc_and_true_fcf: `${SITE_URL}/t/${company.ticker}/sbc`,
      valuation: `${SITE_URL}/t/${company.ticker}/valuation`,
      filings: `${SITE_URL}/t/${company.ticker}/filings`,
      rss: `${SITE_URL}/t/${company.ticker}/feed.xml`,
      embed_sankey: equityLensOnly ? null : `${SITE_URL}/embed/${company.ticker}?chart=sankey`,
      embed_true_fcf: equityLensOnly ? null : `${SITE_URL}/embed/${company.ticker}?chart=true-fcf`,
    },
    attribution: `SEC EDGAR verified data via ${SITE_NAME} (${SITE_URL}/t/${company.ticker})`,
    officialValuation: resolvedValuation,
    ...companyValuationEvidence(company.ticker, company.cik, resolvedValuation),
    ...(operatingValuationShadow ? { operatingValuation: operatingValuationShadow, operatingValuationShadow } : {}),
  };
}

export function formatCompanyMarkdown(payload: PublicCompanyPayload): string {
  const m = payload.metrics;
  const reverse = m.reverse_dcf;
  const growth = reverse?.implied_revenue_cagr_pct != null
    ? formatReverseDcfGrowth(reverse.implied_revenue_cagr_pct, reverse.status === "solved" ? null : reverse.status) : "N/A";
  const netBalanceLabel =
    payload.net_cash_m >= 0
      ? `+${formatCurrencyCompact(payload.net_cash_m)} net cash`
      : `${formatCurrencyCompact(Math.abs(payload.net_cash_m))} net debt`;

  const lines: string[] = [
    `# ${payload.name} (${payload.ticker})`,
    "",
    `> ${payload.exchange}, ${payload.sector}, SEC ${payload.last_filing.type} (${payload.last_filing.date}), Interactive model: ${payload.urls.overview}`,
    "",
    "## Key Fundamentals (SEC EDGAR Verified)",
    `| Metric | Value |`,
    `| --- | --- |`,
    `| Price | $${payload.price_usd.toFixed(2)} (${payload.price_as_of ? `close ${payload.price_as_of}` : "close date unavailable"}) |`,
    `| Market Cap | ${formatCurrencyCompact(payload.market_cap_m)} |`,
    `| Enterprise Value | ${formatCurrencyCompact(payload.enterprise_value_m)} |`,
    `| Balance Sheet | ${netBalanceLabel} (Cash ${formatCurrencyCompact(payload.cash_and_equiv_m)} vs. Debt ${formatCurrencyCompact(payload.total_debt_m)}) |`,
    `| Revenue (${payload.latest_period}) | ${formatCurrencyCompact(m.revenue_m)} |`,
    `| Reported FCF | ${m.reported_fcf_m === null ? "N/A (Sector-native lens)" : formatCurrencyCompact(m.reported_fcf_m)} |`,
    `| Stock-Based Compensation (SBC) | ${formatCurrencyCompact(m.sbc_m)} (${formatPct(m.sbc_pct_revenue)} of revenue) |`,
    `| **True FCF (FCF − SBC)** | ${m.true_fcf_m === null ? "N/A (Sector-native lens)" : `**${formatCurrencyCompact(m.true_fcf_m)} (${formatPct(m.true_fcf_margin_pct)} margin)**`} |`,
    `| 4Y Share Count Trend | ${formatAnnualRate(m.net_dilution_4y_cagr_pct)} (${formatShareCount(m.diluted_shares_m)} diluted shares) |`,
    `| Reverse DCF Priced-In 10Y Growth | ${growth === "N/A" ? growth : `${growth}/yr`} |`,
    "",
  ];

  if (payload.researchValuation) {
    const r = payload.researchValuation;
    lines.push("## Research valuation", `As of ${r.asOf}. Targets are for ${r.targetDate}.`, "");
    for (const s of r.scenarios) {
      lines.push(`- ${s.name} case, $${s.fairValue.toFixed(2)} per share today, $${s.target.toFixed(2)} at the target date, $${s.yearFiveRevenueUsdBillions.toFixed(0)}B in year-five revenue.`);
    }
    lines.push("", `[Source filing](${r.sourceUrl})`, "");
  }
  if (payload.valuationSensitivity) {
    lines.push("## Changes in fair value per share", "Each assumption is rerun independently against the dated estimate.", "");
    for (const item of payload.valuationSensitivity.effects) {
      lines.push(`- ${item.assumption}: ${item.changeUsdPerShare >= 0 ? "+" : "−"}$${Math.abs(item.changeUsdPerShare).toFixed(2)}`);
    }
    lines.push("");
  }
  const shadow = payload.operatingValuationShadow;
  if (payload.officialValuation.status === "unavailable") {
    lines.push("## Amber valuation", `Unavailable: ${payload.officialValuation.reason}`, "");
  }
  if (!shadow && payload.officialValuation.status === "valued") {
    const value = payload.officialValuation;
    lines.push("## Amber valuation", `Valuation close: ${value.valuationDate}`,
      `Fair value: $${value.fairValue.toFixed(2)} per share. Five-year target: $${value.fiveYearTarget.toFixed(2)}. Entry ceiling: $${value.entryCeiling.toFixed(2)}.`);
    if (value.bank) lines.push(`Fair value includes $${value.bank.presentValueOfDistributions.toFixed(2)} of discounted distributions and $${value.bank.presentValueOfTerminalPrice.toFixed(2)} of discounted terminal price.`);
    lines.push("");
  }
  if (shadow) {
    lines.push("## Five-year operating valuation", `Valuation close: ${shadow.formationSession}`,
      "The model has been assessed on historical development data. Independent long-term results are pending.", "");
    if (shadow.status === "valued") {
      lines.push(`Formation price: $${shadow.formationPriceUsdPerShare.toFixed(2)} per share. Filing period ended ${shadow.filingPeriodEnd}.`);
      if (shadow.provisional) lines.push("The forecast uses provisional earnings-release data.");
      if (shadow.materialAcquisition) lines.push(`Growth in the year to ${shadow.materialAcquisition.through} includes a large acquisition. ${shadow.materialAcquisition.proFormaGrowth === undefined
        ? "The forecast does not separate purchased sales from organic growth."
        : `The forecast uses ${(shadow.materialAcquisition.proFormaGrowth * 100).toFixed(1)}% growth, which leaves out the purchased sales.`}`);
      const official = payload.officialValuation;
      if (official.status === "valued") {
        const discount = official.comparison.discount;
        const comparison = discount >= 0 ? "below" : "above";
        lines.push(`Five-year estimate of value at the formation close: $${official.fairValue.toFixed(2)} per share, discounted from the future target at ${(official.hurdleRate * 100).toFixed(0)}% per year. The formation price is ${(Math.abs(discount) * 100).toFixed(1)}% ${comparison} that estimate.`);
      }
      lines.push("", "| Horizon | Future USD per share | Entry ceiling USD per share | Method |",
        "| --- | --- | --- | --- |");
      for (const target of shadow.targets) {
        lines.push(`| ${target.years} years${target.evidenceStatus === "exploratory" ? " (exploratory)" : ""} | $${target.futureUsdPerShare.toFixed(2)} | $${target.entryCeilingUsdPerShare.toFixed(2)} | ${target.method} |`);
      }
      const exploratory = shadow.targets.find(target => target.evidenceStatus === "exploratory");
      if (exploratory) {
        const benchmarks = exploratory.fixedGrowthBenchmarksUsdPerShare;
        lines.push(`The ${exploratory.years}-year forecast is exploratory. Starting-price benchmarks at 8% and 10% annual growth are $${benchmarks.fixed8.toFixed(2)} and $${benchmarks.fixed10.toFixed(2)} per share.`, "");
      }
      lines.push(`The entry ceiling uses a ${(shadow.minimumDiscount * 100).toFixed(0)}% discount and a ${(shadow.benchmarkRate * 100).toFixed(0)}% annual benchmark rate.`, "");
      lines.push("### Five-year operating scenario", ...describeOperatingCheck(shadow.fiveYearOperatingCheck), "");
    } else {
      lines.push(`Forecast withheld: ${operatingWithheldReason(shadow.reason)}.`, "");
    }
  }

  if (reverse) {
    lines.push(`Reverse DCF assumptions use ${formatPct(reverse.wacc_pct)} WACC, a ${reverse.terminal_ev_to_true_fcf}x terminal EV/True FCF multiple, and a ${formatPct(reverse.year_10_true_fcf_margin_pct)} year-10 True FCF margin (${formatPct(reverse.year_10_reported_fcf_margin_pct)} reported FCF margin and ${formatPct(reverse.sbc_drag_pct)} SBC drag).`, "");
  }

  if (payload.recent_filing_diffs.length > 0) {
    lines.push("## Recent SEC Filing Diffs");
    for (const d of payload.recent_filing_diffs) {
      lines.push(`- **${d.filing_type} (${d.filing_date}, ${d.materiality}) - ${d.headline}**: ${d.summary} ([View diff](${d.url}))`);
    }
    lines.push("");
  }

  if (payload.recent_insider_buys.length > 0) {
    lines.push("## Recent Open-Market Insider Buys (Form 4)");
    for (const b of payload.recent_insider_buys) {
      lines.push(
        `- **${b.filing_date}**: ${b.insider_name} (${b.insider_title}) bought ${formatInsiderShares(b.shares)} shares at $${b.price_per_share.toFixed(2)} (${formatCurrencyCompact(b.total_value_m)})`
      );
    }
    lines.push("");
  }

  lines.push("## Interactive Amber Links");
  lines.push(`- ${payload.urls.embed_sankey ? "Overview & Revenue Sankey" : "Company Overview"}: ${payload.urls.overview}`);
  lines.push(`- ${payload.urls.embed_true_fcf ? "SBC, Dilution & True FCF Bridge" : "SBC & Dilution"}: ${payload.urls.sbc_and_true_fcf}`);
  lines.push(`- ${m.implied_10y_revenue_cagr_pct !== null ? "Reverse DCF & " : ""}5-Year Scenario Studio: ${payload.urls.valuation}`);
  lines.push(`- SEC Filing Diffs & Form 4 Insiders: ${payload.urls.filings}`);
  lines.push("");

  return asciiSigns(lines.join("\n"));
}

export interface AgentScreenerFilters {
  lens?: string;
  sector?: string;
  minTrueFcfMargin?: number;
  maxSbcPct?: number;
  maxImpliedCagr?: number;
  maxDilution?: number;
  minMarketCapB?: number;
  limit?: number;
}

const NUMERIC_SCREEN_FILTERS = [
  "minTrueFcfMargin", "maxSbcPct", "maxImpliedCagr", "maxDilution", "minMarketCapB", "limit",
] as const;

export function parseAgentScreenerFilters(
  read: (key: keyof AgentScreenerFilters) => unknown,
  source: "query" | "json",
): { filters: AgentScreenerFilters } | { error: string } {
  const filters: AgentScreenerFilters = {};
  for (const key of ["lens", "sector"] as const) {
    const value = read(key);
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim()) return { error: `Invalid ${key} filter.` };
    filters[key] = value.trim();
  }
  if (filters.lens && !DISCOVERY_LENSES.some(({ id }) => id === filters.lens)) {
    return { error: `Unknown screener lens: ${filters.lens}.` };
  }
  for (const key of NUMERIC_SCREEN_FILTERS) {
    const raw = read(key);
    if (raw === undefined) continue;
    const value = source === "query" && typeof raw === "string" && raw.trim()
      ? Number(raw) : raw;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return { error: `The ${key} filter must be a finite number.` };
    }
    if (key === "limit" && (!Number.isInteger(value) || value < 1 || value > 50)) {
      return { error: "Limit must be a whole number between 1 and 50." };
    }
    filters[key] = value;
  }
  return { filters };
}

export function screenCompaniesForAgent<T extends SearchIndexEntry>(
  entries: readonly T[],
  filters: AgentScreenerFilters,
  lensContext?: LensFilterContext,
  withValuation?: (entry: T) => SearchIndexEntry,
  /** "lens" ranks a lens's matches the way its page does; the default is largest company first. */
  order: "market_cap" | "lens" = "market_cap",
) {
  let list: readonly T[] = entries;

  if (filters.sector) {
    const target = filters.sector.trim().toLowerCase();
    list = list.filter(
      (e) =>
        e.sector.toLowerCase() === target || sectorSlug(e.sector) === target
    );
  }

  if (typeof filters.minTrueFcfMargin === "number" && Number.isFinite(filters.minTrueFcfMargin)) {
    list = list.filter(
      (e) => !e.scenarioBasis.equityLensOnly && e.trueFcfMargin >= filters.minTrueFcfMargin!
    );
  }
  if (typeof filters.maxSbcPct === "number" && Number.isFinite(filters.maxSbcPct)) {
    list = list.filter((e) => e.sbcPctRevenue <= filters.maxSbcPct!);
  }
  if (typeof filters.maxImpliedCagr === "number" && Number.isFinite(filters.maxImpliedCagr)) {
    list = list.filter(
      (e) => e.impliedCagr !== null && e.impliedCagr <= filters.maxImpliedCagr!
    );
  }
  if (typeof filters.maxDilution === "number" && Number.isFinite(filters.maxDilution)) {
    list = list.filter((e) => e.netDilutionCagr !== null && e.netDilutionCagr <= filters.maxDilution!);
  }
  if (typeof filters.minMarketCapB === "number" && Number.isFinite(filters.minMarketCapB)) {
    list = list.filter((e) => e.marketCap >= filters.minMarketCapB! * 1000);
  }

  const lens = DISCOVERY_LENSES.find(({ id }) => id === filters.lens);
  const byMarketCap = (a: SearchIndexEntry, b: SearchIndexEntry) => b.marketCap - a.marketCap;
  const rank = lens && order === "lens"
    ? (a: SearchIndexEntry, b: SearchIndexEntry) => lens.sort(a, b, lensContext) || byMarketCap(a, b)
    : byMarketCap;
  // Only Underpriced needs published valuations to determine membership.
  if (lens?.id === "underpriced" && withValuation) {
    const valued = list.map(withValuation).filter(entry => lens.filter(entry, lensContext));
    return formatScreenerMatches(valued, filters, rank);
  }
  if (lens) list = list.filter(entry => lens.filter(entry, lensContext));
  return formatScreenerMatches(list, filters, rank, withValuation);
}

function formatScreenerMatches<T extends SearchIndexEntry>(
  list: readonly T[],
  filters: AgentScreenerFilters,
  rank: (a: SearchIndexEntry, b: SearchIndexEntry) => number,
  withValuation?: (entry: T) => SearchIndexEntry,
) {
  const limit = Math.max(1, Math.min(50, Math.round(filters.limit ?? 20)));

  const page = topRanked(list, limit, rank);
  const companies = withValuation ? page.map(withValuation) : page;
  return {
    total_matches: list.length,
    returned: Math.min(limit, list.length),
    companies: companies.map((c) => ({
      ticker: c.ticker,
      name: c.name,
      ...(c.officialValuation ? { officialValuation: c.officialValuation } : {}),
      ...(c.operatingValuation ? { operatingValuation: c.operatingValuation } : {}),
      ...(c.operatingValuationShadow ? { operatingValuationShadow: c.operatingValuationShadow } : {}),
      ...(filters.lens === "underpriced" && c.officialValuation?.status === "valued" ? {
        underpriced_valuation_basis: {
          as_of: c.officialValuation.comparison.date,
          price_usd: c.officialValuation.comparison.price,
          upside_pct: c.officialValuation.comparison.upside * 100,
        },
      } : {}),
      fair_value_usd: c.fairValue ?? null,
      fair_value_upside_pct: c.fairValueUpsidePct ?? null,
      sector: c.sector,
      market_cap_m: Math.round(c.marketCap),
      true_fcf_m: c.scenarioBasis.equityLensOnly ? null : Math.round(c.trueFcf),
      true_fcf_margin_pct: c.scenarioBasis.equityLensOnly ? null : Number(c.trueFcfMargin.toFixed(2)),
      sbc_pct_revenue: Number(c.sbcPctRevenue.toFixed(2)),
      net_dilution_4y_cagr_pct: c.netDilutionCagr === null ? null : Number(c.netDilutionCagr.toFixed(2)),
      implied_10y_revenue_cagr_pct:
        c.impliedCagr !== null ? Number(c.impliedCagr.toFixed(2)) : null,
      url: `${SITE_URL}/t/${c.ticker}`,
    })),
  };
}
