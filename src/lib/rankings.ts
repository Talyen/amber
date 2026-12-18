import type { InsiderBuySummary } from "@/data/filing-summaries";
import type { SearchIndexEntry } from "@/data/search-index";

export type RankingSlug =
  | "highest-stock-based-compensation"
  | "biggest-share-buybacks"
  | "lowest-implied-growth"
  | "largest-insider-buys"
  | "highest-true-fcf-margin";

export interface RankingDefinition {
  slug: RankingSlug;
  title: string;
  shortTitle: string;
  seoTitle: string;
  description: string;
  subtitle: string;
  tickerSubroute: "sbc" | "valuation" | "filings";
  metricLabel: string;
}

export const RANKING_DEFINITIONS: readonly RankingDefinition[] = [
  {
    slug: "highest-stock-based-compensation",
    title: "Highest Stock-Based Compensation",
    shortTitle: "Highest SBC %",
    seoTitle: "Companies with the Highest Stock-Based Compensation (SEC Data)",
    description:
      "Live ranking of US public companies where stock-based compensation consumes the largest share of revenue and free cash flow, updated nightly from SEC EDGAR filings.",
    subtitle: "US companies ($500M+ revenue) ranked by stock-based compensation as a share of revenue.",
    tickerSubroute: "sbc",
    metricLabel: "SBC % Rev",
  },
  {
    slug: "biggest-share-buybacks",
    title: "Biggest Share Buybacks",
    shortTitle: "Share Cannibals",
    seoTitle: "Biggest Share Buybacks: Companies Shrinking Share Count Fastest",
    description:
      "Live ranking of cash-generative US companies reducing diluted share count fastest over the past four years, verified from SEC EDGAR filings.",
    subtitle: "Cash-generative US companies ($500M+ revenue) ranked by 4-year net diluted share count reduction.",
    tickerSubroute: "sbc",
    metricLabel: "4Y Share Chg",
  },
  {
    slug: "lowest-implied-growth",
    title: "Lowest Implied Growth (Reverse DCF)",
    shortTitle: "Lowest Implied Growth",
    seoTitle: "Lowest Implied Growth Stocks: Live Reverse DCF Ranking",
    description:
      "Live ranking of high-margin, cash-generative US companies with the lowest 10-year revenue growth priced into their current valuation via Reverse DCF.",
    subtitle: "Non-financial companies ($500M+ revenue, 10%+ True FCF margin) ranked by lowest Reverse DCF implied 10Y growth.",
    tickerSubroute: "valuation",
    metricLabel: "Implied 10Y",
  },
  {
    slug: "largest-insider-buys",
    title: "Largest Open-Market Insider Buys",
    shortTitle: "Insider Buys",
    seoTitle: "Largest SEC Form 4 Open-Market Insider Buys (Live)",
    description:
      "Live ranking of the largest recent open-market executive and director stock purchases filed on SEC Form 4 across US public companies.",
    subtitle: "Recent open-market Form 4 purchases by executives and directors, ranked by total purchase value.",
    tickerSubroute: "filings",
    metricLabel: "Insider Buys",
  },
  {
    slug: "highest-true-fcf-margin",
    title: "Highest True Free Cash Flow Margin",
    shortTitle: "Highest True FCF %",
    seoTitle: "Highest Free Cash Flow Margin Stocks After Stock Comp (SEC Data)",
    description:
      "Live ranking of US public companies generating the highest True Free Cash Flow margin after deducting stock-based compensation, updated nightly from SEC EDGAR filings.",
    subtitle: "Non-financial US companies ($500M+ revenue) ranked by True Free Cash Flow margin (FCF minus SBC).",
    tickerSubroute: "sbc",
    metricLabel: "True FCF %",
  },
] as const;

export function getRankingDefinition(slug: string): RankingDefinition | null {
  return RANKING_DEFINITIONS.find((r) => r.slug === slug) ?? null;
}

export interface RankedCompanyRow {
  entry: SearchIndexEntry;
  insiderBuy?: InsiderBuySummary;
}

export function buildRankingRows(
  slug: RankingSlug,
  entries: readonly SearchIndexEntry[],
  insiderBuySummaries: Record<string, InsiderBuySummary>,
  limit = 40
): RankedCompanyRow[] {
  switch (slug) {
    case "highest-stock-based-compensation":
      return entries
        .filter((e) => !e.scenarioBasis.equityLensOnly && e.revenue >= 500 && e.sbc > 0 && Number.isFinite(e.sbcPctRevenue))
        .sort((a, b) => b.sbcPctRevenue - a.sbcPctRevenue)
        .slice(0, limit)
        .map((entry) => ({ entry }));

    case "biggest-share-buybacks":
      return entries
        .filter((e) => e.revenue >= 500 && e.reportedFcf > 0 && Number.isFinite(e.netDilutionCagr) && e.netDilutionCagr < -1)
        .sort((a, b) => a.netDilutionCagr - b.netDilutionCagr)
        .slice(0, limit)
        .map((entry) => ({ entry }));

    case "lowest-implied-growth":
      return entries
        .filter(
          (e) =>
            !e.scenarioBasis.equityLensOnly &&
            e.revenue >= 500 &&
            e.trueFcfMargin >= 10 &&
            e.impliedCagr !== null &&
            Number.isFinite(e.impliedCagr)
        )
        .sort((a, b) => (a.impliedCagr ?? Infinity) - (b.impliedCagr ?? Infinity))
        .slice(0, limit)
        .map((entry) => ({ entry }));

    case "largest-insider-buys": {
      const byTicker = new Map(entries.map((e) => [e.ticker, e]));
      return Object.values(insiderBuySummaries)
        .filter((summary) => summary.totalBuyValue > 0 && byTicker.has(summary.ticker))
        .sort((a, b) => b.totalBuyValue - a.totalBuyValue)
        .slice(0, limit)
        .map((insiderBuy) => ({
          entry: byTicker.get(insiderBuy.ticker)!,
          insiderBuy,
        }));
    }

    case "highest-true-fcf-margin":
      return entries
        .filter(
          (e) =>
            !e.scenarioBasis.equityLensOnly &&
            e.revenue >= 500 &&
            Number.isFinite(e.trueFcfMargin) &&
            e.trueFcfMargin > 0 &&
            e.trueFcfMargin <= 75
        )
        .sort((a, b) => b.trueFcfMargin - a.trueFcfMargin)
        .slice(0, limit)
        .map((entry) => ({ entry }));
  }
}
