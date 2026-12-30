import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { getFundamentalsIndex } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { formatCurrencyCompact, formatAnnualRate, formatPct } from "@/lib/finance";
import { SITE_URL } from "@/lib/site";

export const revalidate = 604800;

const title = "What is True Free Cash Flow (FCF minus Stock-Based Compensation)?";
const description =
  "Formula, rationale, and live SEC EDGAR examples showing how deducting stock-based compensation changes headline Free Cash Flow at US public companies.";
const canonicalUrl = `${SITE_URL}/research/true-free-cash-flow`;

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

export default async function TrueFreeCashFlowExplainerPage() {
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });

  const industrial = entries.filter(
    (e) => !e.scenarioBasis.equityLensOnly && e.revenue >= 1000 && e.reportedFcf > 0
  );

  // Live examples where SBC absorbs the largest share of positive reported FCF
  const largestGaps = [...industrial]
    .filter((e) => e.sbc > 0 && e.sbcPctReportedFcf !== null && Number.isFinite(e.sbcPctReportedFcf))
    .sort((a, b) => (b.sbcPctReportedFcf ?? 0) - (a.sbcPctReportedFcf ?? 0))
    .slice(0, 8);

  // Live examples of clean cash generators with high True FCF margin and low SBC
  const cleanCashMachines = [...industrial]
    .filter((e) => e.trueFcfMargin >= 22 && e.trueFcfMargin <= 75 && e.sbcPctRevenue <= 5)
    .sort((a, b) => b.trueFcfMargin - a.trueFcfMargin)
    .slice(0, 8);

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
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
            name: "How do you calculate True Free Cash Flow?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "True Free Cash Flow equals Operating Cash Flow minus Capital Expenditures minus Stock-Based Compensation (SBC). Equivalently, it is Reported Free Cash Flow minus Stock-Based Compensation.",
            },
          },
          {
            "@type": "Question",
            name: "Why should stock-based compensation be subtracted from Free Cash Flow?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Under GAAP, stock-based compensation is added back to Operating Cash Flow because no cash leaves the bank account when shares are issued. Economically, however, equity grants either dilute existing shareholders or require real cash buybacks to offset, so subtracting SBC measures cash flow available to owners.",
            },
          },
          {
            "@type": "Question",
            name: "When does True Free Cash Flow not apply?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Banks, insurers, and REITs have different balance-sheet and cash-flow accounting. Amber evaluates banks and insurers on Tangible Book Value (P/TBV) and ROTCE, and REITs on Funds From Operations (P/FFO).",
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
            <p className="eyebrow text-[var(--amber)]">Methodology &amp; Live SEC Data</p>
            <h1 className="mt-1 text-3xl font-semibold leading-[1.12] tracking-[-0.03em] sm:text-4xl">
              {title}
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-[var(--text-secondary)]">
              Standard Free Cash Flow treats stock-based compensation (SBC) as a non-cash add-back. True Free Cash Flow deducts SBC so companies that pay employees in equity are measured on the same basis as companies that pay in cash.
            </p>
          </header>

          <section className="mt-6 card p-5">
            <div className="text-2xs font-medium text-[var(--text-muted)]">Formula</div>
            <p className="font-mono-num mt-1.5 text-sm font-semibold text-[var(--text-primary)] sm:text-base">
              True Free Cash Flow = Operating Cash Flow - Capital Expenditures - Stock-Based Compensation
            </p>
            <p className="mt-2 max-w-3xl text-xs leading-relaxed text-[var(--text-secondary)]">
              Every figure comes directly from SEC EDGAR cash flow statements. If a company reports $2.0B in headline Free Cash Flow and grants $1.2B in stock compensation, its True Free Cash Flow is $0.8B.
            </p>
          </section>

          <section className="mt-10">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-lg font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                Where stock comp eats the largest share of reported FCF
              </h2>
              <Link prefetch={false}
                href="/rankings/highest-stock-based-compensation"
                className="text-xs font-medium text-[var(--amber)] hover:underline"
              >
                Full SBC ranking →
              </Link>
            </div>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              Live SEC EDGAR snapshot of US companies ($1B+ revenue, positive reported FCF) ranked by SBC as a percentage of reported Free Cash Flow.
            </p>

            <div className="mt-3 overflow-x-auto card">
              <table className="w-full min-w-[580px] text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-2xs font-medium text-[var(--text-muted)]">
                    <th className="px-4 py-2.5">Company</th>
                    <th className="px-3 py-2.5 text-right">Reported FCF</th>
                    <th className="px-3 py-2.5 text-right">Stock Comp</th>
                    <th className="px-3 py-2.5 text-right">True FCF</th>
                    <th className="px-3 py-2.5 text-right">SBC / FCF</th>
                    <th className="px-4 py-2.5 text-right">4Y Share Chg</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {largestGaps.map((c) => (
                    <tr key={c.ticker} className="transition-colors hover:bg-[var(--surface-subtle)]">
                      <td className="px-4 py-2.5">
                        <Link prefetch={false} href={`/t/${c.ticker}/sbc`} className="group inline-flex items-baseline gap-2">
                          <span className="font-ticker font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                            {c.ticker}
                          </span>
                          <span className="max-w-[13rem] truncate text-[var(--text-secondary)]">{c.name}</span>
                        </Link>
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                        {formatCurrencyCompact(c.reportedFcf)}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right text-[var(--sbc)]">
                        {formatCurrencyCompact(c.sbc)}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right font-semibold text-[var(--text-primary)]">
                        {formatCurrencyCompact(c.trueFcf)}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right text-[var(--sbc)]">
                        {formatPct(c.sbcPctReportedFcf)}
                      </td>
                      <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-secondary)]">
                        {formatAnnualRate(c.netDilutionCagr)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="mt-10">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-lg font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                High True FCF margins with low stock comp
              </h2>
              <Link prefetch={false}
                href="/rankings/highest-true-fcf-margin"
                className="text-xs font-medium text-[var(--amber)] hover:underline"
              >
                Full True FCF Margin ranking →
              </Link>
            </div>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              Live SEC EDGAR snapshot of US companies ($1B+ revenue, SBC at or below 5% of revenue) converting revenue into real owner cash flow.
            </p>

            <div className="mt-3 overflow-x-auto card">
              <table className="w-full min-w-[580px] text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-2xs font-medium text-[var(--text-muted)]">
                    <th className="px-4 py-2.5">Company</th>
                    <th className="px-3 py-2.5 text-right">True FCF</th>
                    <th className="px-3 py-2.5 text-right">True FCF %</th>
                    <th className="px-3 py-2.5 text-right">SBC % Rev</th>
                    <th className="px-4 py-2.5 text-right">4Y Share Chg</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {cleanCashMachines.map((c) => (
                    <tr key={c.ticker} className="transition-colors hover:bg-[var(--surface-subtle)]">
                      <td className="px-4 py-2.5">
                        <Link prefetch={false} href={`/t/${c.ticker}/sbc`} className="group inline-flex items-baseline gap-2">
                          <span className="font-ticker font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                            {c.ticker}
                          </span>
                          <span className="max-w-[13rem] truncate text-[var(--text-secondary)]">{c.name}</span>
                        </Link>
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right font-semibold text-[var(--text-primary)]">
                        {formatCurrencyCompact(c.trueFcf)}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right text-[var(--amber)]">
                        {formatPct(c.trueFcfMargin)}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                        {formatPct(c.sbcPctRevenue)}
                      </td>
                      <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-secondary)]">
                        {formatAnnualRate(c.netDilutionCagr)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="mt-10 grid gap-6 border-t border-[var(--border)] pt-8 text-sm sm:grid-cols-2">
            <div>
              <h2 className="font-semibold text-[var(--text-primary)]">
                Why buybacks do not make SBC free
              </h2>
              <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                Companies often argue that share repurchases offset equity dilution. Buying back shares to neutralize stock grants consumes real cash that could otherwise reduce debt, fund growth, or shrink the share count. Checking True FCF alongside 4-year net diluted share change separates true share cannibals from companies merely treading water.
              </p>
            </div>
            <div>
              <h2 className="font-semibold text-[var(--text-primary)]">
                When to use sector-native metrics instead
              </h2>
              <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                Industrial cash flow formulas break down for financials and real estate. On Amber, banks and insurers automatically switch to Price to Tangible Book Value (P/TBV) and ROTCE, while REITs switch to Price to Funds From Operations (P/FFO).
              </p>
            </div>
          </section>

          <div className="mt-8 flex flex-wrap items-center gap-4 text-xs text-[var(--text-muted)]">
            <Link prefetch={false} href="/reverse-dcf-calculator" className="text-[var(--amber)] hover:underline">
              Reverse DCF Calculator →
            </Link>
            <Link prefetch={false} href="/rankings/highest-true-fcf-margin" className="hover:text-[var(--text-primary)]">
              Highest True FCF Margin ranking
            </Link>
            <Link prefetch={false} href="/filings/upcoming" className="hover:text-[var(--text-primary)]">
              Upcoming SEC Filings Calendar
            </Link>
            <Link prefetch={false} href="/" className="hover:text-[var(--text-primary)]">
              Full stock screener
            </Link>
          </div>
        </article>

        <SiteFooter />
      </main>
    </div>
  );
}
