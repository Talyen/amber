import type { InsiderBuySummary } from "@/data/filing-summaries";
import type { SearchIndexEntry } from "@/data/search-index";

export type RankingSlug =
  | "highest-stock-based-compensation"
  | "biggest-share-buybacks"
  | "lowest-implied-growth"
  | "largest-insider-buys"
  | "highest-true-fcf-margin"
  | "highest-rule-of-40"
  | "highest-true-fcf-yield"
  | "cheapest-banks-by-ptbv"
  | "cheapest-reits-by-pffo"
  | "most-diluted-tech-stocks";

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
  {
    slug: "highest-rule-of-40",
    title: "Highest Rule of 40 Stocks (True FCF)",
    shortTitle: "Rule of 40",
    seoTitle: "Highest Rule of 40 Stocks Using True Free Cash Flow (Live SEC Data)",
    description:
      "Live ranking of US public companies by Rule of 40 score (3-year revenue CAGR plus SBC-adjusted True Free Cash Flow margin), updated nightly from SEC EDGAR filings.",
    subtitle: "Non-financial US companies ($500M+ revenue) ranked by revenue CAGR plus True FCF margin.",
    tickerSubroute: "sbc",
    metricLabel: "Rule of 40",
  },
  {
    slug: "highest-true-fcf-yield",
    title: "Highest True Free Cash Flow Yield",
    shortTitle: "True FCF Yield",
    seoTitle: "Highest Free Cash Flow Yield Stocks After Stock Comp (SEC Data)",
    description:
      "Live ranking of US public companies trading at the highest True Free Cash Flow yield (True FCF divided by market cap) after deducting stock-based compensation.",
    subtitle: "Non-financial US companies ($500M+ revenue) ranked by SBC-adjusted True Free Cash Flow yield.",
    tickerSubroute: "valuation",
    metricLabel: "True FCF Yield",
  },
  {
    slug: "cheapest-banks-by-ptbv",
    title: "Lowest Price to Tangible Book Value Banks",
    shortTitle: "Bank P/TBV",
    seoTitle: "Cheapest Bank Stocks by Price to Tangible Book Value (P/TBV & ROTCE)",
    description:
      "Live ranking of US banks and insurers sorted by lowest Price to Tangible Book Value (P/TBV) alongside Return on Tangible Common Equity (ROTCE) from SEC filings.",
    subtitle: "US banks and insurers with positive tangible equity ranked by lowest Price to Tangible Book Value.",
    tickerSubroute: "valuation",
    metricLabel: "P/TBV",
  },
  {
    slug: "cheapest-reits-by-pffo",
    title: "Lowest Price to FFO REITs",
    shortTitle: "REIT P/FFO",
    seoTitle: "Cheapest REIT Stocks by Price to FFO (Live SEC EDGAR Data)",
    description:
      "Live ranking of US Real Estate Investment Trusts (REITs) sorted by lowest Price to Funds From Operations (P/FFO) verified from SEC EDGAR filings.",
    subtitle: "US REITs with positive Funds From Operations ranked by lowest Price to FFO multiple.",
    tickerSubroute: "valuation",
    metricLabel: "Price/FFO",
  },
  {
    slug: "most-diluted-tech-stocks",
    title: "Most Diluted Tech Stocks (4-Year Share Growth)",
    shortTitle: "Most Diluted Tech",
    seoTitle: "Most Diluted Tech Stocks: Fastest Diluted Share Count Expansion",
    description:
      "Live ranking of US technology, software, and semiconductor companies expanding diluted share count fastest over the past four years from stock-based compensation and issuances.",
    subtitle: "US technology and software companies ($500M+ revenue) ranked by highest 4-year net diluted share growth.",
    tickerSubroute: "sbc",
    metricLabel: "4Y Share Chg",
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

    case "highest-rule-of-40":
      return entries
        .filter(
          (e) =>
            !e.scenarioBasis.equityLensOnly &&
            e.revenue >= 500 &&
            typeof e.revenueCagr === "number" &&
            Number.isFinite(e.revenueCagr) &&
            Number.isFinite(e.trueFcfMargin) &&
            e.revenueCagr + e.trueFcfMargin >= 20
        )
        .sort((a, b) => (b.revenueCagr! + b.trueFcfMargin) - (a.revenueCagr! + a.trueFcfMargin))
        .slice(0, limit)
        .map((entry) => ({ entry }));

    case "highest-true-fcf-yield":
      return entries
        .filter(
          (e) =>
            !e.scenarioBasis.equityLensOnly &&
            e.revenue >= 500 &&
            e.marketCap > 0 &&
            e.trueFcf > 0 &&
            Number.isFinite(e.trueFcf / e.marketCap) &&
            (e.trueFcf / e.marketCap) * 100 <= 35
        )
        .sort((a, b) => b.trueFcf / b.marketCap - a.trueFcf / a.marketCap)
        .slice(0, limit)
        .map((entry) => ({ entry }));

    case "cheapest-banks-by-ptbv":
      return entries
        .filter(
          (e) =>
            typeof e.priceToTbv === "number" &&
            Number.isFinite(e.priceToTbv) &&
            e.priceToTbv > 0.2 &&
            e.priceToTbv < 15
        )
        .sort((a, b) => (a.priceToTbv ?? Infinity) - (b.priceToTbv ?? Infinity))
        .slice(0, limit)
        .map((entry) => ({ entry }));

    case "cheapest-reits-by-pffo":
      return entries
        .filter(
          (e) =>
            typeof e.priceToFfo === "number" &&
            Number.isFinite(e.priceToFfo) &&
            e.priceToFfo > 1 &&
            e.priceToFfo < 60
        )
        .sort((a, b) => (a.priceToFfo ?? Infinity) - (b.priceToFfo ?? Infinity))
        .slice(0, limit)
        .map((entry) => ({ entry }));

    case "most-diluted-tech-stocks":
      return entries
        .filter(
          (e) =>
            !e.scenarioBasis.equityLensOnly &&
            e.revenue >= 500 &&
            /tech|software|semiconductor|cloud|internet/i.test(e.sector) &&
            Number.isFinite(e.netDilutionCagr) &&
            e.netDilutionCagr > 0.5
        )
        .sort((a, b) => b.netDilutionCagr - a.netDilutionCagr)
        .slice(0, limit)
        .map((entry) => ({ entry }));
  }
}
