import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { getFundamentalsIndex, getInsiderBuySummaries } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { buildRankingRows, RANKING_DEFINITIONS, type RankedCompanyRow, type RankingSlug } from "@/lib/rankings";
import { formatCurrencyCompact, formatAnnualRate, formatPct } from "@/lib/finance";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;

export const metadata: Metadata = {
  title: "Live SEC Fundamental Rankings",
  description:
    "Nightly-updated rankings of US public companies by stock-based compensation, share buybacks, Reverse DCF implied growth, and Form 4 insider buys.",
  alternates: { canonical: `${SITE_URL}/rankings` },
};

function rankingValue(slug: RankingSlug, { entry, insiderBuy }: RankedCompanyRow): string {
  switch (slug) {
    case "highest-stock-based-compensation": return formatPct(entry.sbcPctRevenue);
    case "biggest-share-buybacks": return formatAnnualRate(entry.netDilutionCagr);
    case "lowest-implied-growth": return entry.impliedCagr !== null ? formatPct(entry.impliedCagr, true) : "N/A";
    case "largest-insider-buys": return insiderBuy ? formatCurrencyCompact(insiderBuy.totalBuyValue) : "N/A";
    case "highest-true-fcf-margin": return formatPct(entry.trueFcfMargin);
    case "highest-rule-of-40": return typeof entry.revenueCagr === "number" ? formatPct(entry.revenueCagr + entry.trueFcfMargin) : "N/A";
    case "highest-true-fcf-yield": return entry.marketCap > 0 ? formatPct((entry.trueFcf / entry.marketCap) * 100) : "N/A";
    case "cheapest-banks-by-ptbv": return typeof entry.priceToTbv === "number" ? `${entry.priceToTbv.toFixed(2)}x` : "N/A";
    case "cheapest-reits-by-pffo": return typeof entry.priceToFfo === "number" ? `${entry.priceToFfo.toFixed(1)}x` : "N/A";
    case "most-diluted-tech-stocks": return formatAnnualRate(entry.netDilutionCagr);
  }
}

export default async function RankingsHubPage() {
  const [entries, insiderBuySummaries] = await Promise.all([
    getFundamentalsIndex(),
    getInsiderBuySummaries(),
  ]);

  const breadcrumbJsonLd = {
    "@context": "https://schema.org",
    ...buildBreadcrumbJsonLd([
      { name: "Amber", path: "/" },
      { name: "Rankings", path: "/rankings" },
    ]),
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbJsonLd) }}
      />
      <TopNav activeRoute="index" />
      <main className="mx-auto max-w-5xl px-4 pb-16 pt-8 sm:px-6">
        <h1 className="text-3xl font-semibold tracking-[-0.03em] sm:text-4xl" title="Updated nightly from SEC XBRL filings and Form 4 disclosures">
          Rankings
        </h1>

        <div className="mt-8 grid gap-4 sm:grid-cols-2">
          {RANKING_DEFINITIONS.map((ranking) => {
            const top = buildRankingRows(ranking.slug, entries, insiderBuySummaries, 3);
            return (
              <Link
                prefetch={false}
                key={ranking.slug}
                href={`/rankings/${ranking.slug}`}
                className="card group flex flex-col justify-between p-5 transition-colors hover:border-[var(--amber-border)]"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-base font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                      {ranking.title}
                    </h2>
                    <ArrowRight className="h-4 w-4 shrink-0 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--amber)]" />
                  </div>
                </div>

                {top.length > 0 && (
                  <ol className="mt-4 space-y-1.5" title={ranking.subtitle}>
                    {top.map((row, i) => (
                      <li key={row.entry.ticker} className="flex items-baseline gap-3 text-sm">
                        <span className="font-mono-num w-3 text-xs text-[var(--text-muted)]">{i + 1}</span>
                        <span className="font-ticker w-14 font-semibold text-[var(--text-primary)]">{row.entry.ticker}</span>
                        <span className="min-w-0 flex-1 truncate text-xs text-[var(--text-secondary)]">{row.entry.name}</span>
                        <span className="font-mono-num text-[var(--text-primary)]">{rankingValue(ranking.slug, row)}</span>
                      </li>
                    ))}
                  </ol>
                )}
              </Link>
            );
          })}
        </div>

        <div className="mt-8 flex flex-wrap items-center gap-4 text-xs text-[var(--text-muted)]">
          <Link prefetch={false} href="/reverse-dcf-calculator" className="text-[var(--amber)] hover:underline">
            Reverse DCF Calculator →
          </Link>
          <Link prefetch={false} href="/compare" className="hover:text-[var(--text-primary)]">
            Compare companies
          </Link>
          <Link prefetch={false} href="/" className="hover:text-[var(--text-primary)]">
            Full stock screener
          </Link>
        </div>

        <SiteFooter />
      </main>
    </div>
  );
}
