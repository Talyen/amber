import type { Metadata } from "next";
import { SITE_URL } from "@/lib/site";
import {
  getFilingDiffsForTickers,
  getInsiderTradesForTickers,
  getPortfolioEntries,
} from "@/data/repository";
import { PortfolioAnalyzer } from "@/components/PortfolioAnalyzer";
import { STARTER_PORTFOLIO_TICKERS } from "@/lib/portfolio-link";

export const revalidate = 604800;

export const metadata: Metadata = {
  alternates: { canonical: `${SITE_URL}/portfolio` },
  title: "Portfolio Analyzer",
  description:
    "Analyze your portfolio's weighted implied growth, real cash margins, stock-comp drag, and sector concentration, or publish it to the Amber Arena.",
};

export default async function PortfolioPage() {
  const starterTickers = [...STARTER_PORTFOLIO_TICKERS];
  const [{ entries, valuationAsOf }, starterDiffs, starterInsiderBuys] = await Promise.all([
    getPortfolioEntries(),
    getFilingDiffsForTickers(starterTickers, 12),
    getInsiderTradesForTickers(starterTickers, 8, true),
  ]);
  const starterSet = new Set<string>(STARTER_PORTFOLIO_TICKERS);
  const starterEntries = entries.filter((entry) => starterSet.has(entry.ticker));
  const initialStarterSignals = {
    key: starterEntries.map((entry) => entry.ticker).sort().join(","),
    diffs: starterDiffs.map(({ id, ticker, filingType, filingDate, section, materiality, headline, summary }) =>
      ({ id, ticker, filingType, filingDate, section, materiality, headline, summary })),
    insiderBuys: starterInsiderBuys.map(({ id, ticker, filingDate, insiderName, insiderTitle, totalValue }) =>
      ({ id, ticker, filingDate, insiderName, insiderTitle, totalValue })),
  };
  return (
    <PortfolioAnalyzer
      entries={starterEntries}
      valuationAsOf={valuationAsOf}
      partialCatalog
      initialStarterSignals={initialStarterSignals}
    />
  );
}
