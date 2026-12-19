import type { Metadata } from "next";
import Link from "next/link";
import { RssFeedBanner } from "@/components/RssFeedBanner";
import { SiteFooter } from "@/components/SiteFooter";
import { TopNav } from "@/components/TopNav";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

const title = "What 10-year revenue growth is actually priced into Big Tech right now?";
const description =
  "Reverse DCF implied 10-year annual revenue growth and True Free Cash Flow margins across NVIDIA, Microsoft, Meta, Apple, and Alphabet using December 18, 2026 closes.";
const canonical = `${SITE_URL}/research/big-tech-reverse-dcf`;
const published = "2026-12-19";

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical },
  openGraph: {
    type: "article",
    title,
    description,
    url: canonical,
    publishedTime: published,
  },
  twitter: { card: "summary_large_image", title, description },
};

const observations = [
  {
    ticker: "NVDA",
    name: "NVIDIA",
    marketCap: "$3.39T",
    revenue: "$361.8B",
    trueFcfMargin: "39.0%",
    trueFcfMarginNum: 39.0,
    sbcPct: "2.1%",
    shareChange: "-0.8%/yr",
    impliedGrowth: "4.2%/yr",
    impliedGrowthNum: 4.2,
  },
  {
    ticker: "MSFT",
    name: "Microsoft",
    marketCap: "$3.36T",
    revenue: "$346.4B",
    trueFcfMargin: "13.7%",
    trueFcfMarginNum: 13.7,
    sbcPct: "3.6%",
    shareChange: "-0.3%/yr",
    impliedGrowth: "10.5%/yr",
    impliedGrowthNum: 10.5,
  },
  {
    ticker: "META",
    name: "Meta Platforms",
    marketCap: "$1.83T",
    revenue: "$241.6B",
    trueFcfMargin: "0.7%",
    trueFcfMarginNum: 0.7,
    sbcPct: "11.2%",
    shareChange: "-2.6%/yr",
    impliedGrowth: "12.7%/yr",
    impliedGrowthNum: 12.7,
  },
  {
    ticker: "AAPL",
    name: "Apple",
    marketCap: "$4.91T",
    revenue: "$478.8B",
    trueFcfMargin: "25.5%",
    trueFcfMarginNum: 25.5,
    sbcPct: "2.9%",
    shareChange: "-2.6%/yr",
    impliedGrowth: "13.1%/yr",
    impliedGrowthNum: 13.1,
  },
  {
    ticker: "GOOGL",
    name: "Alphabet",
    marketCap: "$3.47T",
    revenue: "$471.1B",
    trueFcfMargin: "-2.3%",
    trueFcfMarginNum: -2.3,
    sbcPct: "6.5%",
    shareChange: "-2.0%/yr",
    impliedGrowth: "14.8%/yr",
    impliedGrowthNum: 14.8,
  },
];

const researchLink =
  "font-medium text-[var(--amber)] underline decoration-[var(--amber-border)] underline-offset-4 hover:decoration-current";

const structuredData = {
  "@context": "https://schema.org",
  "@graph": [
    buildBreadcrumbJsonLd([
      { name: "Amber", path: "/" },
      { name: "Research", path: "/research" },
      { name: "Big Tech Reverse DCF", path: "/research/big-tech-reverse-dcf" },
    ]),
    {
      "@type": "Article",
      headline: title,
      description,
      datePublished: published,
      dateModified: published,
      mainEntityOfPage: canonical,
      author: { "@type": "Organization", name: "Amber", url: SITE_URL },
      publisher: { "@type": "Organization", name: "Amber", url: SITE_URL },
    },
  ],
};

