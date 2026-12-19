import type { Metadata } from "next";
import Link from "next/link";
import { RssFeedBanner } from "@/components/RssFeedBanner";
import { SiteFooter } from "@/components/SiteFooter";
import { TopNav } from "@/components/TopNav";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

const title = "Semiconductors 2x2 map: True FCF margin vs. priced-in growth";
const description =
  "Plotting True Free Cash Flow margin against Reverse DCF priced-in 10-year revenue growth across the largest US-listed semiconductor companies using December 18, 2026 closes.";
const canonical = `${SITE_URL}/research/semiconductors-2x2`;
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
  { ticker: "NVDA", name: "NVIDIA", marketCap: "$3.39T", trueFcfMargin: "39.0%", marginNum: 39.0, sbcPct: "2.1%", shareChange: "-0.8%/yr", impliedGrowth: "4.2%/yr", growthNum: 4.2 },
  { ticker: "AVGO", name: "Broadcom", marketCap: "$1.87T", trueFcfMargin: "34.7%", marginNum: 34.7, sbcPct: "7.8%", shareChange: "+3.6%/yr", impliedGrowth: "13.8%/yr", growthNum: 13.8 },
  { ticker: "TSM", name: "TSMC", marketCap: "$1.84T", trueFcfMargin: "29.9%", marginNum: 29.9, sbcPct: "0.0%", shareChange: "0.0%/yr", impliedGrowth: "8.4%/yr", growthNum: 8.4 },
  { ticker: "MU", name: "Micron", marketCap: "$911.7B", trueFcfMargin: "48.9%", marginNum: 48.9, sbcPct: "0.8%", shareChange: "+0.5%/yr", impliedGrowth: "-7.1%/yr", growthNum: -7.1 },
  { ticker: "AMD", name: "AMD", marketCap: "$841.1B", trueFcfMargin: "11.1%", marginNum: 11.1, sbcPct: "4.4%", shareChange: "+7.4%/yr", impliedGrowth: "31.5%/yr", growthNum: 31.5 },
  { ticker: "ASML", name: "ASML", marketCap: "$552.9B", trueFcfMargin: "33.3%", marginNum: 33.3, sbcPct: "0.6%", shareChange: "-1.3%/yr", impliedGrowth: "13.6%/yr", growthNum: 13.6 },
  { ticker: "TXN", name: "Texas Instruments", marketCap: "$274.0B", trueFcfMargin: "33.3%", marginNum: 33.3, sbcPct: "2.0%", shareChange: "-0.6%/yr", impliedGrowth: "16.9%/yr", growthNum: 16.9 },
  { ticker: "AMAT", name: "Applied Materials", marketCap: "$258.4B", trueFcfMargin: "15.9%", marginNum: 15.9, sbcPct: "2.1%", shareChange: "-2.3%/yr", impliedGrowth: "13.4%/yr", growthNum: 13.4 },
  { ticker: "ARM", name: "Arm Holdings", marketCap: "$207.8B", trueFcfMargin: "-1.5%", marginNum: -1.5, sbcPct: "21.4%", shareChange: "+1.0%/yr", impliedGrowth: "47.2%/yr", growthNum: 47.2 },
  { ticker: "KLAC", name: "KLA", marketCap: "$199.2B", trueFcfMargin: "25.6%", marginNum: 25.6, sbcPct: "2.2%", shareChange: "-3.5%/yr", impliedGrowth: "14.7%/yr", growthNum: 14.7 },
];

const researchLink =
  "font-medium text-[var(--amber)] underline decoration-[var(--amber-border)] underline-offset-4 hover:decoration-current";

