import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { getFundamentalsIndex, getInsiderBuySummaries } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { buildRankingRows, RANKING_DEFINITIONS } from "@/lib/rankings";
import { SITE_URL } from "@/lib/site";

export const revalidate = 86400;

export const metadata: Metadata = {
  title: "Live SEC Fundamental Rankings",
  description:
    "Nightly-updated rankings of US public companies by stock-based compensation, share buybacks, Reverse DCF implied growth, and Form 4 insider buys.",
  alternates: { canonical: `${SITE_URL}/rankings` },
};

export default async function RankingsHubPage() {
  const [entries, insiderBuySummaries] = await Promise.all([
    getFundamentalsIndex(),
    getInsiderBuySummaries(),
  ]);

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav activeRoute="index" />
      <main className="mx-auto max-w-5xl px-4 pb-16 pt-8 sm:px-6">
        <p className="eyebrow text-[var(--amber)]">Updated Nightly from SEC EDGAR</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
          Fundamental Rankings
        </h1>
        <p className="mt-2 max-w-2xl text-sm text-[var(--text-secondary)]">
          Live leaderboards computed directly from SEC XBRL filings and Form 4 disclosures across 700+ US-listed companies.
        </p>

        <div className="mt-8 grid gap-4 sm:grid-cols-2">
          {RANKING_DEFINITIONS.map((ranking) => {
            const top = buildRankingRows(ranking.slug, entries, insiderBuySummaries, 3);
            return (
              <Link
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
                  <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                    {ranking.subtitle}
                  </p>
                </div>

                {top.length > 0 && (
                  <div className="mt-4 flex flex-wrap gap-1.5 border-t border-[var(--border)] pt-3">
                    {top.map(({ entry }) => (
                      <span
                        key={entry.ticker}
                        className="font-ticker rounded bg-[var(--surface-subtle)] px-2 py-0.5 text-2xs font-semibold text-[var(--text-primary)]"
                      >
                        {entry.ticker}
                      </span>
                    ))}
                  </div>
                )}
              </Link>
            );
          })}
        </div>

        <div className="mt-8 flex flex-wrap items-center gap-4 text-xs text-[var(--text-muted)]">
          <Link href="/reverse-dcf-calculator" className="text-[var(--amber)] hover:underline">
            Reverse DCF Calculator →
          </Link>
          <Link href="/compare" className="hover:text-[var(--text-primary)]">
            Compare companies
          </Link>
          <Link href="/" className="hover:text-[var(--text-primary)]">
            Full stock screener
          </Link>
        </div>

        <SiteFooter />
      </main>
    </div>
  );
}