export default function BigTechReverseDcfStory() {
  const maxGrowth = 16;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text-primary)]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
      />
      <TopNav activeRoute="index" />
      <main className="mx-auto max-w-5xl px-4 pb-14 pt-10 sm:px-8 sm:pt-16">
        <article>
          <header className="max-w-3xl">
            <h1 className="text-3xl font-semibold leading-[1.08] tracking-[-0.045em] sm:text-5xl">
              {title}
            </h1>
            <p className="mt-4 text-sm text-[var(--text-muted)]">
              Amber Research on <time dateTime={published}>December 19, 2026</time>
            </p>
            <p className="mt-6 max-w-[65ch] leading-7 text-[var(--text-secondary)]">
              Using December 18, 2026 closing prices and trailing twelve-month SEC EDGAR filings, Amber&apos;s Reverse DCF solves for the 10-year annual revenue growth rate required to justify each company&apos;s current valuation. The spread across the five largest US technology companies runs from{" "}
              <strong className="text-[var(--text-primary)]">4.2%/yr at NVIDIA</strong> to{" "}
              <strong className="text-[var(--text-primary)]">14.8%/yr at Alphabet</strong>.{" "}
              <Link prefetch={false} className={researchLink} href="/compare/NVDA-vs-MSFT-vs-AAPL-vs-GOOGL-vs-META">
                Side-by-side comparison
              </Link>
            </p>
          </header>

          <figure className="mt-9 max-w-3xl card p-5">
            <div className="text-xs font-medium text-[var(--text-primary)]">
              Priced-in 10-year annual revenue growth (Reverse DCF)
            </div>
            <svg
              viewBox="0 0 640 220"
              role="img"
              aria-label="Horizontal bar chart showing Reverse DCF implied 10-year annual revenue growth: NVIDIA 4.2%, Microsoft 10.5%, Meta Platforms 12.7%, Apple 13.1%, and Alphabet 14.8%."
              className="mt-4 w-full h-auto"
            >
              {[0, 4, 8, 12, 16].map((tick) => {
                const x = 132 + (tick / maxGrowth) * 428;
                return (
                  <g key={tick}>
                    <line
                      x1={x}
                      y1={10}
                      x2={x}
                      y2={184}
                      stroke="var(--border)"
                      strokeDasharray={tick === 0 ? undefined : "3 3"}
                    />
                    <text
                      x={x}
                      y={204}
                      textAnchor="middle"
                      fill="var(--text-muted)"
                      fontSize="11"
                      fontFamily="var(--font-mono)"
                    >
                      {tick}%
                    </text>
                  </g>
                );
              })}
              {observations.map((row, idx) => {
                const y = 20 + idx * 32;
                const barWidth = Math.max(4, (row.impliedGrowthNum / maxGrowth) * 428);
                return (
                  <g key={row.ticker}>
                    <text
                      x={120}
                      y={y + 15}
                      textAnchor="end"
                      fill="var(--text-primary)"
                      fontSize="12"
                      fontWeight="500"
                    >
                      {row.name}
                    </text>
                    <rect
                      x={132}
                      y={y}
                      width={barWidth}
                      height={22}
                      rx={4}
                      fill={row.ticker === "NVDA" ? "var(--positive)" : "var(--amber)"}
                      fillOpacity={0.85}
                    />
                    <text
                      x={132 + barWidth + 8}
                      y={y + 15}
                      fill="var(--text-primary)"
                      fontSize="12"
                      fontWeight="600"
                      fontFamily="var(--font-mono)"
                    >
                      {row.impliedGrowth}
                    </text>
                  </g>
                );
              })}
            </svg>
            <figcaption className="mt-2 text-xs text-[var(--text-muted)]">
              December 18, 2026 closes and latest SEC EDGAR trailing twelve-month filings via Amber.
            </figcaption>
          </figure>

          <div className="mt-8">
            <table aria-label="Big Tech Reverse DCF comparison" className="w-full border-collapse text-sm tabular-nums">
              <thead className="text-[var(--text-secondary)]">
                <tr className="border-y border-[var(--border)]">
                  <th scope="col" className="py-3 pr-2 text-left font-medium">Company</th>
                  <th scope="col" className="hidden px-2 py-3 text-right font-medium sm:table-cell">Market cap</th>
                  <th scope="col" className="hidden px-2 py-3 text-right font-medium md:table-cell">Trailing revenue</th>
                  <th scope="col" className="px-1 py-3 text-right font-medium sm:px-2">True FCF margin</th>
                  <th scope="col" className="hidden px-2 py-3 text-right font-medium sm:table-cell">SBC / rev</th>
                  <th scope="col" className="hidden px-2 py-3 text-right font-medium md:table-cell">4Y share change</th>
                  <th scope="col" className="px-1 py-3 text-right font-medium sm:px-2">Priced-in 10Y growth</th>
                </tr>
              </thead>
              <tbody>
                {observations.map((row) => (
                  <tr key={row.ticker} className="border-b border-[var(--border)]">
                    <th scope="row" className="py-3 pr-2 text-left font-medium">
                      <Link prefetch={false} className={researchLink} href={`/t/${row.ticker}/valuation`}>
                        {row.name}
                      </Link>{" "}
                      <span className="text-xs font-normal text-[var(--text-muted)]">{row.ticker}</span>
                      <span className="mt-1 block text-xs font-normal leading-snug text-[var(--text-muted)] sm:hidden">
                        {row.marketCap} cap, {row.sbcPct} SBC/rev
                      </span>
                    </th>
                    <td className="hidden px-2 py-3 text-right sm:table-cell">{row.marketCap}</td>
                    <td className="hidden px-2 py-3 text-right md:table-cell">{row.revenue}</td>
                    <td className="px-1 py-3 text-right sm:px-2">{row.trueFcfMargin}</td>
                    <td className="hidden px-2 py-3 text-right sm:table-cell">{row.sbcPct}</td>
                    <td className="hidden px-2 py-3 text-right md:table-cell">{row.shareChange}</td>
                    <td className="px-1 py-3 text-right font-semibold sm:px-2">{row.impliedGrowth}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-9 max-w-[65ch] space-y-5 leading-7 text-[var(--text-secondary)]">
            <p>
              Two things stand out when cash flow is adjusted for stock-based compensation and heavy AI infrastructure capital spending.
            </p>
            <p>
              <strong className="text-[var(--text-primary)]">Expectations do not line up with recent cash conversion.</strong>{" "}
              NVIDIA carries the highest True FCF margin in the group (39.0%) and the lowest implied 10-year revenue growth bar (4.2%/yr). Apple trades at a $4.91T market cap that implies 13.1%/yr revenue growth over the next decade despite already generating $478.8B in annual sales.
            </p>
            <p>
              <strong className="text-[var(--text-primary)]">Capital spending and stock comp have compressed trailing True FCF at Alphabet and Meta.</strong>{" "}
              Both companies continue shrinking diluted share counts through buybacks (-2.0%/yr at Alphabet, -2.6%/yr at Meta), yet trailing True FCF margin sits at -2.3% for Alphabet and 0.7% for Meta once capex and SBC are deducted.
            </p>
            <h2 className="pt-3 text-xl font-semibold tracking-tight text-[var(--text-primary)]">
              How we measured it
            </h2>
            <p>
              Data was pulled from Amber on December 19, 2026 using December 18, 2026 closes and each issuer&apos;s latest SEC 10-K or 10-Q filing. True FCF is operating cash flow minus capital expenditures minus stock-based compensation. Reverse DCF implied growth depends on the assumed steady-state operating margin and discount rate, which you can adjust directly on each company&apos;s valuation page or in the{" "}
              <Link prefetch={false} className={researchLink} href="/reverse-dcf-calculator">
                Reverse DCF calculator
              </Link>.
            </p>
            <p>
              <Link prefetch={false} className={researchLink} href="/compare/NVDA-vs-MSFT-vs-AAPL-vs-GOOGL-vs-META">
                Open live comparison of NVDA, MSFT, AAPL, GOOGL, and META
              </Link>
            </p>
          </div>
        </article>
        <RssFeedBanner />
        <SiteFooter />
      </main>
    </div>
  );
}