const structuredData = {
  "@context": "https://schema.org",
  "@graph": [
    buildBreadcrumbJsonLd([
      { name: "Amber", path: "/" },
      { name: "Research", path: "/research" },
      { name: "Semiconductors 2x2 Map", path: "/research/semiconductors-2x2" },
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

export default function Semiconductors2x2Story() {
  // Chart bounds: X = True FCF margin (-10% to 55%), Y = Priced-in 10Y growth (-15% to 55%)
  const minX = -10;
  const maxX = 55;
  const minY = -15;
  const maxY = 55;
  const padL = 56;
  const padR = 24;
  const padT = 20;
  const padB = 42;
  const width = 640;
  const height = 340;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const sx = (val: number) => padL + ((val - minX) / (maxX - minX)) * plotW;
  const sy = (val: number) => padT + plotH - ((val - minY) / (maxY - minY)) * plotH;

  const medianX = sx(15.9);
  const medianY = sy(14.7);

  const labelOffset: Record<string, [number, number]> = {
    AVGO: [8, -6],
    ASML: [-34, -8],
    TXN: [8, -6],
    KLAC: [8, 12],
    AMAT: [8, 12],
    ARM: [8, 4],
    AMD: [8, 4],
    NVDA: [8, 4],
    TSM: [8, 4],
    MU: [-28, -8],
  };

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
              Across the 47 semiconductor companies covered on Amber (December 18, 2026 closes), the sector median sits at a{" "}
              <strong className="text-[var(--text-primary)]">15.9% True FCF margin</strong>,{" "}
              <strong className="text-[var(--text-primary)]">2.4% SBC/revenue</strong>, +0.2%/yr 4-year diluted share change, and{" "}
              <strong className="text-[var(--text-primary)]">14.7%/yr priced-in 10-year revenue growth</strong>. Plotting True FCF margin against priced-in growth splits the sector into sharp contrasts.{" "}
              <Link prefetch={false} className={researchLink} href="/sectors/semiconductors">
                Interactive Semiconductors hub
              </Link>
            </p>
          </header>

          <figure className="mt-9 max-w-3xl card p-5">
            <div className="text-xs font-medium text-[var(--text-primary)]">
              Semiconductors 2x2: True FCF margin vs. priced-in 10-year revenue growth
            </div>
            <svg
              viewBox={`0 0 ${width} ${height}`}
              role="img"
              aria-label="Scatter plot of ten semiconductor companies comparing True FCF margin on the horizontal axis against Reverse DCF priced-in 10-year revenue growth on the vertical axis, with sector medians at 15.9% margin and 14.7% implied growth."
              className="mt-4 w-full h-auto"
            >
              {/* Plot frame */}
              <rect
                x={padL}
                y={padT}
                width={plotW}
                height={plotH}
                fill="none"
                stroke="var(--border)"
              />
              {/* Sector median crosshairs */}
              <line x1={medianX} y1={padT} x2={medianX} y2={padT + plotH} stroke="var(--amber-border)" strokeDasharray="4 4" />
              <line x1={padL} y1={medianY} x2={padL + plotW} y2={medianY} stroke="var(--amber-border)" strokeDasharray="4 4" />
              <text x={medianX + 4} y={padT + 12} fill="var(--text-muted)" fontSize="10" fontFamily="var(--font-mono)">
                Median margin 15.9%
              </text>
              <text x={padL + plotW - 4} y={medianY - 5} textAnchor="end" fill="var(--text-muted)" fontSize="10" fontFamily="var(--font-mono)">
                Median implied 14.7%
              </text>
              {/* X ticks */}
              {[0, 15, 30, 45].map((tick) => (
                <text
                  key={tick}
                  x={sx(tick)}
                  y={padT + plotH + 16}
                  textAnchor="middle"
                  fill="var(--text-muted)"
                  fontSize="10"
                  fontFamily="var(--font-mono)"
                >
                  {tick}%
                </text>
              ))}
              {/* Y ticks */}
              {[-10, 0, 15, 30, 45].map((tick) => (
                <text
                  key={tick}
                  x={padL - 8}
                  y={sy(tick) + 3}
                  textAnchor="end"
                  fill="var(--text-muted)"
                  fontSize="10"
                  fontFamily="var(--font-mono)"
                >
                  {tick}%
                </text>
              ))}
              <text x={padL + plotW / 2} y={height - 6} textAnchor="middle" fill="var(--text-secondary)" fontSize="11">
                True FCF margin (% of revenue)
              </text>
              <text
                x={14}
                y={padT + plotH / 2}
                textAnchor="middle"
                fill="var(--text-secondary)"
                fontSize="11"
                transform={`rotate(-90 14 ${padT + plotH / 2})`}
              >
                Priced-in 10Y growth (%/yr)
              </text>
              {/* Points */}
              {observations.map((row) => {
                const cx = sx(row.marginNum);
                const cy = sy(row.growthNum);
                const [dx, dy] = labelOffset[row.ticker] ?? [8, 4];
                const favorable = row.marginNum >= 15.9 && row.growthNum <= 14.7;
                return (
                  <g key={row.ticker}>
                    <circle
                      cx={cx}
                      cy={cy}
                      r={5}
                      fill={favorable ? "var(--positive)" : "var(--amber)"}
                      fillOpacity={0.9}
                    />
                    <text
                      x={cx + dx}
                      y={cy + dy}
                      fill="var(--text-primary)"
                      fontSize="11"
                      fontWeight="600"
                      fontFamily="var(--font-mono)"
                    >
                      {row.ticker}
                    </text>
                  </g>
                );
              })}
            </svg>
            <figcaption className="mt-2 text-xs text-[var(--text-muted)]">
              Green dots sit in the lower-right quadrant (above-median True FCF margin and at-or-below-median implied 10-year growth). December 18, 2026 closes via Amber.
            </figcaption>
          </figure>

          <div className="mt-8">
            <table aria-label="Semiconductors fundamental comparison" className="w-full border-collapse text-sm tabular-nums">
              <thead className="text-[var(--text-secondary)]">
                <tr className="border-y border-[var(--border)]">
                  <th scope="col" className="py-3 pr-2 text-left font-medium">Company</th>
                  <th scope="col" className="hidden px-2 py-3 text-right font-medium sm:table-cell">Market cap</th>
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
                      <Link prefetch={false} className={researchLink} href={`/t/${row.ticker}`}>
                        {row.name}
                      </Link>{" "}
                      <span className="text-xs font-normal text-[var(--text-muted)]">{row.ticker}</span>
                      <span className="mt-1 block text-xs font-normal leading-snug text-[var(--text-muted)] sm:hidden">
                        {row.marketCap} cap, {row.sbcPct} SBC/rev
                      </span>
                    </th>
                    <td className="hidden px-2 py-3 text-right sm:table-cell">{row.marketCap}</td>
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
            <p>Three patterns show up immediately on the 2x2 map:</p>
            <p>
              <strong className="text-[var(--text-primary)]">High cash conversion with modest implied growth bars.</strong>{" "}
              NVIDIA (39.0% True FCF margin, 4.2% implied growth), TSMC (29.9% margin, 8.4% implied), and Micron (48.9% margin, -7.1% implied) sit well above the sector cash-flow median while pricing in lower 10-year revenue growth than the 14.7% sector median. Cyclicality matters for memory, so trailing margins at peak demand should be checked against multi-year history.
            </p>
            <p>
              <strong className="text-[var(--text-primary)]">Equipment makers quietly shrinking share counts.</strong>{" "}
              KLA (-3.5%/yr), Lam Research (-2.8%/yr), and Applied Materials (-2.3%/yr) combine above-median cash margins with low SBC (1.5% to 2.2% of revenue) and consistent share retirement.
            </p>
            <p>
              <strong className="text-[var(--text-primary)]">High-bar, high-SBC outliers.</strong>{" "}
              Arm carries a 21.4% SBC/revenue load and -1.5% True FCF margin while pricing in 47.2%/yr 10-year revenue growth. AMD prices in 31.5%/yr growth on an 11.1% True FCF margin with +7.4%/yr 4-year share expansion.
            </p>
            <h2 className="pt-3 text-xl font-semibold tracking-tight text-[var(--text-primary)]">
              How we measured it
            </h2>
            <p>
              Data was pulled from{" "}
              <a className={researchLink} href={`${SITE_URL}/api/public/sectors/semiconductors?format=markdown`}>
                Amber&apos;s Semiconductors benchmark endpoint
              </a>{" "}
              on December 19, 2026 using December 18, 2026 closes. True FCF deducts both capex and stock-based compensation from operating cash flow.
            </p>
            <p>
              <Link prefetch={false} className={researchLink} href="/sectors/semiconductors">
                Explore the live interactive Semiconductors 2x2 hub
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
