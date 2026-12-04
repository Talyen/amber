import type { Metadata } from "next";
import { SITE_URL } from "@/lib/site";
import { connection } from "next/server";
import { getPortfolioEntries } from "@/data/repository";
import { PortfolioAnalyzer } from "@/components/PortfolioAnalyzer";

export const metadata: Metadata = {
  alternates: { canonical: `${SITE_URL}/portfolio` },
  title: "Portfolio Analyzer",
  description:
    "Analyze your portfolio's weighted implied growth, real cash margins, stock-comp drag, and sector concentration, or publish it to the Amber Arena.",
};

export default async function PortfolioPage() {
  await connection();
  const { entries, valuationAsOf } = await getPortfolioEntries();
  return <PortfolioAnalyzer entries={entries} valuationAsOf={valuationAsOf} />;
}
