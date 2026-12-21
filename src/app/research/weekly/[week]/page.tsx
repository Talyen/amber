import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, FileDiff } from "lucide-react";
import { getRecentFilingDiffs, getRecentMarketInsiders } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { RssFeedBanner } from "@/components/RssFeedBanner";
import { addUtcDays, buildWeeklyRecaps } from "@/lib/weekly-recap";
import { formatCurrencyCompact } from "@/lib/finance";
import { shortDate } from "@/lib/display-date";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;
export const dynamicParams = true;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Weeks that ended more than 3 days ago are historical and do not need nightly purges. */
function isClosedHistoricalWeek(weekStart: string): boolean {
  if (!ISO_DATE_RE.test(weekStart)) return false;
  const todayIso = new Date().toISOString().slice(0, 10);
  return addUtcDays(weekStart, 9) < todayIso;
}

export async function generateStaticParams() {
  const [diffs, insiders] = await Promise.all([
    getRecentFilingDiffs(200),
    getRecentMarketInsiders(),
  ]);
  return buildWeeklyRecaps(diffs, insiders, 12).map((w) => ({ week: w.weekStart }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ week: string }>;
}): Promise<Metadata> {
  const { week } = await params;
  const omitGlobalTags = isClosedHistoricalWeek(week);
  const [diffs, insiders] = await Promise.all([
    getRecentFilingDiffs(200, { omitGlobalTags }),
    getRecentMarketInsiders({ omitGlobalTags }),
  ]);
  const recap = buildWeeklyRecaps(diffs, insiders, 16).find((w) => w.weekStart === week);
  if (!recap) return { title: "Weekly Recap Not Found" };

  const title = `SEC Filings & Insider Buys: ${recap.label}`;
  const description = `${recap.diffs.length} material SEC 10-K/10-Q filing changes and ${recap.insiderBuys.length} open-market Form 4 insider purchases filed during the ${recap.label}.`;
  const canonicalUrl = `${SITE_URL}/research/weekly/${recap.weekStart}`;
  return {
    title,
    description,
    alternates: { canonical: canonicalUrl },
    openGraph: { title, description, url: canonicalUrl },
  };
}

