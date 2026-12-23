import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { RssFeedBanner } from "@/components/RssFeedBanner";
import { SITE_URL } from "@/lib/site";

export const metadata: Metadata = {
  title: "Amber Research",
  description:
    "Data-backed stock market research built directly from SEC EDGAR filings: stock-based compensation, share buybacks, and True Free Cash Flow.",
  alternates: { canonical: `${SITE_URL}/research` },
  openGraph: {
    title: "Amber Research",
    description:
      "Data-backed stock market research built directly from SEC EDGAR filings.",
    url: `${SITE_URL}/research`,
  },
};

const stories = [
  {
    href: "/research/weekly",
    date: "Updated weekly",
    isoDate: "2026-12-18",
    title: "Weekly SEC Filings & Open-Market Insider Buys Archive",
    summary:
      "Automated weekly recaps of high-materiality 10-K/10-Q disclosure changes and executive Form 4 stock purchases across tracked US companies.",
    relatedHref: "/feed",
    relatedLabel: "Live signal feed",
  },
  {
    href: "/research/true-free-cash-flow",
    date: "Updated nightly",
    isoDate: "2026-12-17",
    title: "What is True Free Cash Flow (FCF minus Stock-Based Compensation)?",
    summary:
      "Formula, rationale, and live SEC EDGAR examples showing how deducting stock-based compensation changes headline Free Cash Flow.",
    relatedHref: "/rankings/highest-true-fcf-margin",
    relatedLabel: "Live True FCF ranking",
  },
  {
    href: "/research/reverse-dcf",
    date: "Updated nightly",
    isoDate: "2026-12-18",
    title: "How Reverse DCF Works (With Live Mega-Cap Examples)",
    summary:
      "Solve backward from today's Enterprise Value for the 10-year revenue growth rate already priced into major US companies.",
    relatedHref: "/reverse-dcf-calculator",
    relatedLabel: "Reverse DCF calculator",
  },
  {
    href: "/research/sbc-dilution",
    date: "Updated nightly",
    isoDate: "2026-12-18",
    title: "Stock-Based Compensation Dilution Explained (With Live SEC Data)",
    summary:
      "Measure 4-year net diluted share trends against buybacks to separate true share shrinkers from heavy diluters.",
    relatedHref: "/sbc-dilution-calculator",
    relatedLabel: "SBC dilution calculator",
  },
  {
    href: "/research/bank-valuation-rotce",
    date: "Updated nightly",
    isoDate: "2026-12-18",
    title: "Tangible Book Value (P/TBV) and ROTCE for Bank Stocks",
    summary:
      "Why Free Cash Flow breaks down for banks and insurers, and how to compare P/TBV against ROTCE using SEC filings.",
    relatedHref: "/rankings/cheapest-banks-by-ptbv",
    relatedLabel: "Bank P/TBV ranking",
  },
  {
    href: "/research/reit-ffo-valuation",
    date: "Updated nightly",
    isoDate: "2026-12-18",
    title: "FFO vs. Free Cash Flow for REITs (With Live SEC Data)",
    summary:
      "Why real estate depreciation distorts GAAP earnings and how Amber evaluates REITs on Price to Funds From Operations (P/FFO).",
    relatedHref: "/rankings/cheapest-reits-by-pffo",
    relatedLabel: "REIT P/FFO ranking",
  },
  {
    href: "/research/rule-of-40-software",
    date: "Updated nightly",
    isoDate: "2026-12-23",
    title: "Rule of 40 After Stock-Based Compensation (Cloud & Software)",
    summary:
      "Live SEC EDGAR comparison showing how many major Cloud and Software companies still clear the Rule of 40 once stock compensation is deducted from Free Cash Flow.",
    relatedHref: "/rule-of-40-calculator",
    relatedLabel: "Rule of 40 calculator",
  },
  {
    href: "/research/big-tech-reverse-dcf",
    date: "December 19, 2026",
    isoDate: "2026-12-19",
    title: "What 10-year revenue growth is actually priced into Big Tech right now?",
    summary:
      "Reverse DCF implied 10-year growth runs from 4.2%/yr at NVIDIA to 14.8%/yr at Alphabet once capex and stock-based compensation are deducted.",
    relatedHref: "/compare/NVDA-vs-MSFT-vs-AAPL-vs-GOOGL-vs-META",
    relatedLabel: "Live Big Tech comparison",
  },
  {
    href: "/research/semiconductors-2x2",
    date: "December 19, 2026",
    isoDate: "2026-12-19",
    title: "Semiconductors 2x2 map: True FCF margin vs. priced-in growth",
    summary:
      "Comparing True FCF margin, SBC burden, and priced-in 10-year revenue growth across 47 US-listed semiconductor companies.",
    relatedHref: "/sectors/semiconductors",
    relatedLabel: "Semiconductors hub",
  },
  {
    href: "/research/hidden-dilution",
    date: "November 27, 2026",
    isoDate: "2026-11-27",
    title: "What happens to free cash flow after stock comp at three software giants?",
    summary:
      "How stock-based compensation changes trailing free cash flow at CrowdStrike, Palo Alto Networks, and Palantir.",
    relatedHref: "/rankings/highest-stock-based-compensation",
    relatedLabel: "Live SBC ranking",
  },
  {
    href: "/research/buyback-cannibals",
    date: "November 27, 2026",
    isoDate: "2026-11-27",
    title: "The buyback cannibals shrinking their share counts fastest",
    summary:
      "Which cash-generative US companies are actually retiring diluted shares over four years rather than merely offsetting stock grants.",
    relatedHref: "/rankings/biggest-share-buybacks",
    relatedLabel: "Live buyback ranking",
  },
];

export default function ResearchIndexPage() {
  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <TopNav activeRoute="index" />
      <main className="mx-auto max-w-5xl px-4 pb-16 pt-8 sm:px-6">
        <header className="max-w-2xl">
          <h1 className="text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
            Research
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
            Empirical notes from SEC EDGAR filings on cash flow quality, stock-based compensation, and capital allocation.
          </p>
        </header>

        <section className="mt-8 grid gap-4 sm:grid-cols-2">
          {stories.map((story) => (
            <article
              key={story.href}
              className="card flex flex-col justify-between p-5 transition-colors hover:border-[var(--amber-border)]"
            >
              <div>
                <time dateTime={story.isoDate} className="text-xs text-[var(--text-muted)]">
                  {story.date}
                </time>
                <h2 className="mt-2 text-base font-semibold leading-snug text-[var(--text-primary)]">
                  <Link prefetch={false} href={story.href} className="hover:text-[var(--amber)]">
                    {story.title}
                  </Link>
                </h2>
                <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                  {story.summary}
                </p>
              </div>
              <div className="mt-5 flex items-center justify-between gap-3 border-t border-[var(--border)] pt-3 text-xs">
                <Link prefetch={false}
                  href={story.href}
                  className="inline-flex items-center gap-1.5 font-medium text-[var(--amber)] hover:underline"
                >
                  Read note
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
                <Link prefetch={false}
                  href={story.relatedHref}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {story.relatedLabel}
                </Link>
              </div>
            </article>
          ))}
        </section>

        <div className="mt-8 flex flex-wrap items-center gap-4 text-xs text-[var(--text-muted)]">
          <Link prefetch={false} href="/rankings" className="text-[var(--amber)] hover:underline">
            Live Fundamental Rankings →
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
