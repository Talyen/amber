import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ArrowUpRight, FileDiff } from "lucide-react";
import { getFilingDiffById, getRecentFilingDiffs } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { CopyMarkdownButton } from "@/components/CopyMarkdownButton";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

// Published SEC filing diffs are immutable once extracted.
export const revalidate = 2592000;
export const dynamicParams = true;

export async function generateStaticParams() {
  if (process.env.AMBER_BROWSER_FIXTURE_BUILD === "1") return [];
  const recentDiffs = await getRecentFilingDiffs(200);
  return recentDiffs.map((diff) => ({ id: diff.id }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const diff = await getFilingDiffById(id);
  if (!diff) return { title: "Filing Diff Not Found" };

  const filingYear = diff.filingDate.slice(0, 4);
  const title = `${diff.ticker} ${diff.filingType} (${filingYear}) ${diff.section} Changes: ${diff.headline}`;
  const description = `${diff.companyName} (${diff.ticker}) SEC ${diff.filingType} filed ${diff.filingDate} (${diff.section}): ${diff.summary}`;
  const canonicalUrl = `${SITE_URL}/filings/${encodeURIComponent(diff.id)}`;

  return {
    title,
    description,
    alternates: { canonical: canonicalUrl },
    openGraph: { title, description, url: canonicalUrl },
  };
}

export default async function FilingDiffPermalinkPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const diff = await getFilingDiffById(id);
  if (!diff) notFound();

  const materialityBadge =
    diff.materiality === "High"
      ? "bg-[var(--amber-soft)] text-[var(--amber)] ring-[var(--amber-border)]"
      : "bg-[var(--surface-subtle)] text-[var(--text-secondary)] ring-[var(--border)]";

  const filingYear = diff.filingDate.slice(0, 4);
  const canonicalUrl = `${SITE_URL}/filings/${encodeURIComponent(diff.id)}`;
  const faqAnswer = diff.signalNote ? `${diff.summary} ${diff.signalNote}` : diff.summary;
  const articleJsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: diff.ticker, path: `/t/${diff.ticker}` },
        { name: "SEC Filings", path: `/t/${diff.ticker}/filings` },
        { name: `${diff.filingType} (${diff.filingDate})`, path: canonicalUrl },
      ]),
      {
        "@type": "Article",
        headline: `${diff.ticker} ${diff.filingType} (${diff.filingDate}): ${diff.headline}`,
        description: diff.summary,
        datePublished: diff.filingDate,
        dateModified: diff.filingDate,
        mainEntityOfPage: canonicalUrl,
        author: { "@type": "Organization", name: "Amber", url: SITE_URL },
        publisher: { "@type": "Organization", name: "Amber", url: SITE_URL },
        about: {
          "@type": "Corporation",
          name: diff.companyName,
          tickerSymbol: diff.ticker,
          url: `${SITE_URL}/t/${diff.ticker}`,
        },
      },
      {
        "@type": "FAQPage",
        mainEntity: [
          {
            "@type": "Question",
            name: `What changed in ${diff.ticker}'s ${filingYear} ${diff.filingType} (${diff.section})?`,
            acceptedAnswer: {
              "@type": "Answer",
              text: faqAnswer,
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
        dangerouslySetInnerHTML={{ __html: JSON.stringify(articleJsonLd) }}
      />
      <TopNav activeTicker={diff.ticker} />

      <main className="mx-auto max-w-4xl px-4 pb-16 pt-7 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <Link
            prefetch={false}
            href={`/t/${diff.ticker}/filings`}
            className="inline-flex items-center gap-1.5 text-[var(--text-muted)] hover:text-[var(--amber)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            All {diff.ticker} Filings &amp; Insiders
          </Link>
          <Link
            prefetch={false}
            href="/feed"
            className="text-[var(--text-muted)] hover:text-[var(--amber)]"
          >
            Market Feed →
          </Link>
        </div>

        <article className="mt-4 card p-6">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-mono-num font-semibold text-[var(--amber)]">
              <FileDiff className="h-3.5 w-3.5" />
              {diff.filingType}
            </span>
            <Link
              prefetch={false}
              href={`/t/${diff.ticker}`}
              className="font-mono-num font-bold text-[var(--amber)] hover:underline"
            >
              {diff.ticker}
            </Link>
            <span className="text-[var(--text-secondary)]">{diff.companyName}</span>
            <span className="font-mono-num text-[var(--text-muted)]">{diff.filingDate}</span>
            <span
              className={`ml-auto rounded-lg px-2 py-0.5 text-2xs font-semibold ring-1 ring-inset ${materialityBadge}`}
            >
              {diff.materiality} Signal, {diff.category}
            </span>
          </div>

          <h1 className="mt-3 text-xl font-semibold tracking-[-0.02em] text-[var(--text-primary)] sm:text-2xl">
            {diff.ticker} {diff.filingType} ({filingYear}): {diff.headline}
          </h1>

          <p className="mt-2.5 text-sm leading-relaxed text-[var(--text-secondary)]">
            {diff.summary}
          </p>

          {(diff.priorExcerpt || diff.currentExcerpt) && (
            <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
              {diff.priorExcerpt && (
                <div className="rounded-lg border border-[var(--border)] bg-[var(--bg)] p-4">
                  <div className="font-mono-num text-2xs font-semibold text-[var(--text-muted)]">
                    Prior Filing Language ({diff.section})
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                    {diff.priorExcerpt}
                  </p>
                </div>
              )}
              {diff.currentExcerpt && (
                <div className="rounded-lg border border-[var(--amber-border)] bg-[var(--bg)] p-4">
                  <div className="font-mono-num text-2xs font-semibold text-[var(--amber)]">
                    Current Filing Language ({diff.filingDate})
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-[var(--text-primary)]">
                    {diff.currentExcerpt}
                  </p>
                </div>
              )}
            </div>
          )}

          {diff.signalNote && (
            <div className="mt-5 rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] p-4">
              <div className="font-mono-num text-2xs font-semibold text-[var(--amber)]">
                Why It Matters
              </div>
              <p className="mt-1 text-xs leading-relaxed text-[var(--text-primary)]">
                {diff.signalNote}
              </p>
            </div>
          )}

          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] pt-4 text-xs">
            <span className="font-mono-num text-[var(--text-muted)]">
              SEC Accession {diff.accessionNumber}, {diff.section}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <CopyMarkdownButton
                label="Copy Markdown"
                markdown={[
                  `### ${diff.companyName} (${diff.ticker}) ${diff.filingType} (${diff.filingDate}): ${diff.headline}`,
                  "",
                  diff.summary,
                  ...(diff.signalNote ? ["", `**Why it matters:** ${diff.signalNote}`] : []),
                  "",
                  `Source: [Amber SEC Filing Diff](${canonicalUrl}) (Accession ${diff.accessionNumber})`,
                ].join("\n")}
              />
              <Link
                prefetch={false}
                href={`/t/${diff.ticker}/insiders`}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 font-medium text-[var(--text-secondary)] hover:border-[var(--amber-border)] hover:text-[var(--amber)]"
              >
                Insider Trades
              </Link>
              <Link
                prefetch={false}
                href={`/t/${diff.ticker}/valuation`}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 font-medium text-[var(--text-secondary)] hover:border-[var(--amber-border)] hover:text-[var(--amber)]"
              >
                Reverse DCF Model
              </Link>
              <Link
                prefetch={false}
                href={`/t/${diff.ticker}`}
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--cta-bg)] px-3 font-semibold text-[var(--cta-fg)] hover:bg-[var(--cta-bg-hover)]"
              >
                Open {diff.ticker} Workspace
                <ArrowUpRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          </div>
        </article>

        <SiteFooter />
      </main>
    </div>
  );
}
