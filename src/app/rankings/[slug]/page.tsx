import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getFundamentalsIndex, getInsiderBuySummaries } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { CopyMarkdownButton } from "@/components/CopyMarkdownButton";
import {
  buildRankingRows,
  getRankingDefinition,
  RANKING_DEFINITIONS,
} from "@/lib/rankings";
import { formatCurrencyCompact, formatAnnualRate, formatPct } from "@/lib/finance";
import { SITE_URL } from "@/lib/site";
import { shortDate } from "@/lib/display-date";
import { buildBreadcrumbJsonLd, buildDatasetJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;
export const dynamicParams = false;

export function generateStaticParams() {
  return RANKING_DEFINITIONS.map((r) => ({ slug: r.slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const def = getRankingDefinition(slug);
  if (!def) return { title: "Ranking Not Found" };
  const canonicalUrl = `${SITE_URL}/rankings/${def.slug}`;
  return {
    title: { absolute: `${def.seoTitle} | Amber` },
    description: def.description,
    alternates: { canonical: canonicalUrl },
    openGraph: {
      title: def.seoTitle,
      description: def.description,
      url: canonicalUrl,
    },
  };
}

export default async function RankingDetailPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const def = getRankingDefinition(slug);
  if (!def) notFound();

  const [entries, insiderBuySummaries] = await Promise.all([
    getFundamentalsIndex(),
    getInsiderBuySummaries(),
  ]);
  const rows = buildRankingRows(def.slug, entries, insiderBuySummaries, 40);
  const isInsiderRanking = def.slug === "largest-insider-buys";
  const isBankRanking = def.slug === "cheapest-banks-by-ptbv";
  const isReitRanking = def.slug === "cheapest-reits-by-pffo";
  const isRuleOf40 = def.slug === "highest-rule-of-40";
  const isFcfYield = def.slug === "highest-true-fcf-yield";

  const rankingJsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Rankings", path: "/rankings" },
        { name: def.title, path: `/rankings/${def.slug}` },
      ]),
      buildDatasetJsonLd({
        name: def.seoTitle,
        description: def.description,
        url: `/rankings/${def.slug}`,
        keywords: [def.title, def.metricLabel, "SEC EDGAR", "stock ranking"],
        distributions: [
          { encodingFormat: "application/json", contentUrl: "/api/public/screener" },
          { encodingFormat: "text/markdown", contentUrl: "/api/public/screener?format=markdown" },
        ],
      }),
      {
        "@type": "ItemList",
        name: def.seoTitle,
        numberOfItems: rows.length,
        itemListElement: rows.slice(0, 20).map((row, idx) => ({
          "@type": "ListItem",
          position: idx + 1,
          name: `${row.entry.ticker} (${row.entry.name})`,
          url: `${SITE_URL}/t/${row.entry.ticker}/${def.tickerSubroute}`,
        })),
      },
    ],
  };

  const formatRankingMarkdownCell = (row: (typeof rows)[number]) => {
    const { entry, insiderBuy } = row;
    if (isInsiderRanking && insiderBuy) {
      return formatCurrencyCompact(insiderBuy.totalBuyValue);
    }
    if (isBankRanking) {
      return typeof entry.priceToTbv === "number" ? `${entry.priceToTbv.toFixed(2)}x` : "N/A";
    }
    if (isReitRanking) {
      return typeof entry.priceToFfo === "number" ? `${entry.priceToFfo.toFixed(1)}x` : "N/A";
    }
    if (isRuleOf40) {
      const score = (entry.revenueCagr ?? 0) + entry.trueFcfMargin;
      return `${score.toFixed(1)}%`;
    }
    if (isFcfYield) {
      const yieldPct = entry.marketCap > 0 ? (entry.trueFcf / entry.marketCap) * 100 : 0;
      return formatPct(yieldPct);
    }
    if (def.slug === "highest-stock-based-compensation" || def.slug === "most-diluted-tech-stocks") {
      return `${formatPct(entry.sbcPctRevenue)} (${formatAnnualRate(entry.netDilutionCagr)})`;
    }
    if (def.slug === "biggest-share-buybacks") {
      return formatAnnualRate(entry.netDilutionCagr);
    }
    if (def.slug === "lowest-implied-growth") {
      return entry.impliedCagr !== null ? `${formatPct(entry.impliedCagr, true)}/yr` : "N/A";
    }
    return formatPct(entry.trueFcfMargin);
  };

  const markdownTable = [
    `### ${def.title}`,
    "",
    `| # | Company | Sector | Mkt Cap | ${def.metricLabel} |`,
    "| ---: | --- | --- | ---: | ---: |",
    ...rows.slice(0, 20).map(
      (row, idx) =>
        `| ${idx + 1} | [${row.entry.ticker}](${SITE_URL}/t/${row.entry.ticker}/${def.tickerSubroute}) (${row.entry.name}) | ${row.entry.sector} | ${formatCurrencyCompact(row.entry.marketCap)} | ${formatRankingMarkdownCell(row)} |`
    ),
    "",
    `Source: [Amber ${def.title}](${SITE_URL}/rankings/${def.slug}) from SEC EDGAR filings`,
  ].join("\n");

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(rankingJsonLd) }}
      />
      <TopNav activeRoute="index" />

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-7 sm:px-6">
        <Link
          prefetch={false}
          href="/rankings"
          className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--amber)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Rankings
        </Link>

        <section className="mt-3 flex flex-wrap items-start justify-between gap-4 pb-6">
          <div>
            <h1 className="text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
              {def.title}
            </h1>
            <p className="mt-2 max-w-3xl text-sm text-[var(--text-secondary)]">
              {def.subtitle}
            </p>
          </div>
          {rows.length > 0 && (
            <CopyMarkdownButton markdown={markdownTable} label="Copy Markdown table" />
          )}
        </section>

        <section className="card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border)] text-xs text-[var(--text-secondary)]">
                  <th className="px-4 py-2.5 font-medium">#</th>
                  <th className="px-4 py-2.5 font-medium">Company</th>
                  <th className="hidden px-4 py-2.5 font-medium sm:table-cell">Sector</th>
                  <th className="px-4 py-2.5 text-right font-medium">Mkt Cap</th>
                  {isInsiderRanking ? (
                    <>
                      <th className="px-4 py-2.5 text-right font-medium">Total Bought</th>
                      <th className="hidden px-4 py-2.5 font-medium md:table-cell">Latest Buyer</th>
                      <th className="px-4 py-2.5 text-right font-medium">Filed</th>
                    </>
                  ) : isBankRanking ? (
                    <>
                      <th className="px-4 py-2.5 text-right font-medium">P/TBV</th>
                      <th className="px-4 py-2.5 text-right font-medium">ROTCE</th>
                      <th className="px-4 py-2.5 text-right font-medium">4Y Share Chg</th>
                      <th className="px-4 py-2.5 text-right font-medium">SBC % Rev</th>
                    </>
                  ) : isReitRanking ? (
                    <>
                      <th className="px-4 py-2.5 text-right font-medium">Price/FFO</th>
                      <th className="px-4 py-2.5 text-right font-medium">4Y Share Chg</th>
                      <th className="px-4 py-2.5 text-right font-medium">SBC % Rev</th>
                      <th className="px-4 py-2.5 text-right font-medium">Div Yield</th>
                    </>
                  ) : isRuleOf40 ? (
                    <>
                      <th className="px-4 py-2.5 text-right font-medium">Rule of 40</th>
                      <th className="px-4 py-2.5 text-right font-medium">Rev CAGR</th>
                      <th className="px-4 py-2.5 text-right font-medium">True FCF %</th>
                      <th className="px-4 py-2.5 text-right font-medium">SBC % Rev</th>
                    </>
                  ) : isFcfYield ? (
                    <>
                      <th className="px-4 py-2.5 text-right font-medium">True FCF Yield</th>
                      <th className="px-4 py-2.5 text-right font-medium">True FCF %</th>
                      <th className="px-4 py-2.5 text-right font-medium">SBC % Rev</th>
                      <th className="px-4 py-2.5 text-right font-medium">4Y Share Chg</th>
                    </>
                  ) : (
                    <>
                      <th className="px-4 py-2.5 text-right font-medium">True FCF %</th>
                      <th className="px-4 py-2.5 text-right font-medium">SBC % Rev</th>
                      <th className="px-4 py-2.5 text-right font-medium">4Y Share Chg</th>
                      <th className="px-4 py-2.5 text-right font-medium">Implied 10Y</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {rows.map(({ entry, insiderBuy }, idx) => (
                  <tr key={entry.ticker} className="transition-colors hover:bg-[var(--surface-subtle)]">
                    <td className="font-mono-num px-4 py-2.5 text-[var(--text-muted)]">
                      {idx + 1}
                    </td>
                    <td className="px-4 py-2.5">
                      <Link
                        prefetch={false}
                        href={`/t/${entry.ticker}/${def.tickerSubroute}`}
                        className="group inline-flex items-baseline gap-2"
                      >
                        <span className="font-ticker font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                          {entry.ticker}
                        </span>
                        <span className="max-w-[14rem] truncate text-[var(--text-secondary)]">
                          {entry.name}
                        </span>
                      </Link>
                    </td>
                    <td className="hidden px-4 py-2.5 text-[var(--text-muted)] sm:table-cell">
                      {entry.sector}
                    </td>
                    <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-secondary)]">
                      {formatCurrencyCompact(entry.marketCap)}
                    </td>
                    {isInsiderRanking && insiderBuy ? (
                      <>
                        <td className="font-mono-num px-4 py-2.5 text-right font-semibold text-[var(--positive)]">
                          {formatCurrencyCompact(insiderBuy.totalBuyValue)}
                        </td>
                        <td className="hidden max-w-[16rem] truncate px-4 py-2.5 text-[var(--text-secondary)] md:table-cell">
                          {insiderBuy.latestBuyer}
                          {insiderBuy.latestTitle ? ` (${insiderBuy.latestTitle})` : ""}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-muted)]">
                          {shortDate(insiderBuy.latestDate)}
                        </td>
                      </>
                    ) : isBankRanking ? (
                      <>
                        <td className="font-mono-num px-4 py-2.5 text-right font-semibold text-[var(--amber)]">
                          {typeof entry.priceToTbv === "number" ? `${entry.priceToTbv.toFixed(2)}x` : "N/A"}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-primary)]">
                          {typeof entry.rotcePct === "number" ? formatPct(entry.rotcePct) : "N/A"}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-secondary)]">
                          {formatPct(entry.netDilutionCagr, true)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--sbc)]">
                          {formatPct(entry.sbcPctRevenue)}
                        </td>
                      </>
                    ) : isReitRanking ? (
                      <>
                        <td className="font-mono-num px-4 py-2.5 text-right font-semibold text-[var(--amber)]">
                          {typeof entry.priceToFfo === "number" ? `${entry.priceToFfo.toFixed(1)}x` : "N/A"}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-secondary)]">
                          {formatPct(entry.netDilutionCagr, true)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--sbc)]">
                          {formatPct(entry.sbcPctRevenue)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-primary)]">
                          {typeof entry.dividendYieldPct === "number" ? formatPct(entry.dividendYieldPct) : "N/A"}
                        </td>
                      </>
                    ) : isRuleOf40 ? (
                      <>
                        <td className="font-mono-num px-4 py-2.5 text-right font-semibold text-[var(--amber)]">
                          {typeof entry.revenueCagr === "number" ? formatPct(entry.revenueCagr + entry.trueFcfMargin) : "N/A"}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-primary)]">
                          {typeof entry.revenueCagr === "number" ? formatPct(entry.revenueCagr, true) : "N/A"}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-primary)]">
                          {formatPct(entry.trueFcfMargin)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--sbc)]">
                          {formatPct(entry.sbcPctRevenue)}
                        </td>
                      </>
                    ) : isFcfYield ? (
                      <>
                        <td className="font-mono-num px-4 py-2.5 text-right font-semibold text-[var(--amber)]">
                          {entry.marketCap > 0 ? formatPct((entry.trueFcf / entry.marketCap) * 100) : "N/A"}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-primary)]">
                          {formatPct(entry.trueFcfMargin)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--sbc)]">
                          {formatPct(entry.sbcPctRevenue)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-secondary)]">
                          {formatPct(entry.netDilutionCagr, true)}
                        </td>
                      </>
                    ) : (
                      <>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-primary)]">
                          {formatPct(entry.trueFcfMargin)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--sbc)]">
                          {formatPct(entry.sbcPctRevenue)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-secondary)]">
                          {formatPct(entry.netDilutionCagr, true)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--amber)]">
                          {entry.impliedCagr !== null ? formatPct(entry.impliedCagr, true) : "N/A"}
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <nav aria-label="Other rankings" className="mt-8 flex flex-wrap gap-2">
          {RANKING_DEFINITIONS.filter((r) => r.slug !== def.slug).map((other) => (
            <Link
              prefetch={false}
              key={other.slug}
              href={`/rankings/${other.slug}`}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--amber-border)] hover:text-[var(--text-primary)]"
            >
              {other.title}
            </Link>
          ))}
          <Link
            prefetch={false}
            href="/reverse-dcf-calculator"
            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--amber)] transition-colors hover:border-[var(--amber-border)]"
          >
            Reverse DCF Calculator →
          </Link>
        </nav>

        <SiteFooter />
      </main>
    </div>
  );
}
