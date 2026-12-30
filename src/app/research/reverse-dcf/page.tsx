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

const title = "How Reverse DCF Works (With Live Mega-Cap Examples)";
const description =
  "Learn how a Reverse DCF solves for the 10-year revenue growth rate priced into a stock, with live SEC EDGAR examples across US mega-caps.";
const canonicalUrl = `${SITE_URL}/research/reverse-dcf`;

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

export default async function ReverseDcfGuidePage() {
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });

  const megaCaps = [...entries]
    .filter(
      (e) =>
        !e.scenarioBasis.equityLensOnly &&
        e.impliedCagr !== null &&
        Number.isFinite(e.impliedCagr) &&
        e.marketCap >= 100_000
    )
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, 10);

  const lowestExpectations = [...entries]
    .filter(
      (e) =>
        !e.scenarioBasis.equityLensOnly &&
        e.impliedCagr !== null &&
        Number.isFinite(e.impliedCagr) &&
        e.impliedCagr >= -5 &&
        e.marketCap >= 20_000 &&
        e.trueFcfMargin >= 15
    )
    .sort((a, b) => (a.impliedCagr ?? 999) - (b.impliedCagr ?? 999))
    .slice(0, 8);

  const megaCapMarkdown = [
    "### Live Reverse DCF Implied 10-Year Revenue Growth (US Mega-Caps)",
    "",
    "| Company | Market Cap | True FCF Margin | Priced-In 10Y Growth | 4Y Share Change |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...megaCaps.map(
      (e) =>
        `| [${e.ticker}](${SITE_URL}/t/${e.ticker}/valuation) (${e.name}) | ${formatCurrencyCompact(e.marketCap)} | ${formatPct(e.trueFcfMargin)} | ${formatPct(e.impliedCagr ?? 0, true)}/yr | ${formatAnnualRate(e.netDilutionCagr)} |`
    ),
    "",
    `Source: [Amber Reverse DCF Guide](${canonicalUrl}) from SEC EDGAR filings`,
  ].join("\n");

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Research", path: "/research" },
        { name: "Reverse DCF Guide", path: "/research/reverse-dcf" },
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
            name: "How is a Reverse DCF different from a standard DCF?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "A standard DCF guesses future revenue growth to produce a fair value. A Reverse DCF treats the current Enterprise Value as given and solves backward for the 10-year revenue growth rate the market is already pricing in.",
            },
          },
          {
            "@type": "Question",
            name: "Why does Amber run Reverse DCF on True Free Cash Flow?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Amber deducts stock-based compensation from headline Free Cash Flow so equity dilution is treated as a real economic cost rather than free cash flow.",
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
            <p className="eyebrow text-[var(--amber)]">Valuation Guide &amp; Live SEC Data</p>
            <h1 className="mt-1 text-3xl font-semibold leading-[1.12] tracking-[-0.03em] sm:text-4xl">
              {title}
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-[var(--text-secondary)]">
              Traditional discounted cash flow models break down when small changes to growth assumptions swing fair value by 50%. A Reverse DCF flips the question: instead of predicting the future, it measures what annual revenue growth rate the current stock price already requires.
            </p>
          </header>

          <section className="mt-6 card p-5">
            <div className="text-2xs font-medium text-[var(--text-muted)]">Core Idea</div>
            <p className="font-mono-num mt-1.5 text-sm font-semibold text-[var(--text-primary)] sm:text-base">
              Enterprise Value = PV(10 Years of True FCF) + PV(Year 10 Terminal Value)
            </p>
            <p className="mt-2 max-w-3xl text-xs leading-relaxed text-[var(--text-secondary)]">
              Amber solves for the 10-year revenue compound annual growth rate (CAGR) that equates discounted True Free Cash Flow (Operating Cash Flow minus CapEx minus Stock-Based Compensation) to today&apos;s Enterprise Value at a 10% hurdle rate and a 20x terminal multiple.
            </p>
          </section>

          <section className="mt-10">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-lg font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                  What growth is priced into US mega-caps today
                </h2>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  Live SEC EDGAR snapshot of the largest non-financial companies sorted by market cap.
                </p>
              </div>
              <CopyMarkdownButton markdown={megaCapMarkdown} label="Copy Markdown table" />
            </div>

            <div className="mt-3 overflow-x-auto card">
              <table className="w-full min-w-[580px] text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-2xs font-medium text-[var(--text-muted)]">
                    <th className="px-4 py-2.5">Company</th>
                    <th className="px-3 py-2.5 text-right">Market Cap</th>
                    <th className="px-3 py-2.5 text-right">True FCF Margin</th>
                    <th className="px-3 py-2.5 text-right">Priced-In 10Y Growth</th>
                    <th className="px-4 py-2.5 text-right">Calculator</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {megaCaps.map((entry) => (
                    <tr key={entry.ticker} className="hover:bg-[var(--surface-subtle)]">
                      <td className="px-4 py-2.5">
                        <Link prefetch={false}
                          href={`/t/${entry.ticker}/valuation`}
                          className="font-mono-num font-semibold text-[var(--amber)] hover:underline"
                        >
                          {entry.ticker}
                        </Link>
                        <span className="ml-2 text-[var(--text-secondary)]">{entry.name}</span>
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                        {formatCurrencyCompact(entry.marketCap)}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                        {formatPct(entry.trueFcfMargin)}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right font-semibold text-[var(--text-primary)]">
                        {formatPct(entry.impliedCagr ?? 0, true)}/yr
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <Link prefetch={false}
                          href={`/reverse-dcf-calculator?ticker=${entry.ticker}`}
                          className="text-2xs font-medium text-[var(--amber)] hover:underline"
                        >
                          Model {entry.ticker} →
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {lowestExpectations.length > 0 && (
            <section className="mt-10">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-lg font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                  High-margin cash generators with modest priced-in growth
                </h2>
                <Link prefetch={false}
                  href="/rankings/lowest-implied-growth"
                  className="text-xs font-medium text-[var(--amber)] hover:underline"
                >
                  Full lowest implied growth ranking →
                </Link>
              </div>
              <p className="mt-1 text-xs text-[var(--text-secondary)]">
                Companies above $20B market cap with at least 15% True FCF margin sorted by lowest 10-year implied revenue growth.
              </p>

              <div className="mt-3 overflow-x-auto card">
                <table className="w-full min-w-[560px] text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-2xs font-medium text-[var(--text-muted)]">
                      <th className="px-4 py-2.5">Company</th>
                      <th className="px-3 py-2.5 text-right">Market Cap</th>
                      <th className="px-3 py-2.5 text-right">True FCF Margin</th>
                      <th className="px-4 py-2.5 text-right">Priced-In 10Y Growth</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {lowestExpectations.map((entry) => (
                      <tr key={entry.ticker} className="hover:bg-[var(--surface-subtle)]">
                        <td className="px-4 py-2.5">
                          <Link prefetch={false}
                            href={`/t/${entry.ticker}/valuation`}
                            className="font-mono-num font-semibold text-[var(--amber)] hover:underline"
                          >
                            {entry.ticker}
                          </Link>
                          <span className="ml-2 text-[var(--text-secondary)]">{entry.name}</span>
                        </td>
                        <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                          {formatCurrencyCompact(entry.marketCap)}
                        </td>
                        <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                          {formatPct(entry.trueFcfMargin)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right font-semibold text-[var(--text-primary)]">
                          {formatPct(entry.impliedCagr ?? 0, true)}/yr
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <div className="mt-10 flex flex-wrap items-center gap-4 border-t border-[var(--border)] pt-6 text-xs text-[var(--text-muted)]">
            <Link prefetch={false} href="/reverse-dcf-calculator" className="text-[var(--amber)] hover:underline">
              Interactive Reverse DCF Calculator →
            </Link>
            <Link prefetch={false} href="/research/true-free-cash-flow" className="hover:text-[var(--text-primary)]">
              What is True Free Cash Flow →
            </Link>
            <Link prefetch={false} href="/rankings/lowest-implied-growth" className="hover:text-[var(--text-primary)]">
              Lowest Implied Growth Ranking →
            </Link>
          </div>
        </article>

        <SiteFooter />
      </main>
    </div>
  );
}
