import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { getRecentFilingDiffs, getRecentMarketInsiders } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { RssFeedBanner } from "@/components/RssFeedBanner";
import { buildWeeklyRecaps } from "@/lib/weekly-recap";
import { formatCurrencyCompact } from "@/lib/finance";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;

export const metadata: Metadata = {
  title: "Weekly SEC Filings & Insider Buys Recaps",
  description:
    "Automated weekly digests of high-materiality SEC 10-K/10-Q filing changes and open-market Form 4 insider purchases across US public companies.",
  alternates: { canonical: `${SITE_URL}/research/weekly` },
  openGraph: {
    title: "Weekly SEC Filings & Insider Buys Recaps",
    description:
      "Weekly archive of notable 10-K/10-Q risk factor and accounting diffs alongside open-market Form 4 insider buys.",
    url: `${SITE_URL}/research/weekly`,
  },
};

export default async function WeeklyRecapsIndexPage() {
  const [diffs, insiders] = await Promise.all([
    getRecentFilingDiffs(200),
    getRecentMarketInsiders(),
  ]);
  const weeks = buildWeeklyRecaps(diffs, insiders, 16);

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Research", path: "/research" },
        { name: "Weekly Recaps", path: "/research/weekly" },
      ]),
      {
        "@type": "CollectionPage",
        name: "Weekly SEC Filings & Insider Buys Recaps",
        url: `${SITE_URL}/research/weekly`,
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

        <header className="mt-3 max-w-3xl">
          <h1 className="text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
            Weekly SEC Filings &amp; Insider Buys
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
            Automatically compiled from SEC EDGAR 10-K, 10-Q, and Form 4 filings each week. Every recap highlights high-materiality disclosure changes and open-market executive purchases.
          </p>
        </header>

        <section className="mt-8 space-y-3">
          {weeks.map((week) => {
            const topTickers = Array.from(
              new Set([
                ...week.diffs.slice(0, 4).map((d) => d.ticker),
                ...week.insiderBuys.slice(0, 4).map((b) => b.ticker),
              ])
            ).slice(0, 6);

            return (
              <Link prefetch={false}
                key={week.weekStart}
                href={`/research/weekly/${week.weekStart}`}
                className="card group flex flex-col justify-between gap-3 p-5 transition-colors hover:border-[var(--amber-border)] sm:flex-row sm:items-center"
              >
                <div>
                  <h2 className="text-base font-semibold text-[var(--text-primary)] group-hover:text-[var(--amber)]">
                    {week.label}
                  </h2>
                  <p className="mt-1 text-xs text-[var(--text-secondary)]">
                    {week.diffs.length} notable filing {week.diffs.length === 1 ? "change" : "changes"}, {week.insiderBuys.length} open-market insider {week.insiderBuys.length === 1 ? "buy" : "buys"}
                    {week.totalInsiderBuyUsd > 0 ? ` (${formatCurrencyCompact(week.totalInsiderBuyUsd)} total)` : ""}
                  </p>
                  {topTickers.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {topTickers.map((t) => (
                        <span
                          key={t}
                          className="font-ticker rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-2xs font-medium text-[var(--text-secondary)]"
                        >
                          {t}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <ArrowRight className="h-4 w-4 shrink-0 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--amber)]" />
              </Link>
            );
          })}
        </section>

        <RssFeedBanner />

        <SiteFooter />
      </main>
    </div>
  );
}
