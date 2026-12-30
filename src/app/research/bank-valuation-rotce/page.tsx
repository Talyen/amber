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

const title = "Tangible Book Value (P/TBV) and ROTCE for Bank Stocks";
const description =
  "Why Free Cash Flow breaks down for banks and insurers, and how to value financial stocks using Price to Tangible Book Value (P/TBV) and ROTCE from SEC filings.";
const canonicalUrl = `${SITE_URL}/research/bank-valuation-rotce`;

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

export default async function BankValuationRotceGuidePage() {
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });

  const banks = [...entries]
    .filter(
      (e) =>
        typeof e.priceToTbv === "number" &&
        Number.isFinite(e.priceToTbv) &&
        e.priceToTbv > 0 &&
        e.priceToTbv < 10
    )
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, 12);

  const banksMarkdown = [
    "### Major US Banks & Insurers: P/TBV and ROTCE (SEC EDGAR)",
    "",
    "| Company | Market Cap | P/TBV | ROTCE | 4Y Share Trend |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...banks.map(
      (e) =>
        `| [${e.ticker}](${SITE_URL}/t/${e.ticker}) (${e.name}) | ${formatCurrencyCompact(e.marketCap)} | ${(e.priceToTbv ?? 0).toFixed(2)}x | ${typeof e.rotcePct === "number" ? formatPct(e.rotcePct) : "N/A"} | ${formatAnnualRate(e.netDilutionCagr)} |`
    ),
    "",
    `Source: [Amber Bank Valuation Guide](${canonicalUrl}) from SEC EDGAR filings`,
  ].join("\n");

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Research", path: "/research" },
        { name: "Bank Valuation (P/TBV & ROTCE)", path: "/research/bank-valuation-rotce" },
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
            name: "Why doesn't Free Cash Flow work for valuing bank stocks?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "For a bank, cash and debt are raw inventory rather than financing items. Loan growth, deposit flows, and securities purchases swing operating cash flow wildly, making Enterprise Value and Free Cash Flow meaningless. Equity-based metrics like P/TBV and ROTCE measure actual capital efficiency.",
            },
          },
          {
            "@type": "Question",
            name: "How do P/TBV and ROTCE relate to each other?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "A bank that consistently earns a Return on Tangible Common Equity (ROTCE) above its cost of equity justifies a Price to Tangible Book Value (P/TBV) above 1.0x. Higher durable ROTCE supports a higher P/TBV multiple.",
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
              Standard Enterprise Value and Free Cash Flow metrics fail on banks and insurers because deposits and debt are operating liabilities, not capital structure choices. Amber automatically switches financial institutions to Tangible Book Value (P/TBV) and Return on Tangible Common Equity (ROTCE).
            </p>
          </header>

          <section className="mt-6 card p-5">
            <div className="text-2xs font-medium text-[var(--text-muted)]">Formulas</div>
            <p className="font-mono-num mt-1.5 text-sm font-semibold text-[var(--text-primary)] sm:text-base">
              Tangible Book Value = Stockholders&apos; Equity - Preferred Stock - Goodwill &amp; Intangibles
            </p>
            <p className="font-mono-num mt-1 text-sm font-semibold text-[var(--text-primary)] sm:text-base">
              ROTCE = Net Income to Common / Tangible Common Equity
            </p>
            <p className="mt-2 max-w-3xl text-xs leading-relaxed text-[var(--text-secondary)]">
              Compare P/TBV directly against ROTCE: a franchise compounding tangible equity at 15% to 18% ROTCE can earn its way to a 1.8x to 2.2x P/TBV multiple, while a bank earning below its 10% cost of equity often trades near or below 1.0x book.
            </p>
          </section>

          {banks.length > 0 && (
            <section className="mt-10">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-lg font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                    Live P/TBV and ROTCE across major US financials
                  </h2>
                  <p className="mt-1 text-xs text-[var(--text-secondary)]">
                    Largest covered banks and insurers with SEC EDGAR tangible book data.
                  </p>
                </div>
                <CopyMarkdownButton markdown={banksMarkdown} label="Copy Markdown table" />
              </div>

              <div className="mt-3 overflow-x-auto card">
                <table className="w-full min-w-[560px] text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-2xs font-medium text-[var(--text-muted)]">
                      <th className="px-4 py-2.5">Company</th>
                      <th className="px-3 py-2.5 text-right">Market Cap</th>
                      <th className="px-3 py-2.5 text-right">P/TBV</th>
                      <th className="px-3 py-2.5 text-right">ROTCE</th>
                      <th className="px-4 py-2.5 text-right">4Y Share Trend</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {banks.map((entry) => (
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
                          {(entry.priceToTbv ?? 0).toFixed(2)}x
                        </td>
                        <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                          {typeof entry.rotcePct === "number" ? formatPct(entry.rotcePct) : "N/A"}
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
            <Link prefetch={false} href="/rankings/cheapest-banks-by-ptbv" className="text-[var(--amber)] hover:underline">
              Cheapest Banks by P/TBV Ranking →
            </Link>
            <Link prefetch={false} href="/research/reit-ffo-valuation" className="hover:text-[var(--text-primary)]">
              FFO vs. FCF for REITs →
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
