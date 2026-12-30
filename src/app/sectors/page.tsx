import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { getFundamentalsIndex } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { sectorSlug, summarizeSector } from "@/lib/sector-benchmarks";
import { formatAnnualRate, formatPct } from "@/lib/finance";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd, buildDatasetJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;

export const metadata: Metadata = {
  title: "Sector Benchmarks: True FCF, SBC & Implied Growth",
  description:
    "Compare US stock sectors on median True Free Cash Flow margin, stock-based compensation burden, 4-year share dilution, and Reverse DCF implied 10-year revenue growth from SEC EDGAR filings.",
  alternates: { canonical: `${SITE_URL}/sectors` },
  openGraph: {
    title: "Sector Benchmarks: True FCF, SBC & Implied Growth",
    description:
      "Compare US stock sectors on SEC-verified True Free Cash Flow margin, stock-based compensation, share dilution, and Reverse DCF implied growth.",
    url: `${SITE_URL}/sectors`,
  },
};

export default async function SectorsIndexPage() {
  const entries = await getFundamentalsIndex();
  const sectorNames = Array.from(new Set(entries.map((e) => e.sector)));

  const summaries = sectorNames
    .map((sector) => {
      const summary = summarizeSector(sector, entries);
      const topTickers = entries
        .filter((e) => e.sector === sector)
        .sort((a, b) => b.marketCap - a.marketCap)
        .slice(0, 4)
        .map((e) => e.ticker);
      return {
        sector,
        slug: sectorSlug(sector),
        count: summary.count,
        medians: summary.medians,
        topTickers,
      };
    })
    .sort((a, b) => b.count - a.count || a.sector.localeCompare(b.sector));

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Sectors", path: "/sectors" },
      ]),
      buildDatasetJsonLd({
        name: "US Stock Sector Fundamental Benchmarks (SEC EDGAR)",
        description:
          "Nightly median True Free Cash Flow margins, stock-based compensation ratios, 4-year share dilution, and Reverse DCF implied growth across US equity sectors.",
        url: "/sectors",
        keywords: [
          "sector benchmarks",
          "True Free Cash Flow margin",
          "stock-based compensation by sector",
          "Reverse DCF implied growth",
          "SEC EDGAR fundamentals",
        ],
        distributions: [
          { encodingFormat: "application/json", contentUrl: "/api/public/sectors" },
          { encodingFormat: "text/markdown", contentUrl: "/api/public/sectors?format=markdown" },
        ],
      }),
    ],
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <TopNav activeRoute="index" />

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-8 sm:px-6">
        <header className="max-w-3xl">
          <h1 className="text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
            Sector Benchmarks
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
            Live medians across {entries.length} US-listed companies grouped by sector, updated nightly from SEC EDGAR filings. Open any sector for its 2x2 valuation map and sortable peer table.
          </p>
        </header>

        <section className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {summaries.map((item) => (
            <Link
              prefetch={false}
              key={item.slug}
              href={`/sectors/${item.slug}`}
              className="card group flex flex-col justify-between p-5 transition-colors hover:border-[var(--amber-border)]"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="text-base font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                      {item.sector}
                    </h2>
                    <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                      {item.count} {item.count === 1 ? "company" : "companies"}
                    </p>
                  </div>
                  <ArrowRight className="h-4 w-4 shrink-0 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--amber)]" />
                </div>

                <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs">
                  <div>
                    <dt className="text-2xs text-[var(--text-muted)]">Median True FCF</dt>
                    <dd className="font-mono-num mt-0.5 font-medium text-[var(--text-primary)]">
                      {formatPct(item.medians.trueFcfMargin)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-2xs text-[var(--text-muted)]">Median SBC % Rev</dt>
                    <dd className="font-mono-num mt-0.5 font-medium text-[var(--sbc)]">
                      {formatPct(item.medians.sbcPctRevenue)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-2xs text-[var(--text-muted)]">4Y Share Chg</dt>
                    <dd className="font-mono-num mt-0.5 font-medium text-[var(--text-secondary)]">
                      {item.medians.netDilutionCagr !== null
                        ? formatAnnualRate(item.medians.netDilutionCagr)
                        : "N/A"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-2xs text-[var(--text-muted)]">Implied 10Y Growth</dt>
                    <dd className="font-mono-num mt-0.5 font-medium text-[var(--text-secondary)]">
                      {item.medians.impliedCagr !== null
                        ? `${formatPct(item.medians.impliedCagr, true)}/yr`
                        : "N/A"}
                    </dd>
                  </div>
                </dl>
              </div>

              {item.topTickers.length > 0 && (
                <div className="mt-4 flex flex-wrap gap-1.5 border-t border-[var(--border)] pt-3">
                  {item.topTickers.map((ticker) => (
                    <span
                      key={ticker}
                      className="font-ticker rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-2xs font-medium text-[var(--text-secondary)]"
                    >
                      {ticker}
                    </span>
                  ))}
                </div>
              )}
            </Link>
          ))}
        </section>

        <div className="mt-8 flex flex-wrap items-center gap-4 text-xs text-[var(--text-muted)]">
          <Link prefetch={false} href="/rankings" className="text-[var(--amber)] hover:underline">
            Live Fundamental Rankings →
          </Link>
          <Link prefetch={false} href="/compare" className="hover:text-[var(--text-primary)]">
            Compare companies
          </Link>
          <Link prefetch={false} href="/reverse-dcf-calculator" className="hover:text-[var(--text-primary)]">
            Reverse DCF Calculator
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
