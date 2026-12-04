import type { Metadata } from "next";
import { SITE_URL } from "@/lib/site";
import { getCompareHistory, getComparisonEntries } from "@/data/repository";
import { DEFAULT_COMPARE_TICKERS } from "@/lib/compare";
import { CompareStudio } from "@/components/CompareStudio";

export const revalidate = 86400;

export const metadata: Metadata = {
  alternates: { canonical: `${SITE_URL}/compare` },
  title: "Compare Companies",
  description:
    "Compare True Free Cash Flow, Stock-Based Compensation burden, net dilution, and Reverse DCF implied growth side-by-side.",
};

export default async function ComparePage() {
  const [entries, initialHistory] = await Promise.all([
    getComparisonEntries(),
    getCompareHistory(DEFAULT_COMPARE_TICKERS),
  ]);
  return <CompareStudio entries={entries} initialHistory={initialHistory} />;
}
