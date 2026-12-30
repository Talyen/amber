import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";
import { getAllTickers, getCompareHistory, getComparisonEntries, getFundamentalsIndex } from "@/data/repository";
import { CompareStudio } from "@/components/CompareStudio";
import { CopyMarkdownButton } from "@/components/CopyMarkdownButton";
import { buildSitemapCompareSlugs, canonicalComparisonSlug, resolveComparisonTickers } from "@/lib/compare";
import { formatCurrencyCompact, formatAnnualRate, formatPct } from "@/lib/finance";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;
export const dynamicParams = true;

const getComparisonTickers = cache(async (slug: string) => {
  const tickers = resolveComparisonTickers(
    slug,
    new Set(await getAllTickers({ omitGlobalCompaniesTag: true }))
  );
  if (tickers.length === 0) notFound();
  return tickers;
});

const comparisonEntries = cache((slug: string) => getComparisonEntries(slug, { omitGlobalTags: true }));

export async function generateStaticParams() {
  if (process.env.AMBER_BROWSER_FIXTURE_BUILD === "1") return [];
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
  const title = `${tickers.join(" vs. ")} Stock Comparison`;
  const entries = await comparisonEntries(slug);
  const names = new Intl.ListFormat("en").format(entries.map((entry) => entry.name));
  const subjects = names && names.length <= 75 ? names : new Intl.ListFormat("en").format(tickers);
  const description = `Compare ${subjects} side by side. Chart five years of revenue and share counts, then compare growth and valuation.`;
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

  // Decouple head-to-head comparison pages from nightly global "companies" and
  // "valuation-snapshot" purges; per-ticker filing/Form 4 updates still bust
  // the affected market groups in getCompareHistory, with a 7-day fallback TTL.
  const [entries, initialHistory] = await Promise.all([
    comparisonEntries(slug),
    getCompareHistory(initialTickers, { omitGlobalCompaniesTag: true }),
  ]);

  const byTicker = new Map(entries.map((e) => [e.ticker, e]));
  const selected = initialTickers
    .map((t) => byTicker.get(t))
    .filter((item): item is NonNullable<typeof item> => Boolean(item));
  const canonicalSlug = canonicalComparisonSlug(initialTickers);

  const fcfLeader = [...selected]
    .filter((c) => typeof c.trueFcfMargin === "number")
    .sort((a, b) => (b.trueFcfMargin ?? -Infinity) - (a.trueFcfMargin ?? -Infinity))[0];
  const lowerSbc = [...selected]
    .filter((c) => typeof c.sbcPctRevenue === "number")
    .sort((a, b) => (a.sbcPctRevenue ?? Infinity) - (b.sbcPctRevenue ?? Infinity))[0];
  const lowerImplied = [...selected]
    .filter((c) => typeof c.impliedCagr === "number")
    .sort((a, b) => (a.impliedCagr ?? Infinity) - (b.impliedCagr ?? Infinity))[0];

  const compareJsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Compare", path: "/compare" },
        { name: initialTickers.join(" vs. "), path: `/compare/${canonicalSlug}` },
      ]),
      {
        "@type": "ItemList",
        name: `${initialTickers.join(" vs. ")} Fundamental Comparison`,
        numberOfItems: selected.length,
        itemListElement: selected.map((company, idx) => ({
          "@type": "ListItem",
          position: idx + 1,
          name: `${company.ticker} (${company.name})`,
          url: `${SITE_URL}/t/${company.ticker}`,
        })),
      },
    ],
  };

  const compareMarkdown = [
    `### ${selected.map((c) => c.ticker).join(" vs. ")} SEC Fundamental Comparison`,
    "",
    "| Company | Market Cap | Revenue | True FCF Margin | SBC % Rev | 4Y Share Trend | Priced-In 10Y Growth |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...selected.map(
      (c) =>
        `| [${c.ticker}](${SITE_URL}/t/${c.ticker}) (${c.name}) | ${formatCurrencyCompact(c.marketCap)} | ${formatCurrencyCompact(c.revenue)} | ${c.trueFcfMargin !== null ? formatPct(c.trueFcfMargin) : "N/A"} | ${c.sbcPctRevenue !== null ? formatPct(c.sbcPctRevenue) : "N/A"} | ${formatAnnualRate(c.netDilutionCagr)} | ${c.impliedCagr !== null ? `${formatPct(c.impliedCagr, true)}/yr` : "N/A"} |`
    ),
    "",
    `Source: [Amber (${selected.map((c) => c.ticker).join(" vs. ")})](${SITE_URL}/compare/${canonicalSlug}) from SEC EDGAR filings`,
  ].join("\n");

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(compareJsonLd) }}
      />
      <CompareStudio
        entries={entries}
        partialCatalog
        initialTickers={initialTickers}
        initialHistory={initialHistory}
      >
        {selected.length >= 2 && (
          <section className="mt-10 border-t border-[var(--border)] pt-6 text-xs leading-relaxed text-[var(--text-secondary)]">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                {selected.map((c) => c.ticker).join(" vs. ")} SEC Fundamental Summary
              </h2>
              <CopyMarkdownButton markdown={compareMarkdown} label="Copy Markdown table" />
            </div>
            <p className="mt-2 max-w-3xl">
              {selected
                .map(
                  (c) =>
                    `${c.name} (${c.ticker}, ${formatCurrencyCompact(c.marketCap)} market cap)` +
                    (c.trueFcfMargin !== null
                      ? ` posts a ${formatPct(c.trueFcfMargin)} True Free Cash Flow margin with ${formatPct(c.sbcPctRevenue)} SBC of revenue`
                      : ` records ${formatPct(c.sbcPctRevenue)} SBC of revenue`) +
                    (c.netDilutionCagr === null ? "." : ` and ${formatAnnualRate(c.netDilutionCagr)} 4-year diluted share change.`)
                )
                .join(" ")}
            </p>
            <p className="mt-2 max-w-3xl">
              {fcfLeader && fcfLeader.trueFcfMargin !== null
                ? `${fcfLeader.ticker} leads this group on SBC-adjusted True FCF margin (${formatPct(fcfLeader.trueFcfMargin)}). `
                : ""}
              {lowerSbc && lowerSbc.sbcPctRevenue !== null
                ? `${lowerSbc.ticker} carries the lighter stock-based compensation burden (${formatPct(lowerSbc.sbcPctRevenue)} of revenue). `
                : ""}
              {lowerImplied && lowerImplied.impliedCagr !== null
                ? `On Reverse DCF expectations, ${lowerImplied.ticker} prices in the lower 10-year revenue growth bar at ${formatPct(lowerImplied.impliedCagr, true)}/yr.`
                : ""}
            </p>
            <div className="mt-3 flex flex-wrap gap-3 text-xs">
              {selected.map((c) => (
                <Link prefetch={false}
                  key={c.ticker}
                  href={`/t/${c.ticker}`}
                  className="text-[var(--amber)] hover:underline"
                >
                  {c.ticker} full analysis →
                </Link>
              ))}
            </div>
          </section>
        )}
      </CompareStudio>
    </>
  );
}
