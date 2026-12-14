import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getFundamentalsIndex, getInsiderBuySummaries } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import {
  buildRankingRows,
  getRankingDefinition,
  RANKING_DEFINITIONS,
} from "@/lib/rankings";
import { formatCurrencyCompact, formatPct } from "@/lib/finance";
import { SITE_URL } from "@/lib/site";

export const revalidate = 86400;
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

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav activeRoute="index" />

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-7 sm:px-6">
        <Link
          href="/rankings"
          className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--amber)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          All Rankings
        </Link>

        <section className="mt-3 pb-6">
          <p className="eyebrow text-[var(--amber)]">Live SEC EDGAR Ranking</p>
          <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
            {def.title}
          </h1>
          <p className="mt-2 max-w-2xl text-sm text-[var(--text-secondary)]">
            {def.subtitle}
          </p>
        </section>

        <section className="card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-2xs uppercase tracking-wider text-[var(--text-muted)]">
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
                          {insiderBuy.latestDate}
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
                          {entry.impliedCagr !== null ? formatPct(entry.impliedCagr, true) : "—"}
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
              key={other.slug}
              href={`/rankings/${other.slug}`}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--amber-border)] hover:text-[var(--text-primary)]"
            >
              {other.title}
            </Link>
          ))}
          <Link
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
