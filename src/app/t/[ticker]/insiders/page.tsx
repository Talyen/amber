import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { getCompanySnapshot, getInsiderTrades } from "@/data/repository";
import { getTopWedgeStaticParams } from "../_shared";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { CopyMarkdownButton } from "@/components/CopyMarkdownButton";
import { TickerAlertBanner } from "@/components/TickerAlertBanner";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;
export const dynamicParams = true;

export function generateStaticParams() {
  return getTopWedgeStaticParams();
}

interface TickerInsidersProps {
  params: Promise<{ ticker: string }>;
}

function formatUsdCompact(dollars: number): string {
  const abs = Math.abs(dollars);
  if (abs >= 1e9) return `$${(dollars / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `$${(dollars / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `$${(dollars / 1e3).toFixed(0)}K`;
  return `$${dollars.toFixed(0)}`;
}

export async function generateMetadata({
  params,
}: TickerInsidersProps): Promise<Metadata> {
  const { ticker } = await params;
  const company = await getCompanySnapshot(ticker, { includeExcerpts: false, omitGlobalCompaniesTag: true });
  if (!company) return { title: "Ticker Not Found" };

  const trades = await getInsiderTrades(company.ticker, { omitGlobalInsidersTag: true });
  const buys = trades.filter((t) => t.transactionType === "Buy");
  const totalBought = buys.reduce((sum, t) => sum + t.totalValue, 0);

  const title = `${company.ticker} Insider Buying & SEC Form 4 Trades | ${company.name}`;
  const description =
    buys.length > 0
      ? `Track ${buys.length} recent SEC Form 4 open-market insider purchase${buys.length === 1 ? "" : "s"} totaling ${formatUsdCompact(totalBought)} at ${company.name} (${company.ticker}), filtered to remove RSU grants and option exercises.`
      : `Track SEC Form 4 open-market insider purchases and executive transactions at ${company.name} (${company.ticker}), filtered to exclude routine RSU grants.`;
  const canonicalUrl = `${SITE_URL}/t/${company.ticker}/insiders`;

  return {
    title,
    description,
    alternates: {
      canonical: canonicalUrl,
      types: {
        "application/rss+xml": `${SITE_URL}/t/${company.ticker}/feed.xml`,
      },
    },
    openGraph: { title, description, url: canonicalUrl },
  };
}

export default async function TickerInsidersPage({ params }: TickerInsidersProps) {
  const { ticker } = await params;
  const company = await getCompanySnapshot(ticker, { includeExcerpts: false, omitGlobalCompaniesTag: true });
  if (!company) notFound();

  const trades = await getInsiderTrades(company.ticker, { omitGlobalInsidersTag: true });
  const buys = trades.filter((t) => t.transactionType === "Buy");
  const sells = trades.filter((t) => t.transactionType === "Sell");
  const totalBuyValue = buys.reduce((sum, t) => sum + t.totalValue, 0);
  const totalSellValue = sells.reduce((sum, t) => sum + t.totalValue, 0);
  const latestBuy = buys[0] ?? null;

  const summarySentence =
    buys.length > 0 && latestBuy
      ? `Amber tracks ${buys.length} recent SEC Form 4 open-market insider purchase${buys.length === 1 ? "" : "s"} at ${company.name} (${company.ticker}) totaling ${formatUsdCompact(totalBuyValue)}, most recently on ${latestBuy.filingDate} by ${latestBuy.insiderName} (${latestBuy.insiderTitle}).`
      : `Amber currently records no recent SEC Form 4 open-market insider purchases for ${company.name} (${company.ticker}).${sells.length > 0 ? ` ${sells.length} open-market sale${sells.length === 1 ? "" : "s"} totaling ${formatUsdCompact(totalSellValue)} are on file.` : ""}`;

  const markdownTable = [
    `### ${company.name} (${company.ticker}) SEC Form 4 Insider Transactions`,
    "",
    "| Filing Date | Insider | Role | Type | Shares | Price | Total Value |",
    "| --- | --- | --- | --- | ---: | ---: | ---: |",
    ...trades.slice(0, 20).map(
      (t) =>
        `| ${t.filingDate} | ${t.insiderName} | ${t.insiderTitle} | ${t.transactionType} | ${t.shares.toLocaleString("en-US")} | $${t.pricePerShare.toFixed(2)} | ${formatUsdCompact(t.totalValue)} |`
    ),
    "",
    `Source: [Amber (${company.ticker} Insiders)](${SITE_URL}/t/${company.ticker}/insiders) from SEC EDGAR Form 4 filings`,
  ].join("\n");

  const structuredData = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: company.ticker, path: `/t/${company.ticker}` },
        { name: "Insider Trades", path: `/t/${company.ticker}/insiders` },
      ]),
      {
        "@type": "FAQPage",
        mainEntity: [
          {
            "@type": "Question",
            name: `Have executives or directors been buying ${company.ticker} stock on the open market?`,
            acceptedAnswer: {
              "@type": "Answer",
              text: summarySentence,
            },
          },
          {
            "@type": "Question",
            name: `Why does Amber separate open-market Form 4 purchases from routine sales?`,
            acceptedAnswer: {
              "@type": "Answer",
              text: "Executives sell shares for many routine reasons including 10b5-1 plans, tax withholding, and diversification. Open-market purchases (SEC Form 4 transaction code P) require committing personal capital and exclude stock grants or option exercises.",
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
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
      />
      <TopNav activeTicker={company.ticker} />

      <main className="mx-auto max-w-5xl px-4 pb-16 pt-7 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <Link
            prefetch={false}
            href={`/t/${company.ticker}`}
            className="inline-flex items-center gap-1.5 text-[var(--text-muted)] hover:text-[var(--amber)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {company.ticker} Overview
          </Link>
          <div className="flex flex-wrap items-center gap-3 text-[var(--text-muted)]">
            <Link prefetch={false} href={`/t/${company.ticker}/filings`} className="hover:text-[var(--amber)]">
              SEC Filings
            </Link>
            <Link prefetch={false} href={`/t/${company.ticker}/sbc`} className="hover:text-[var(--amber)]">
              SBC &amp; True FCF
            </Link>
            <Link prefetch={false} href={`/t/${company.ticker}/valuation`} className="hover:text-[var(--amber)]">
              Reverse DCF
            </Link>
          </div>
        </div>

        <header className="mt-4 flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-3xl">
            <p className="eyebrow text-[var(--amber)]">SEC EDGAR Form 4 Tracker</p>
            <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
              {company.name} ({company.ticker}) Insider Buying &amp; Form 4 Trades
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
              {summarySentence}
            </p>
          </div>
          {trades.length > 0 && (
            <CopyMarkdownButton markdown={markdownTable} label="Copy Markdown table" />
          )}
        </header>

        <section className="mt-6 grid gap-3 sm:grid-cols-3">
          <div className="card p-4">
            <div className="text-2xs font-medium text-[var(--text-muted)]">Open-Market Buys</div>
            <div className="font-mono-num mt-1 text-xl font-semibold text-[var(--text-primary)]">
              {buys.length}
            </div>
            <div className="font-mono-num mt-0.5 text-xs text-[var(--text-secondary)]">
              {formatUsdCompact(totalBuyValue)} total value
            </div>
          </div>
          <div className="card p-4">
            <div className="text-2xs font-medium text-[var(--text-muted)]">Open-Market Sales</div>
            <div className="font-mono-num mt-1 text-xl font-semibold text-[var(--text-primary)]">
              {sells.length}
            </div>
            <div className="font-mono-num mt-0.5 text-xs text-[var(--text-secondary)]">
              {formatUsdCompact(totalSellValue)} total value
            </div>
          </div>
          <div className="card p-4">
            <div className="text-2xs font-medium text-[var(--text-muted)]">Latest Open-Market Buy</div>
            <div className="font-mono-num mt-1 text-xl font-semibold text-[var(--text-primary)]">
              {latestBuy ? latestBuy.filingDate : "None"}
            </div>
            <div className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">
              {latestBuy ? `${latestBuy.insiderName} (${formatUsdCompact(latestBuy.totalValue)})` : "No recent Form 4 code P buys"}
            </div>
          </div>
        </section>

        <section className="mt-8">
          <h2 className="text-base font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
            Recent SEC Form 4 Transactions
          </h2>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            Open-market purchases (code P) and sales (code S) filed with the SEC. RSU grants, tax withholdings, and option exercises are excluded.
          </p>

          {trades.length === 0 ? (
            <div className="mt-4 card p-6 text-xs text-[var(--text-secondary)]">
              No recent open-market Form 4 transactions are currently recorded for {company.ticker}.
            </div>
          ) : (
            <div className="mt-3 overflow-x-auto card">
              <table className="w-full min-w-[620px] text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-2xs font-medium text-[var(--text-muted)]">
                    <th className="px-4 py-2.5">Filing Date</th>
                    <th className="px-3 py-2.5">Insider</th>
                    <th className="px-3 py-2.5">Type</th>
                    <th className="px-3 py-2.5 text-right">Shares</th>
                    <th className="px-3 py-2.5 text-right">Price</th>
                    <th className="px-4 py-2.5 text-right">Total Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {trades.map((trade) => (
                    <tr key={trade.id} className="hover:bg-[var(--surface-subtle)]">
                      <td className="font-mono-num whitespace-nowrap px-4 py-2.5 text-[var(--text-muted)]">
                        {trade.filingDate}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="font-medium text-[var(--text-primary)]">{trade.insiderName}</div>
                        <div className="text-2xs text-[var(--text-muted)]">{trade.insiderTitle}</div>
                      </td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`inline-flex rounded-md px-2 py-0.5 text-2xs font-semibold ${
                            trade.transactionType === "Buy"
                              ? "bg-[var(--amber-soft)] text-[var(--amber)]"
                              : "bg-[var(--surface-subtle)] text-[var(--text-secondary)]"
                          }`}
                        >
                          {trade.transactionType}
                        </span>
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                        {trade.shares.toLocaleString("en-US")}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-right text-[var(--text-secondary)]">
                        ${trade.pricePerShare.toFixed(2)}
                      </td>
                      <td className="font-mono-num px-4 py-2.5 text-right font-medium text-[var(--text-primary)]">
                        {formatUsdCompact(trade.totalValue)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <div className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] pt-5 text-xs">
          <div className="flex flex-wrap items-center gap-4 text-[var(--text-muted)]">
            <Link prefetch={false} href="/rankings/largest-insider-buys" className="text-[var(--amber)] hover:underline">
              Largest Open-Market Insider Buys →
            </Link>
            <Link prefetch={false} href="/feed" className="hover:text-[var(--text-primary)]">
              Market Signal Feed →
            </Link>
          </div>
          <Link
            prefetch={false}
            href={`/t/${company.ticker}`}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--cta-bg)] px-3.5 font-semibold text-[var(--cta-fg)] hover:bg-[var(--cta-bg-hover)]"
          >
            Open {company.ticker} Workspace
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Link>
        </div>

        <div className="mt-8">
          <TickerAlertBanner ticker={company.ticker} companyName={company.name} />
        </div>

        <SiteFooter />
      </main>
    </div>
  );
}
