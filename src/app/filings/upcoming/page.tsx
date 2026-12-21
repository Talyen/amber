import type { Metadata } from "next";
import Link from "next/link";
import { getFundamentalsIndex } from "@/data/repository";
import { computeUpcomingFilings } from "@/lib/filing-calendar";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { RssFeedBanner } from "@/components/RssFeedBanner";
import { UpcomingFilingsPanel } from "@/components/UpcomingFilingsPanel";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd, buildDatasetJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;

const WINDOW_DAYS = 45;

export const metadata: Metadata = {
  title: { absolute: "Upcoming SEC 10-K & 10-Q Filings Calendar | Amber" },
  description:
    "Projected upcoming SEC 10-K and 10-Q filing dates for US-listed companies over the next 45 days, paired with True Free Cash Flow margin and priced-in 10-year growth.",
  alternates: { canonical: `${SITE_URL}/filings/upcoming` },
  openGraph: {
    title: "Upcoming SEC 10-K & 10-Q Filings Calendar",
    description:
      "Track projected SEC 10-K and 10-Q filing windows across US public companies with True FCF margins and Reverse DCF expectations.",
    url: `${SITE_URL}/filings/upcoming`,
  },
};

async function loadUpcomingFilings() {
  const entries = await getFundamentalsIndex();
  return computeUpcomingFilings(
    entries.map((entry) => ({
      ticker: entry.ticker,
      name: entry.name,
      sector: entry.sector,
      marketCap: entry.marketCap,
      lastFilingDate: entry.lastFilingDate,
      lastFilingType: entry.lastFilingType,
      trueFcfMargin: entry.scenarioBasis.equityLensOnly ? null : entry.trueFcfMargin,
      impliedCagr: entry.impliedCagr,
    })),
    undefined,
    WINDOW_DAYS,
  );
}

export default async function UpcomingFilingsCalendarPage() {
  const upcoming = await loadUpcomingFilings();

  const imminentCount = upcoming.filter((item) => item.daysUntil <= 7).length;
  const twoWeekCount = upcoming.filter((item) => item.daysUntil <= 14).length;

  const calendarJsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Upcoming SEC Filings", path: "/filings/upcoming" },
      ]),
      buildDatasetJsonLd({
        name: "Upcoming US SEC 10-K & 10-Q Filings Calendar",
        description:
          "Projected next-45-day SEC 10-K and 10-Q filing schedule for US public companies based on verified SEC EDGAR reporting cadences.",
        url: "/filings/upcoming",
        keywords: ["SEC filings calendar", "10-K calendar", "10-Q schedule", "SEC EDGAR"],
        distributions: [
          { encodingFormat: "application/json", contentUrl: "/api/public/signals" },
          { encodingFormat: "text/markdown", contentUrl: "/api/public/signals?format=markdown" },
        ],
      }),
      {
        "@type": "FAQPage",
        mainEntity: [
          {
            "@type": "Question",
            name: "How does Amber estimate upcoming SEC 10-K and 10-Q filing dates?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Amber projects each company's next quarterly or annual filing window from its most recent verified SEC EDGAR 10-Q or 10-K filing date using a 91-day reporting cadence. Actual filing dates can vary by several days, especially around annual 10-K deadlines.",
            },
          },
          {
            "@type": "Question",
            name: "What happens on Amber after a company files its 10-K or 10-Q?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Amber's nightly SEC EDGAR pipeline updates XBRL financials, recalculates True Free Cash Flow and Reverse DCF implied growth, and extracts material prose diffs in Risk Factors and Management's Discussion and Analysis.",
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
        dangerouslySetInnerHTML={{ __html: JSON.stringify(calendarJsonLd) }}
      />
      <TopNav activeRoute="feed" />

      <main className="mx-auto max-w-6xl px-4 pb-16 pt-8 sm:px-6">
        <header className="max-w-3xl">
          <p className="eyebrow text-[var(--amber)]">SEC EDGAR Schedule</p>
          <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
            Upcoming SEC 10-K &amp; 10-Q Filings Calendar
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
            Projected quarterly and annual filing windows over the next {WINDOW_DAYS} days based on each company&apos;s verified 91-day SEC EDGAR reporting cadence, paired with True Free Cash Flow margin and priced-in 10-year revenue growth.
          </p>
        </header>

        <section className="mt-6 grid grid-cols-3 gap-3 sm:max-w-lg">
          <div className="card p-3.5">
            <div className="text-2xs text-[var(--text-muted)]">Next 7 days</div>
            <div className="font-mono-num mt-1 text-lg font-semibold text-[var(--amber)]">
              {imminentCount}
            </div>
          </div>
          <div className="card p-3.5">
            <div className="text-2xs text-[var(--text-muted)]">Next 14 days</div>
            <div className="font-mono-num mt-1 text-lg font-semibold text-[var(--text-primary)]">
              {twoWeekCount}
            </div>
          </div>
          <div className="card p-3.5">
            <div className="text-2xs text-[var(--text-muted)]">Next {WINDOW_DAYS} days</div>
            <div className="font-mono-num mt-1 text-lg font-semibold text-[var(--text-primary)]">
              {upcoming.length}
            </div>
          </div>
        </section>

        <UpcomingFilingsPanel
          items={upcoming}
          watchlistOnly={false}
          windowDays={WINDOW_DAYS}
        />

        <div className="mt-8 flex flex-wrap items-center gap-4 text-xs text-[var(--text-muted)]">
          <Link prefetch={false} href="/feed" className="text-[var(--amber)] hover:underline">
            Live Filing Diffs &amp; Insider Feed →
          </Link>
          <Link prefetch={false} href="/rankings" className="hover:text-[var(--text-primary)]">
            Live Fundamental Rankings
          </Link>
          <Link prefetch={false} href="/reverse-dcf-calculator" className="hover:text-[var(--text-primary)]">
            Reverse DCF Calculator
          </Link>
          <Link prefetch={false} href="/" className="hover:text-[var(--text-primary)]">
            Full stock screener
          </Link>
        </div>

        <RssFeedBanner />

        <SiteFooter />
      </main>
    </div>
  );
}
