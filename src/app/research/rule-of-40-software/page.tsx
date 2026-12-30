import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { getFundamentalsIndex } from "@/data/repository";
import { TopNav } from "@/components/TopNav";
import { SiteFooter } from "@/components/SiteFooter";
import { CopyMarkdownButton } from "@/components/CopyMarkdownButton";
import { formatCurrencyCompact, formatPct } from "@/lib/finance";
import { SITE_URL } from "@/lib/site";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export const revalidate = 604800;

const title = "Rule of 40 After Stock-Based Compensation (Cloud & Software)";
const description =
  "Live SEC EDGAR comparison of headline Rule of 40 versus SBC-adjusted True Rule of 40 across the largest US Cloud and Software companies.";
const canonicalUrl = `${SITE_URL}/research/rule-of-40-software`;

export const metadata: Metadata = {
  title: { absolute: `${title} | Amber` },
  description,
  alternates: { canonical: canonicalUrl },
  openGraph: {
    type: "article",
    title,
    description,
    url: canonicalUrl,
  },
  twitter: { card: "summary_large_image", title, description },
};

interface RuleOf40Row {
  ticker: string;
  name: string;
  marketCap: number;
  revenueCagr: number;
  reportedFcfMargin: number;
  sbcPctRevenue: number;
  trueFcfMargin: number;
  headlineRuleOf40: number;
  trueRuleOf40: number;
  netDilutionCagr: number | null;
}

