import type { Metadata } from "next";
import Link from "next/link";
import { SITE_URL } from "@/lib/site";
import { getCompareHistory, getComparisonEntries } from "@/data/repository";
import { DEFAULT_COMPARE_TICKERS, POPULAR_COMPARE_SLUGS, resolveComparisonTickers } from "@/lib/compare";
import { CompareStudio } from "@/components/CompareStudio";

export const revalidate = 604800;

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
  const available = new Set(entries.map(({ ticker }) => ticker));
  const popularComparisons = POPULAR_COMPARE_SLUGS
    .filter((slug) => resolveComparisonTickers(slug, available).length > 0)
    .slice(0, 6);
  const defaultSet = new Set<string>(DEFAULT_COMPARE_TICKERS);
  const defaultEntries = entries.filter(({ ticker }) => defaultSet.has(ticker));

  return (
    <CompareStudio entries={defaultEntries} partialCatalog initialHistory={initialHistory}>
      {popularComparisons.length > 0 && (
        <section className="mt-8 border-t border-[var(--border)] pt-5">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">Popular comparisons</h2>
          <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-2 text-sm">
            {popularComparisons.map((slug) => (
              <li key={slug}>
                <Link href={`/compare/${slug}`} prefetch={false} className="text-[var(--text-secondary)] underline underline-offset-2 hover:text-[var(--amber)]">
                  {slug.replace("-vs-", " vs. ")}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </CompareStudio>
  );
}
