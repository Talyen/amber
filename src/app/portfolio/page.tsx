import type { Metadata } from "next";
import { SITE_URL } from "@/lib/site";
import { getPortfolioEntries } from "@/data/repository";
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
  const { entries, valuationAsOf } = await getPortfolioEntries();
  const starterSet = new Set<string>(STARTER_PORTFOLIO_TICKERS);
  const starterEntries = entries.filter((entry) => starterSet.has(entry.ticker));
  return <PortfolioAnalyzer entries={starterEntries} valuationAsOf={valuationAsOf} partialCatalog />;
}