export default async function RuleOf40SoftwareResearchPage() {
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });

  const rows: RuleOf40Row[] = entries
    .filter(
      (e) =>
        e.sector === "Cloud & Software" &&
        !e.scenarioBasis.equityLensOnly &&
        e.revenue >= 500 &&
        typeof e.revenueCagr === "number" &&
        Number.isFinite(e.revenueCagr) &&
        Number.isFinite(e.trueFcfMargin) &&
        Number.isFinite(e.sbcPctRevenue)
    )
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, 15)
    .map((e) => {
      const reportedFcfMargin = e.trueFcfMargin + e.sbcPctRevenue;
      const headlineRuleOf40 = e.revenueCagr! + reportedFcfMargin;
      const trueRuleOf40 = e.revenueCagr! + e.trueFcfMargin;
      return {
        ticker: e.ticker,
        name: e.name,
        marketCap: e.marketCap,
        revenueCagr: e.revenueCagr!,
        reportedFcfMargin,
        sbcPctRevenue: e.sbcPctRevenue,
        trueFcfMargin: e.trueFcfMargin,
        headlineRuleOf40,
        trueRuleOf40,
        netDilutionCagr: e.netDilutionCagr,
      };
    });

  const headlinePassCount = rows.filter((r) => r.headlineRuleOf40 >= 40).length;
  const truePassCount = rows.filter((r) => r.trueRuleOf40 >= 40).length;
  const droppedBelowForty = rows.filter((r) => r.headlineRuleOf40 >= 40 && r.trueRuleOf40 < 40);
  const avgSbcDrag =
    rows.length > 0
      ? rows.reduce((sum, r) => sum + r.sbcPctRevenue, 0) / rows.length
      : 0;

  // Precision SVG dumbbell chart bounds
  const chartRows = rows.slice(0, 12);
  const allScores = chartRows.flatMap((r) => [r.headlineRuleOf40, r.trueRuleOf40]);
  const rawMin = allScores.length > 0 ? Math.min(0, ...allScores) : 0;
  const rawMax = allScores.length > 0 ? Math.max(60, ...allScores) : 80;
  const minX = Math.floor(rawMin / 10) * 10;
  const maxX = Math.ceil(rawMax / 10) * 10;

  const width = 640;
  const padL = 62;
  const padR = 46;
  const padT = 26;
  const padB = 34;
  const rowH = 26;
  const height = padT + padB + Math.max(chartRows.length, 1) * rowH;
  const plotW = width - padL - padR;
  const sx = (val: number) =>
    padL + ((val - minX) / Math.max(maxX - minX, 1)) * plotW;

  const ticks: number[] = [];
  const step = maxX - minX > 100 ? 25 : 20;
  for (let t = Math.ceil(minX / step) * step; t <= maxX; t += step) {
    ticks.push(t);
  }
  if (!ticks.includes(40) && 40 >= minX && 40 <= maxX) ticks.push(40);
  ticks.sort((a, b) => a - b);

  const tableMarkdown = [
    "### Largest US Cloud & Software Companies: Headline vs. True Rule of 40 (SEC EDGAR)",
    "",
    "| Company | Market Cap | Rev CAGR | Headline FCF % | SBC % Rev | True FCF % | Headline R40 | True R40 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(
      (r) =>
        `| [${r.ticker}](${SITE_URL}/t/${r.ticker}) (${r.name}) | ${formatCurrencyCompact(r.marketCap)} | ${formatPct(r.revenueCagr)} | ${formatPct(r.reportedFcfMargin)} | ${formatPct(r.sbcPctRevenue)} | ${formatPct(r.trueFcfMargin)} | ${r.headlineRuleOf40.toFixed(1)} | ${r.trueRuleOf40.toFixed(1)} |`
    ),
    "",
    `Source: [Amber Rule of 40 Research](${canonicalUrl}) from SEC EDGAR filings`,
  ].join("\n");

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd([
        { name: "Amber", path: "/" },
        { name: "Research", path: "/research" },
        { name: "Rule of 40 After SBC", path: "/research/rule-of-40-software" },
      ]),
      {
        "@type": "Article",
        headline: title,
        description,
        mainEntityOfPage: canonicalUrl,
        author: { "@type": "Organization", name: "Amber", url: SITE_URL },
        publisher: { "@type": "Organization", name: "Amber", url: SITE_URL },
      },
      {
        "@type": "FAQPage",
        mainEntity: [
          {
            "@type": "Question",
            name: "How does stock-based compensation affect the Rule of 40?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Standard Free Cash Flow adds back stock-based compensation as a non-cash expense, inflating the margin half of the Rule of 40. Deducting SBC to compute True Free Cash Flow reduces a company's Rule of 40 score by its SBC as a percentage of revenue.",
            },
          },
          {
            "@type": "Question",
            name: "How does Amber calculate True Rule of 40?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Amber adds trailing multi-year revenue CAGR to True Free Cash Flow margin, where True Free Cash Flow equals operating cash flow minus capital expenditures and stock-based compensation from SEC EDGAR filings.",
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
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <TopNav activeRoute="index" />
      <main className="mx-auto max-w-4xl px-4 pb-16 pt-8 sm:px-6">
        <div className="mb-4">
          <Link
            prefetch={false}
            href="/research"
            className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            All research
          </Link>
        </div>

        <article>
          <header>
            <p className="text-xs font-medium text-[var(--amber)]">
              Updated nightly from SEC EDGAR
            </p>
            <h1 className="mt-2 text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
              {title}
            </h1>
            <p className="mt-3 max-w-2xl text-sm leading-relaxed text-[var(--text-secondary)]">
              Among the {rows.length} largest US Cloud and Software companies with at least $500M in revenue,{" "}
              <strong className="text-[var(--text-primary)]">
                {headlinePassCount} of {rows.length}
              </strong>{" "}
              clear the Rule of 40 on headline Free Cash Flow. Once stock-based compensation is deducted (an average drag of{" "}
              <strong className="text-[var(--text-primary)]">
                {avgSbcDrag.toFixed(1)} percentage points
              </strong>
              ), only{" "}
              <strong className="text-[var(--text-primary)]">
                {truePassCount} of {rows.length}
              </strong>{" "}
              still clear 40.
            </p>
          </header>

          {chartRows.length > 0 && (
            <figure className="card mt-8 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-medium text-[var(--text-primary)]">
                  Headline Rule of 40 vs. True Rule of 40 after SBC
                </span>
                <span className="flex items-center gap-4 text-[var(--text-muted)]">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block h-2.5 w-2.5 rounded-full border border-[var(--text-muted)] bg-transparent" />
                    Headline FCF
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block h-2.5 w-2.5 rounded-full bg-[var(--amber)]" />
                    True FCF (after SBC)
                  </span>
                </span>
              </div>

              <svg
                viewBox={`0 0 ${width} ${height}`}
                role="img"
                aria-label="Horizontal dumbbell chart comparing Headline Rule of 40 against SBC-adjusted True Rule of 40 for the largest Cloud and Software companies, with a vertical reference line at 40."
                className="mt-4 h-auto w-full"
              >
                {/* 40 benchmark reference line */}
                {40 >= minX && 40 <= maxX && (
                  <>
                    <line
                      x1={sx(40)}
                      y1={padT - 6}
                      x2={sx(40)}
                      y2={height - padB}
                      stroke="var(--amber-border)"
                      strokeDasharray="4 4"
                    />
                    <text
                      x={sx(40)}
                      y={padT - 10}
                      textAnchor="middle"
                      fill="var(--amber)"
                      fontSize="10"
                      fontFamily="var(--font-mono)"
                    >
                      40
                    </text>
                  </>
                )}

                {/* X-axis baseline & ticks */}
                <line
                  x1={padL}
                  y1={height - padB}
                  x2={width - padR}
                  y2={height - padB}
                  stroke="var(--border)"
                />
                {ticks.map((tick) => (
                  <g key={tick}>
                    <line
                      x1={sx(tick)}
                      y1={height - padB}
                      x2={sx(tick)}
                      y2={height - padB + 4}
                      stroke="var(--border)"
                    />
                    <text
                      x={sx(tick)}
                      y={height - padB + 16}
                      textAnchor="middle"
                      fill="var(--text-muted)"
                      fontSize="10"
                      fontFamily="var(--font-mono)"
                    >
                      {tick}
                    </text>
                  </g>
                ))}

                {/* Rows */}
                {chartRows.map((row, idx) => {
                  const y = padT + idx * rowH + rowH / 2;
                  const xHead = sx(row.headlineRuleOf40);
                  const xTrue = sx(row.trueRuleOf40);
                  const dropped = row.headlineRuleOf40 >= 40 && row.trueRuleOf40 < 40;
                  return (
                    <g key={row.ticker}>
                      <text
                        x={padL - 8}
                        y={y + 3.5}
                        textAnchor="end"
                        fill="var(--text-primary)"
                        fontSize="11"
                        fontFamily="var(--font-mono)"
                        fontWeight="600"
                      >
                        {row.ticker}
                      </text>
                      <line
                        x1={Math.min(xTrue, xHead)}
                        y1={y}
                        x2={Math.max(xTrue, xHead)}
                        y2={y}
                        stroke={dropped ? "var(--amber)" : "var(--border-strong, var(--border))"}
                        strokeWidth={dropped ? 2 : 1.5}
                      />
                      <circle
                        cx={xHead}
                        cy={y}
                        r={3.5}
                        fill="var(--surface)"
                        stroke="var(--text-muted)"
                        strokeWidth={1.5}
                      />
                      <circle
                        cx={xTrue}
                        cy={y}
                        r={4}
                        fill="var(--amber)"
                      />
                      <text
                        x={Math.max(xHead, xTrue) + 8}
                        y={y + 3.5}
                        fill="var(--text-muted)"
                        fontSize="10"
                        fontFamily="var(--font-mono)"
                      >
                        {row.trueRuleOf40.toFixed(0)}
                      </text>
                    </g>
                  );
                })}
              </svg>
              <figcaption className="mt-2 text-xs text-[var(--text-muted)]">
                Each line shows how far a company&apos;s Rule of 40 score drops when stock-based compensation is deducted from Free Cash Flow. Highlighted bars crossed from 40 or above on headline FCF to below 40 on True FCF.
              </figcaption>
            </figure>
          )}

          <section className="mt-8 space-y-4 text-sm leading-relaxed text-[var(--text-secondary)]">
            <h2 className="text-lg font-semibold text-[var(--text-primary)]">
              Why headline Rule of 40 flatters heavy stock-comp issuers
            </h2>
            <p>
              The standard Rule of 40 sums annual revenue growth and Free Cash Flow margin. Because US GAAP cash flow statements add stock-based compensation back to operating cash flow, a software business paying 15% to 25% of revenue in equity grants reports a much higher FCF margin than an identical business paying engineers in cash.
            </p>
            <p>
              Amber&apos;s True Rule of 40 replaces headline FCF margin with{" "}
              <Link
                prefetch={false}
                href="/research/true-free-cash-flow"
                className="text-[var(--amber)] hover:underline"
              >
                True Free Cash Flow margin
              </Link>{" "}
              (operating cash flow minus capital spending and stock-based compensation).
              {droppedBelowForty.length > 0 && (
                <>
                  {" "}In this cohort,{" "}
                  <strong className="text-[var(--text-primary)]">
                    {droppedBelowForty.map((r) => r.ticker).join(", ")}
                  </strong>{" "}
                  clear 40 on headline cash flow but fall below 40 once stock compensation is counted as an economic cost.
                </>
              )}
            </p>
          </section>

          <section className="mt-8">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg font-semibold text-[var(--text-primary)]">
                Live SEC EDGAR breakdown
              </h2>
              <CopyMarkdownButton markdown={tableMarkdown} />
            </div>

            <div className="card mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border)] text-[var(--text-muted)]">
                    <th className="px-4 py-3 font-medium">Company</th>
                    <th className="px-3 py-3 text-right font-medium">Mkt cap</th>
                    <th className="px-3 py-3 text-right font-medium">Rev CAGR</th>
                    <th className="px-3 py-3 text-right font-medium">Headline FCF</th>
                    <th className="px-3 py-3 text-right font-medium">SBC % rev</th>
                    <th className="px-3 py-3 text-right font-medium">True FCF</th>
                    <th className="px-3 py-3 text-right font-medium">Headline R40</th>
                    <th className="px-4 py-3 text-right font-medium">True R40</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)] tabular-nums">
                  {rows.map((row) => (
                    <tr key={row.ticker} className="hover:bg-[var(--surface-hover)]">
                      <td className="px-4 py-3">
                        <Link
                          prefetch={false}
                          href={`/t/${row.ticker}`}
                          className="font-mono font-semibold text-[var(--text-primary)] hover:text-[var(--amber)]"
                        >
                          {row.ticker}
                        </Link>
                        <span className="ml-2 text-[var(--text-muted)]">
                          {row.name}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-[var(--text-secondary)]">
                        {formatCurrencyCompact(row.marketCap)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-[var(--text-secondary)]">
                        {formatPct(row.revenueCagr)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-[var(--text-secondary)]">
                        {formatPct(row.reportedFcfMargin)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-[var(--text-muted)]">
                        {formatPct(row.sbcPctRevenue)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-[var(--text-secondary)]">
                        {formatPct(row.trueFcfMargin)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-[var(--text-muted)]">
                        {row.headlineRuleOf40.toFixed(1)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono font-semibold text-[var(--text-primary)]">
                        <Link
                          prefetch={false}
                          href={`/rule-of-40-calculator?ticker=${row.ticker}`}
                          className={
                            row.trueRuleOf40 >= 40
                              ? "text-[var(--amber)] hover:underline"
                              : "hover:text-[var(--amber)] hover:underline"
                          }
                        >
                          {row.trueRuleOf40.toFixed(1)}
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-3 text-xs text-[var(--text-muted)]">
              Figures use trailing SEC EDGAR financials and multi-year revenue CAGR, matching Amber&apos;s Rule of 40 lens and ranking. Select any True R40 score to open that company in the interactive calculator.
            </p>
          </section>

          <div className="mt-8 flex flex-wrap items-center gap-4 text-xs">
            <Link
              prefetch={false}
              href="/rule-of-40-calculator"
              className="font-medium text-[var(--amber)] hover:underline"
            >
              Open Rule of 40 Calculator →
            </Link>
            <Link
              prefetch={false}
              href="/rankings/highest-rule-of-40"
              className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              Highest Rule of 40 ranking
            </Link>
            <Link
              prefetch={false}
              href="/lenses/rule-of-40"
              className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              Rule of 40 screener lens
            </Link>
          </div>
        </article>

        <SiteFooter />
      </main>
    </div>
  );
}