export default async function WeeklyRecapDetailPage({
  params,
}: {
  params: Promise<{ week: string }>;
}) {
  const { week } = await params;
  const omitGlobalTags = isClosedHistoricalWeek(week);
  const [diffs, insiders] = await Promise.all([
    getRecentFilingDiffs(200, { omitGlobalTags }),
    getRecentMarketInsiders({ omitGlobalTags }),
  ]);
  const recaps = buildWeeklyRecaps(diffs, insiders, 16);
  const idx = recaps.findIndex((w) => w.weekStart === week);
  if (idx === -1) notFound();

  const recap = recaps[idx];
  const newer = idx > 0 ? recaps[idx - 1] : null;
  const older = idx < recaps.length - 1 ? recaps[idx + 1] : null;
  const canonicalUrl = `${SITE_URL}/research/weekly/${recap.weekStart}`;

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Research", path: "/research" },
        { name: "Weekly Recaps", path: "/research/weekly" },
        { name: recap.label, path: `/research/weekly/${recap.weekStart}` },
      ]),
      {
        "@type": "Article",
        headline: `SEC Filings & Insider Buys: ${recap.label}`,
        description: `${recap.diffs.length} material SEC 10-K/10-Q filing changes and ${recap.insiderBuys.length} open-market Form 4 insider purchases.`,
        datePublished: recap.weekStart,
        dateModified: recap.weekEnd,
        mainEntityOfPage: canonicalUrl,
        author: { "@type": "Organization", name: "Amber", url: SITE_URL },
        publisher: { "@type": "Organization", name: "Amber", url: SITE_URL },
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
          href="/research/weekly"
          className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--amber)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          All Weekly Recaps
        </Link>

        <header className="mt-3 max-w-3xl">
          <p className="eyebrow text-[var(--amber)]">Weekly SEC EDGAR Digest</p>
          <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
            SEC Filings &amp; Insider Buys: {recap.label}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
            {recap.diffs.length} notable 10-K and 10-Q disclosure {recap.diffs.length === 1 ? "change" : "changes"} and {recap.insiderBuys.length} open-market Form 4 insider {recap.insiderBuys.length === 1 ? "purchase" : "purchases"}
            {recap.totalInsiderBuyUsd > 0 ? ` totaling ${formatCurrencyCompact(recap.totalInsiderBuyUsd)}` : ""} across Amber&apos;s tracked US issuers.
          </p>
        </header>

        {recap.insiderBuys.length > 0 && (
          <section className="mt-8">
            <h2 className="text-lg font-semibold tracking-[-0.02em]">
              Open-Market Form 4 Insider Buys
            </h2>
            <div className="card mt-3 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border)] text-[var(--text-secondary)]">
                      <th className="px-4 py-2.5 font-medium">Company</th>
                      <th className="px-4 py-2.5 font-medium">Insider</th>
                      <th className="px-4 py-2.5 text-right font-medium">Value</th>
                      <th className="px-4 py-2.5 text-right font-medium">Filed</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {recap.insiderBuys.slice(0, 20).map((buy, i) => (
                      <tr key={`${buy.ticker}-${buy.filingDate}-${i}`} className="hover:bg-[var(--surface-subtle)]">
                        <td className="px-4 py-2.5">
                          <Link prefetch={false}
                            href={`/t/${buy.ticker}/filings`}
                            className="font-ticker font-semibold text-[var(--text-primary)] hover:text-[var(--amber)]"
                          >
                            {buy.ticker}
                          </Link>
                        </td>
                        <td className="px-4 py-2.5 text-[var(--text-secondary)]">
                          {buy.insiderName}
                          {buy.insiderTitle ? ` (${buy.insiderTitle})` : ""}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right font-semibold text-[var(--positive)]">
                          {formatCurrencyCompact(buy.totalValue)}
                        </td>
                        <td className="font-mono-num px-4 py-2.5 text-right text-[var(--text-muted)]">
                          {shortDate(buy.filingDate)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}

        {recap.diffs.length > 0 && (
          <section className="mt-10">
            <h2 className="text-lg font-semibold tracking-[-0.02em]">
              Material 10-K &amp; 10-Q Filing Changes
            </h2>
            <div className="mt-3 space-y-3">
              {recap.diffs.slice(0, 25).map((diff) => (
                <article key={diff.id} className="card p-4">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1 font-mono-num font-semibold text-[var(--amber)]">
                      <FileDiff className="h-3.5 w-3.5" />
                      {diff.filingType}
                    </span>
                    <Link prefetch={false}
                      href={`/t/${diff.ticker}/filings`}
                      className="font-ticker font-semibold text-[var(--text-primary)] hover:text-[var(--amber)]"
                    >
                      {diff.ticker}
                    </Link>
                    <span className="text-[var(--text-secondary)]">{diff.companyName}</span>
                    <span className="ml-auto font-mono-num text-[var(--text-muted)]">
                      {shortDate(diff.filingDate)}
                    </span>
                  </div>
                  <h3 className="mt-2 text-sm font-semibold text-[var(--text-primary)]">
                    <Link prefetch={false} href={`/filings/${encodeURIComponent(diff.id)}`} className="hover:text-[var(--amber)]">
                      {diff.headline}
                    </Link>
                  </h3>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                    {diff.summary}
                  </p>
                </article>
              ))}
            </div>
          </section>
        )}

        <nav className="mt-10 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] pt-6 text-xs">
          <div>
            {older && (
              <Link prefetch={false} href={`/research/weekly/${older.weekStart}`} className="text-[var(--amber)] hover:underline">
                ← {older.label}
              </Link>
            )}
          </div>
          <div>
            {newer && (
              <Link prefetch={false} href={`/research/weekly/${newer.weekStart}`} className="text-[var(--amber)] hover:underline">
                {newer.label} →
              </Link>
            )}
          </div>
        </nav>

        <RssFeedBanner />

        <SiteFooter />
      </main>
    </div>
  );
}
