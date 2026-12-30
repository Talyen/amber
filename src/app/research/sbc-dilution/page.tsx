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

const title = "Stock-Based Compensation Dilution Explained (With Live SEC Data)";
const description =
  "How to measure net share dilution vs. buyback yield from SEC EDGAR filings, with live examples of the fastest diluters and share-count shrinkers.";
const canonicalUrl = `${SITE_URL}/research/sbc-dilution`;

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

export default async function SbcDilutionGuidePage() {
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });

  const fastestDiluters = [...entries]
    .filter((e) => e.revenue >= 500 && e.sbcPctRevenue >= 8 && (e.netDilutionCagr ?? 0) > 0)
    .sort((a, b) => (b.netDilutionCagr ?? 0) - (a.netDilutionCagr ?? 0))
    .slice(0, 8);

  const strongestShrinkers = [...entries]
    .filter((e) => !e.scenarioBasis.equityLensOnly && e.marketCap >= 10_000 && (e.netDilutionCagr ?? 0) < -1)
    .sort((a, b) => (a.netDilutionCagr ?? 0) - (b.netDilutionCagr ?? 0))
    .slice(0, 8);

  const dilutersMarkdown = [
    "### Fastest Net Share Dilution Among US Public Companies (SEC EDGAR)",
    "",
    "| Company | SBC | SBC % Rev | 4Y Diluted Share Trend | True FCF Margin |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...fastestDiluters.map(
      (e) =>
        `| [${e.ticker}](${SITE_URL}/t/${e.ticker}/sbc) (${e.name}) | ${formatCurrencyCompact(e.sbc)} | ${formatPct(e.sbcPctRevenue)} | ${formatAnnualRate(e.netDilutionCagr)} | ${formatPct(e.trueFcfMargin)} |`
    ),
    "",
    `Source: [Amber SBC Dilution Guide](${canonicalUrl}) from SEC EDGAR filings`,
  ].join("\n");

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Research", path: "/research" },
        { name: "SBC Dilution Guide", path: "/research/sbc-dilution" },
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
            name: "How do you measure real stock-based compensation dilution?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Track both the cash-flow cost (SBC as a percentage of revenue and reported Free Cash Flow) and the 4-year compound annual change in diluted shares outstanding. Buybacks that merely keep the share count flat are paying for employee compensation rather than returning capital to owners.",
            },
          },
          {
            "@type": "Question",
            name: "What is a healthy 4-year diluted share count trend?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "A negative 4-year share count CAGR means buybacks are retiring more shares than equity grants issue. Positive 2% to 5%+ annual share growth compounds against per-share intrinsic value over a decade.",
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
            <p className="eyebrow text-[var(--amber)]">Capital Allocation &amp; Live SEC Data</p>
            <h1 className="mt-1 text-3xl font-semibold leading-[1.12] tracking-[-0.03em] sm:text-4xl">
              {title}
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-[var(--text-secondary)]">
              Stock-based compensation transfers ownership from existing shareholders to employees. Over a 10-year holding period, 3% annual share dilution reduces an investor&apos;s slice of the business by more than 25% unless real cash buybacks offset the grants.
            </p>
          </header>

          <section className="mt-6 card p-5">
            <div className="text-2xs font-medium text-[var(--text-muted)]">Formula</div>
            <p className="font-mono-num mt-1.5 text-sm font-semibold text-[var(--text-primary)] sm:text-base">
              4-Year Net Share CAGR = (Latest Diluted Shares / Shares 4 Years Ago)^(1/4) - 1
            </p>
            <p className="mt-2 max-w-3xl text-xs leading-relaxed text-[var(--text-secondary)]">
              Amber pairs the 4-year diluted share count trend with SBC as a percentage of revenue so you can see both whether buybacks are genuinely retiring shares and how much cash flow is required to hold dilution flat.
            </p>
          </section>

          <section className="mt-10">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-lg font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                  Fastest net share dilution among $500M+ revenue companies
                </h2>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  Companies with SBC above 8% of revenue sorted by 4-year diluted share growth.
                </p>
              </div>
              <CopyMarkdownButton markdown={dilutersMarkdown} label="Copy Markdown table" />
            </div>

            <div className="mt-3 overflow-x-auto card">
              <table className="w-full min-w-[580px] text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-2xs font-medium text-[var(--text-muted)]">
                    <th className="px-4 py-2.5">Company</th>
                    <th className="px-3 py-2.5 text-right">SBC</th>
                    <th className="px-3 py-2.5 text-right">SBC % Rev</th>
                    <th className="px-3 py-2.5 text-right">4Y Share Trend</th>
                    <th className="px-4 py-2.5 text-right">True FCF Margin</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {fastestDiluters.map((entry) => (
                    <tr key={entry.ticker} className="hover:bg-[var(--surface-subtle)]">
                      <td className="px-4 py-2.5">
                        <Link prefetch={false}
                          href={`/t/${entry.ticker}/sbc`}
                          className="font-mono-num font-semibold text-[var(--amber)] hover:underline"
                        >
                          {entry.ticker}
                        </Link>
                        <span className="ml-2 text-[var(--text-secondary)]">{entry.name}</span>
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                        {formatCurrencyCompact(entry.sbc)}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                        {formatPct(entry.sbcPctRevenue)}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right font-semibold text-[var(--text-primary)]">
                        {formatAnnualRate(entry.netDilutionCagr)}
                      </td>
                      <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-secondary)]">
                        {formatPct(entry.trueFcfMargin)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {strongestShrinkers.length > 0 && (
            <section className="mt-10">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-lg font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                  Net share shrinkers retiring diluted shares
                </h2>
                <Link prefetch={false}
                  href="/rankings/biggest-share-buybacks"
                  className="text-xs font-medium text-[var(--amber)] hover:underline"
                >
                  Full buyback cannibal ranking →
                </Link>
              </div>
              <div className="mt-3 overflow-x-auto card">
                <table className="w-full min-w-[560px] text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-2xs font-medium text-[var(--text-muted)]">
                      <th className="px-4 py-2.5">Company</th>
                      <th className="px-3 py-2.5 text-right">Market Cap</th>
                      <th className="px-3 py-2.5 text-right">SBC % Rev</th>
                      <th className="px-4 py-2.5 text-right">4Y Share Trend</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {strongestShrinkers.map((entry) => (
                      <tr key={entry.ticker} className="hover:bg-[var(--surface-subtle)]">
                        <td className="px-4 py-2.5">
                          <Link prefetch={false}
                            href={`/t/${entry.ticker}/sbc`}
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
                          {formatPct(entry.sbcPctRevenue)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right font-semibold text-[var(--text-primary)]">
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
            <Link prefetch={false} href="/sbc-dilution-calculator" className="text-[var(--amber)] hover:underline">
              Interactive SBC Dilution Calculator →
            </Link>
            <Link prefetch={false} href="/research/true-free-cash-flow" className="hover:text-[var(--text-primary)]">
              What is True Free Cash Flow →
            </Link>
            <Link prefetch={false} href="/rankings/most-diluted-tech-stocks" className="hover:text-[var(--text-primary)]">
              Most Diluted Tech Stocks →
            </Link>
          </div>
        </article>

        <SiteFooter />
      </main>
    </div>
  );
}
