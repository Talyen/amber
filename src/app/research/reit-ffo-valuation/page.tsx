import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { getFundamentalsIndex } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { CopyMarkdownButton } from "@/components/CopyMarkdownButton";
import { formatCurrencyCompact, formatAnnualRate, formatPct } from "@/lib/finance";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;

const title = "FFO vs. Free Cash Flow for REITs (With Live SEC Data)";
const description =
  "Why real estate depreciation distorts GAAP earnings and standard FCF for REITs, and how Amber values REITs with Price to Funds From Operations (P/FFO).";
const canonicalUrl = `${SITE_URL}/research/reit-ffo-valuation`;

export const metadata: Metadata = {
  title: { absolute: `${title} | Amber` },
  description,
  alternates: { canonical: canonicalUrl },
  openGraph: {
    type: "article",
    title,
    description,
    url: canonicalUrl,
  },
};

export default async function ReitFfoValuationGuidePage() {
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });

  const reits = [...entries]
    .filter(
      (e) =>
        typeof e.priceToFfo === "number" &&
        Number.isFinite(e.priceToFfo) &&
        e.priceToFfo > 0 &&
        e.priceToFfo < 60
    )
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, 12);

  const reitsMarkdown = [
    "### Major US REITs: Price to FFO and Dividend Yield (SEC EDGAR)",
    "",
    "| REIT | Market Cap | P/FFO | Dividend Yield | 4Y Share Trend |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...reits.map(
      (e) =>
        `| [${e.ticker}](${SITE_URL}/t/${e.ticker}) (${e.name}) | ${formatCurrencyCompact(e.marketCap)} | ${(e.priceToFfo ?? 0).toFixed(1)}x | ${typeof e.dividendYieldPct === "number" ? formatPct(e.dividendYieldPct) : "N/A"} | ${formatAnnualRate(e.netDilutionCagr)} |`
    ),
    "",
    `Source: [Amber REIT Valuation Guide](${canonicalUrl}) from SEC EDGAR filings`,
  ].join("\n");

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Research", path: "/research" },
        { name: "REIT Valuation (P/FFO)", path: "/research/reit-ffo-valuation" },
      ]),
      {
        "@type": "Article",
        headline: title,
        description,
        mainEntityOfPage: canonicalUrl,
        author: { "@type": "Organization", name: "Amber", url: SITE_URL },
        publisher: { "@type": "Organization", name: "Amber", url: SITE_URL },
      },
      {
        "@type": "FAQPage",
        mainEntity: [
          {
            "@type": "Question",
            name: "Why use P/FFO instead of P/E or Free Cash Flow for REITs?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "GAAP requires REITs to depreciate buildings over decades even when well-maintained real estate appreciates or holds value. Adding back real estate depreciation produces Funds From Operations (FFO), a cleaner measure of recurring cash generation.",
            },
          },
          {
            "@type": "Question",
            name: "Why does share dilution still matter for REITs?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Because REITs distribute most taxable income as dividends, they routinely issue new equity to fund acquisitions. Checking the 4-year diluted share count trend alongside P/FFO shows whether equity issuance is accretive per share.",
            },
          },
        ],
      },
    ],
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <TopNav activeRoute="index" />

      <main className="mx-auto max-w-5xl px-4 pb-16 pt-8 sm:px-6">
        <Link prefetch={false}
          href="/research"
          className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--amber)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Research
        </Link>

        <article className="mt-4">
          <header className="max-w-3xl">
            <p className="eyebrow text-[var(--amber)]">Sector Methodology &amp; Live SEC Data</p>
            <h1 className="mt-1 text-3xl font-semibold leading-[1.12] tracking-[-0.03em] sm:text-4xl">
              {title}
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-[var(--text-secondary)]">
              Real Estate Investment Trusts look artificially expensive on GAAP P/E ratios because non-cash real estate depreciation depresses reported net income. Amber switches covered REITs to Funds From Operations (P/FFO) while keeping dividend yield and diluted share issuance visible.
            </p>
          </header>

          <section className="mt-6 card p-5">
            <div className="text-2xs font-medium text-[var(--text-muted)]">Formula</div>
            <p className="font-mono-num mt-1.5 text-sm font-semibold text-[var(--text-primary)] sm:text-base">
              FFO = GAAP Net Income + Real Estate Depreciation &amp; Amortization - Gains on Property Sales
            </p>
            <p className="mt-2 max-w-3xl text-xs leading-relaxed text-[var(--text-secondary)]">
              Price to FFO (P/FFO) lets you compare REITs across industrial, retail, healthcare, and data center property types on a consistent cash-earning multiple.
            </p>
          </section>

          {reits.length > 0 && (
            <section className="mt-10">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-lg font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                    Live P/FFO across major US REITs
                  </h2>
                  <p className="mt-1 text-xs text-[var(--text-secondary)]">
                    Largest covered REITs with SEC EDGAR Funds From Operations data.
                  </p>
                </div>
                <CopyMarkdownButton markdown={reitsMarkdown} label="Copy Markdown table" />
              </div>

              <div className="mt-3 overflow-x-auto card">
                <table className="w-full min-w-[560px] text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-2xs font-medium text-[var(--text-muted)]">
                      <th className="px-4 py-2.5">REIT</th>
                      <th className="px-3 py-2.5 text-right">Market Cap</th>
                      <th className="px-3 py-2.5 text-right">P/FFO</th>
                      <th className="px-3 py-2.5 text-right">Dividend Yield</th>
                      <th className="px-4 py-2.5 text-right">4Y Share Trend</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {reits.map((entry) => (
                      <tr key={entry.ticker} className="hover:bg-[var(--surface-subtle)]">
                        <td className="px-4 py-2.5">
                          <Link prefetch={false}
                            href={`/t/${entry.ticker}`}
                            className="font-mono-num font-semibold text-[var(--amber)] hover:underline"
                          >
                            {entry.ticker}
                          </Link>
                          <span className="ml-2 text-[var(--text-secondary)]">{entry.name}</span>
                        </td>
                        <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                          {formatCurrencyCompact(entry.marketCap)}
                        </td>
                        <td className="font-mono-num px-3 py-2.5 text-right font-semibold text-[var(--text-primary)]">
                          {(entry.priceToFfo ?? 0).toFixed(1)}x
                        </td>
                        <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                          {typeof entry.dividendYieldPct === "number" ? formatPct(entry.dividendYieldPct) : "N/A"}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-secondary)]">
                          {formatAnnualRate(entry.netDilutionCagr)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <div className="mt-10 flex flex-wrap items-center gap-4 border-t border-[var(--border)] pt-6 text-xs text-[var(--text-muted)]">
            <Link prefetch={false} href="/rankings/cheapest-reits-by-pffo" className="text-[var(--amber)] hover:underline">
              Cheapest REITs by P/FFO Ranking →
            </Link>
            <Link prefetch={false} href="/research/bank-valuation-rotce" className="hover:text-[var(--text-primary)]">
              Bank Valuation (P/TBV &amp; ROTCE) →
            </Link>
            <Link prefetch={false} href="/sectors" className="hover:text-[var(--text-primary)]">
              All Sector Benchmarks →
            </Link>
          </div>
        </article>

        <SiteFooter />
      </main>
    </div>
  );
}
