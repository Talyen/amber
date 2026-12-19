import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { getAllTickers, getCompareHistory, getComparisonEntries, getFundamentalsIndex } from "@/data/repository";
import { CompareStudio } from "@/components/CompareStudio";
import { buildSitemapCompareSlugs, canonicalComparisonSlug, resolveComparisonTickers } from "@/lib/compare";
import { SITE_URL } from "@/lib/site";

export const revalidate = 604800;
export const dynamicParams = true;

const getComparisonTickers = cache(async (slug: string) => {
  const tickers = resolveComparisonTickers(slug, new Set(await getAllTickers()));
  if (tickers.length === 0) notFound();
  return tickers;
});

export async function generateStaticParams() {
  const entries = await getFundamentalsIndex();
  return buildSitemapCompareSlugs(entries).map((slug) => ({ slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const tickers = await getComparisonTickers(slug);
  const title = `${tickers.join(" vs. ")}: True FCF, SBC & Valuation`;
  const description = `Compare ${tickers.join(" and ")} side-by-side on SBC-adjusted True Free Cash Flow, net share dilution, and Reverse DCF implied growth.`;
  const canonicalUrl = `${SITE_URL}/compare/${canonicalComparisonSlug(tickers)}`;
  return {
    title,
    description,
    alternates: { canonical: canonicalUrl },
    openGraph: { title, description, url: canonicalUrl },
  };
}

export default async function HeadToHeadComparePage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const initialTickers = await getComparisonTickers(slug);

  const [entries, initialHistory] = await Promise.all([
    getComparisonEntries(slug),
    getCompareHistory(initialTickers),
  ]);

  return (
    <CompareStudio
      entries={entries}
      partialCatalog
      initialTickers={initialTickers}
      initialHistory={initialHistory}
    />
  );
}
