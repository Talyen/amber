import type { Metadata } from "next";
import Link from "next/link";
import { cache } from "react";
import { topRanked } from "@/lib/top-ranked";
import { notFound } from "next/navigation";
import {
  getCompanySnapshot,
  getFundamentalsIndex,
  getInsiderTrades,
  getRelatedComparisonsForTicker,
  getTickerSectorContext,
} from "@/data/repository";
import { CompanyWorkspace } from "@/components/CompanyWorkspace";
import { CopyMarkdownButton } from "@/components/CopyMarkdownButton";
import { TickerAlertBanner } from "@/components/TickerAlertBanner";
import {
  computeCompanyValuation,
  formatCurrencyCompact, formatShareCount,
  formatAnnualRate, formatPct,
  isFinancialInstitution,
} from "@/lib/finance";
import { isFreshPriceDate } from "@/lib/market-price";
import { SITE_URL } from "@/lib/site";
import { formatReverseDcfGrowth } from "@/lib/reverse-dcf-display";
import { getValuationLookups } from "@/lib/official-valuation-reader";
import { sectorSlug } from "@/lib/agentic-data";
import { buildBreadcrumbJsonLd } from "@/lib/structured-data";

export type TickerWedgeView = "overview" | "sbc" | "valuation" | "filings";

const TOP_WEDGE_PREBUILD_LIMIT = 150;

/** Prebuild the top 150 issuers by market cap (matching sitemap.ts) so wedge pages start warm after deploy. */
export async function getTopWedgeStaticParams() {
  if (process.env.AMBER_BROWSER_FIXTURE_BUILD === "1") return [];
  const index = await getFundamentalsIndex();
  return [...index]
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, TOP_WEDGE_PREBUILD_LIMIT)
    .map((entry) => ({ ticker: entry.ticker }));
}

const getCompanyValuation = cache(computeCompanyValuation);
// Metadata and the page share the same published snapshot within a render.
const tickerValuation = cache(async (ticker: string, cik: string | number | null | undefined, omitValuationTag: boolean) =>
  (await getValuationLookups({ omitValuationTag })).company(ticker, cik)
);

const TAB_BY_WEDGE: Record<TickerWedgeView, "overview" | "fcf" | "dcf" | "diffs"> = {
  overview: "overview",
  sbc: "fcf",
  valuation: "dcf",
  filings: "diffs",
};

export async function buildTickerMetadata(
  ticker: string,
  view: TickerWedgeView
): Promise<Metadata> {
  const decoupleDaily = view === "sbc" || view === "filings";
  const company = await getCompanySnapshot(ticker, {
    includeExcerpts: view === "filings",
    omitGlobalCompaniesTag: decoupleDaily,
  });
  if (!company) {
    return { title: "Ticker Not Found" };
  }

  const { latest, netDilutionCagr, reverseDcf } = getCompanyValuation(company);
  const impliedGrowth = reverseDcf && reverseDcf.clamped !== "negative-ev"
    ? formatReverseDcfGrowth(reverseDcf.impliedRevenueCagrPct, reverseDcf.clamped) : null;
  const sectorNative = isFinancialInstitution(company);
  const path = view === "overview" ? `/t/${company.ticker}` : `/t/${company.ticker}/${view}`;
  const canonicalUrl = `${SITE_URL}${path}`;
  const filingYear = /^\d{4}/.test(company.lastFiling.date) ? company.lastFiling.date.slice(0, 4) : "";
  const reportYear = /^\d{4}/.test(company.lastFiling.periodEnd)
    ? company.lastFiling.periodEnd.slice(0, 4)
    : filingYear;
  const reportYearTag = reportYear ? ` (${reportYear})` : "";
  const filingYearTag = filingYear ? ` (${filingYear})` : "";

  let title: string;
  let description: string;
  if (view === "overview") {
    const { official: valuation } = await tickerValuation(company.ticker, company.cik, false);
    const stock = `${company.name} (${company.ticker})`;
    if (valuation.status === "valued") {
      title = `${stock} Stock Analysis & Fair Value`;
      description = `Compare ${company.ticker}’s stock price with Amber’s fair value estimate. Check the assumptions, track revenue and share count, and open the SEC filings.`;
    } else {
      title = `${stock} Stock Analysis & SEC Filings`;
      description = `Track ${company.ticker}’s revenue and share count, review insider trades and see what changed in SEC filings. See why a fair value estimate is unavailable.`;
    }
  } else if (view === "sbc") {
    title = `${company.ticker} Stock-Based Compensation${reportYearTag}, Dilution${sectorNative ? "" : " & True FCF"} | ${company.name}`;
    const sbc = `${company.name} (${company.ticker}) recorded ${formatCurrencyCompact(latest.sbc)} in stock-based compensation (${formatPct(latest.sbcPctRevenue)} of revenue${reportYear ? `, period ended ${company.lastFiling.periodEnd}` : ""})`;
    description = sectorNative
      ? `${sbc}${netDilutionCagr === null ? "" : `, with ${formatAnnualRate(netDilutionCagr)} 4Y share change`}.`
      : `${sbc}, reducing headline FCF to ${formatCurrencyCompact(latest.trueFcf)} True FCF (${formatPct(latest.trueFcfMargin)} margin)${netDilutionCagr === null ? "" : ` with ${formatAnnualRate(netDilutionCagr)} 4Y share change`}.`;
  } else if (view === "valuation") {
    title = `${company.ticker} ${reverseDcf ? "Reverse DCF & " : ""}5-Year Valuation Model | ${company.name}`;
    description = impliedGrowth
      ? `At $${company.price.toFixed(2)}, Reverse DCF implies ${impliedGrowth}/yr 10-year revenue growth for ${company.name}.`
      : company.lastFiling.type === "Annual"
        ? `Explore a 5-year valuation scenario for ${company.name} using USD-normalized global annual financials.`
        : `Explore a 5-year valuation scenario for ${company.name} using SEC ${company.lastFiling.type} filings.`;
  } else {
    title = company.lastFiling.type === "Annual"
      ? `${company.ticker}${filingYearTag} Financials & Coverage | ${company.name}`
      : `${company.ticker} SEC ${company.lastFiling.type !== "10-K" && company.lastFiling.type !== "10-Q" ? company.lastFiling.type : "10-K/10-Q"}${filingYearTag} Filing Changes & Insiders | ${company.name}`;
    description = company.lastFiling.type === "Annual"
      ? `View USD-normalized annual financials for ${company.name} (${company.ticker}) on ${company.exchange} (latest period ${company.lastFiling.date}).`
      : `Track ${company.name} (${company.ticker}) SEC ${company.lastFiling.type} prose diffs, Form 8-K material events, and Form 4 open-market insider purchases (latest filing ${company.lastFiling.date}).`;
  }

  return {
    title,
    description,
    alternates: {
      canonical: canonicalUrl,
      types: {
        "application/rss+xml": `${SITE_URL}/t/${company.ticker}/feed.xml`,
      },
    },
    openGraph: {
      title,
      description,
      url: canonicalUrl,
    },
  };
}

export async function renderTickerView(ticker: string, view: TickerWedgeView) {
  // SBC and filing-diff wedge routes change when a company files,
  // not on daily EOD price ticks; decoupling avoids nightly regeneration across all wedge pages.
  const decoupleDaily = view === "sbc" || view === "filings";
  const company = await getCompanySnapshot(ticker, {
    includeExcerpts: view === "filings",
    omitGlobalCompaniesTag: decoupleDaily,
  });
  if (!company) notFound();

  const [insiderTrades, sectorContext, relatedComparisons, valuation] = await Promise.all([
    getInsiderTrades(company.ticker),
    getTickerSectorContext(company.sector, { omitGlobalCompaniesTag: decoupleDaily }),
    view === "overview" ? getRelatedComparisonsForTicker(company.ticker) : Promise.resolve([]),
    tickerValuation(company.ticker, company.cik, decoupleDaily),
  ]);

  const sectorPath = sectorContext.peers.length ? `/sectors/${sectorSlug(company.sector)}` : null;
  const sectorBenchmark = sectorContext.benchmark;
  const sectorPeers = topRanked(
    sectorContext.peers.filter(c => c.ticker !== company.ticker), 5,
    (a, b) => Math.abs(a.marketCap - company.marketCap) - Math.abs(b.marketCap - company.marketCap),
  );

  const { latest, enterpriseValue, netDilutionCagr, reverseDcf } =
    getCompanyValuation(company);
  const impliedGrowth = reverseDcf && reverseDcf.clamped !== "negative-ev"
    ? formatReverseDcfGrowth(reverseDcf.impliedRevenueCagrPct, reverseDcf.clamped) : null;
  const sectorNative = isFinancialInstitution(company);
  const { operating: operatingPreview, official } = valuation;
  const latestFilingDiff = company.filingDiffs.find(
    (diff) => diff.accessionNumber === company.lastFiling.accessionNumber
  );

  const openMarketBuys = insiderTrades.filter((t) => t.transactionType === "Buy");
  const reportYear = /^\d{4}/.test(company.lastFiling.periodEnd)
    ? company.lastFiling.periodEnd.slice(0, 4)
    : company.lastFiling.date.slice(0, 4);
  const faqEntities: { "@type": "Question"; name: string; acceptedAnswer: { "@type": "Answer"; text: string } }[] = [];

  if (view === "sbc") {
    faqEntities.push({
      "@type": "Question",
      name: `How much stock-based compensation does ${company.ticker} pay${reportYear ? ` (${reportYear})` : ""}?`,
      acceptedAnswer: {
        "@type": "Answer",
        text: `${company.name} (${company.ticker}) recorded ${formatCurrencyCompact(latest.sbc)} in stock-based compensation (${formatPct(latest.sbcPctRevenue)} of revenue) as of its ${company.lastFiling.type} for the period ended ${company.lastFiling.periodEnd}.${sectorNative ? "" : ` Deducting SBC reduces headline Free Cash Flow to ${formatCurrencyCompact(latest.trueFcf)} in True Free Cash Flow (${formatPct(latest.trueFcfMargin)} margin).`}`,
      },
    });
    if (netDilutionCagr !== null) faqEntities.push({
      "@type": "Question",
      name: `Is ${company.ticker} diluting shareholders or shrinking its share count?`,
      acceptedAnswer: {
        "@type": "Answer",
        text: `Over the past 4 years, ${company.name}'s diluted share count changed at ${formatPct(netDilutionCagr, true)} per year based on SEC EDGAR filings.`,
      },
    });
  } else if (view === "valuation") {
    if (impliedGrowth) {
      faqEntities.push({
        "@type": "Question",
        name: `What growth rate is ${company.ticker} stock pricing in?`,
        acceptedAnswer: {
          "@type": "Answer",
          text: `At $${company.price.toFixed(2)} (${formatCurrencyCompact(enterpriseValue)} Enterprise Value), ${company.name} (${company.ticker}) is pricing in ${impliedGrowth} annual revenue growth over the next 10 years under baseline Reverse DCF assumptions.`,
        },
      });
    }
    if (official?.status === "valued") {
      faqEntities.push({
        "@type": "Question",
        name: `What is Amber's published 5-year valuation estimate for ${company.ticker}?`,
        acceptedAnswer: {
          "@type": "Answer",
          text: `Amber's published ${official.method} estimate for ${company.name} (${company.ticker}) is $${official.fairValue.toFixed(2)} per share as of ${official.valuationDate}.`,
        },
      });
    }
  } else if (view === "filings") {
    faqEntities.push({
      "@type": "Question",
      name: `What changed in ${company.ticker}'s latest SEC filing?`,
      acceptedAnswer: {
        "@type": "Answer",
        text: latestFilingDiff
          ? `${latestFilingDiff.headline}: ${latestFilingDiff.summary}`
          : company.lastFiling.type === "Annual"
            ? `${company.name} is an international non-SEC issuer on ${company.exchange}; Amber tracks USD-normalized annual financials through ${company.lastFiling.date}.`
            : `${company.name} last filed a ${company.lastFiling.type} on ${company.lastFiling.date} (accession ${company.lastFiling.accessionNumber}).`,
      },
    });
    faqEntities.push({
      "@type": "Question",
      name: `Have insiders been buying ${company.ticker} stock on the open market?`,
      acceptedAnswer: {
        "@type": "Answer",
        text: openMarketBuys.length > 0
          ? `Amber tracks ${openMarketBuys.length} recent SEC Form 4 open-market purchase${openMarketBuys.length === 1 ? "" : "s"} at ${company.name} (${company.ticker}), most recently on ${openMarketBuys[0].filingDate}.`
          : `No recent SEC Form 4 open-market purchases are currently recorded for ${company.name} (${company.ticker}).`,
      },
    });
  } else {
    if (impliedGrowth) {
      faqEntities.push({
        "@type": "Question",
        name: `What growth rate is ${company.ticker} stock pricing in?`,
        acceptedAnswer: {
          "@type": "Answer",
          text: `At $${company.price.toFixed(2)} (${formatCurrencyCompact(enterpriseValue)} Enterprise Value), ${company.name} (${company.ticker}) is pricing in ${impliedGrowth} annual revenue growth over the next 10 years under baseline Reverse DCF assumptions.`,
        },
      });
    }
    if (!sectorNative) {
      faqEntities.push({
        "@type": "Question",
        name: `What is ${company.ticker}'s True Free Cash Flow after stock-based compensation?`,
        acceptedAnswer: {
          "@type": "Answer",
          text: `${company.name} (${company.ticker}) generated ${formatCurrencyCompact(latest.trueFcf)} in True Free Cash Flow (${formatPct(latest.trueFcfMargin)} margin) after deducting ${formatCurrencyCompact(latest.sbc)} in stock-based compensation (${formatPct(latest.sbcPctRevenue)} of revenue).${netDilutionCagr === null ? "" : ` Over 4 years, diluted shares changed at ${formatAnnualRate(netDilutionCagr)}.`}`,
        },
      });
    }
    faqEntities.push({
      "@type": "Question",
      name: `What changed in ${company.ticker}'s latest SEC filing?`,
      acceptedAnswer: {
        "@type": "Answer",
        text: latestFilingDiff
          ? `${latestFilingDiff.headline}: ${latestFilingDiff.summary}`
          : `${company.name} last filed a ${company.lastFiling.type} on ${company.lastFiling.date}. Amber’s latest available financials show ${formatCurrencyCompact(latest.revenue)} in revenue${sectorNative ? "" : ` and ${formatCurrencyCompact(latest.trueFcf)} in True Free Cash Flow`}.`,
      },
    });
  }

  const viewLabel: Record<TickerWedgeView, string> = {
    overview: company.ticker,
    sbc: "SBC & Dilution",
    valuation: "Valuation",
    filings: "SEC Filings & Insiders",
  };
  const breadcrumbItems = [
    { name: "Amber", path: "/" },
    ...(sectorPath ? [{ name: company.sector, path: sectorPath }] : []),
    { name: company.ticker, path: `/t/${company.ticker}` },
    ...(view !== "overview"
      ? [{ name: viewLabel[view], path: `/t/${company.ticker}/${view}` }]
      : []),
  ];

  const structuredData = {
    "@context": "https://schema.org",
    "@graph": [
      buildBreadcrumbJsonLd(breadcrumbItems),
      ...(faqEntities.length > 0
        ? [
            {
              "@type": "FAQPage",
              mainEntity: faqEntities,
            },
          ]
        : []),
    ],
  };

  const annualRows = [...company.annuals].slice(-5).reverse();
  const ssrSummarySentence = sectorNative
    ? `As of its ${company.lastFiling.type} filed ${company.lastFiling.date} (period ended ${company.lastFiling.periodEnd}), ${company.name} (${company.ticker}) reported ${formatCurrencyCompact(latest.revenue)} in revenue and ${formatCurrencyCompact(latest.sbc)} in stock-based compensation (${formatPct(latest.sbcPctRevenue)} of revenue)${netDilutionCagr === null ? "" : `, with a ${formatAnnualRate(netDilutionCagr)} 4-year diluted share count trend`}.`
    : `As of its ${company.lastFiling.type} filed ${company.lastFiling.date} (period ended ${company.lastFiling.periodEnd}), ${company.name} (${company.ticker}) reported ${formatCurrencyCompact(latest.revenue)} in revenue, ${formatCurrencyCompact(latest.reportedFcf)} in headline Free Cash Flow, ${formatCurrencyCompact(latest.sbc)} in stock-based compensation (${formatPct(latest.sbcPctRevenue)} of revenue), and ${formatCurrencyCompact(latest.trueFcf)} in True Free Cash Flow (${formatPct(latest.trueFcfMargin)} margin).`;

  const markdownHistory = sectorNative
    ? [
        `### ${company.name} (${company.ticker}) SEC Financial History`,
        "",
        "| Fiscal Year | Revenue | Net Income | Stock-Based Comp | SBC % Rev | Diluted Shares |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
        ...annualRows.map((row) => {
          const sbcPct = row.revenue > 0 ? (row.sbc / row.revenue) * 100 : 0;
          const netInc = typeof row.netIncome === "number" ? formatCurrencyCompact(row.netIncome) : "N/A";
          return `| ${row.fiscalYear} | ${formatCurrencyCompact(row.revenue)} | ${netInc} | ${formatCurrencyCompact(row.sbc)} | ${formatPct(sbcPct)} | ${formatShareCount(row.dilutedShares)} |`;
        }),
        "",
        `Source: [Amber (${company.ticker})](${SITE_URL}/t/${company.ticker}) from SEC EDGAR filings`,
      ].join("\n")
    : [
        `### ${company.name} (${company.ticker}) SEC Cash Flow & SBC History`,
        "",
        "| Fiscal Year | Revenue | Reported FCF | Stock-Based Comp | SBC % Rev | True FCF | Diluted Shares |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        ...annualRows.map((row) => {
          const reportedFcf = row.operatingCashFlow - row.capex;
          const trueFcf = reportedFcf - row.sbc;
          const sbcPct = row.revenue > 0 ? (row.sbc / row.revenue) * 100 : 0;
          return `| ${row.fiscalYear} | ${formatCurrencyCompact(row.revenue)} | ${formatCurrencyCompact(reportedFcf)} | ${formatCurrencyCompact(row.sbc)} | ${formatPct(sbcPct)} | ${formatCurrencyCompact(trueFcf)} | ${formatShareCount(row.dilutedShares)} |`;
        }),
        "",
        `Source: [Amber (${company.ticker})](${SITE_URL}/t/${company.ticker}) from SEC EDGAR filings`,
      ].join("\n");

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
      />
      <CompanyWorkspace
        company={view === "filings" ? company : {
          ...company,
          filingDiffs: company.filingDiffs.map(diff => ({ ...diff, priorExcerpt: "", currentExcerpt: "" })),
        }}
        hasFreshQuote={isFreshPriceDate(company.priceAsOf, Date.now())}
        insiderTrades={insiderTrades}
        sectorBenchmark={sectorBenchmark}
        sectorPeers={sectorPeers}
        sectorPath={sectorPath}
        relatedComparisons={relatedComparisons}
        initialTab={TAB_BY_WEDGE[view]}
        operatingPreview={operatingPreview}
        officialValuation={official}
        afterTabs={
          <section
            aria-label={`${company.ticker} SEC financial summary and facts`}
            className="mt-12 border-t border-[var(--border)] pt-6 space-y-6"
          >
            <TickerAlertBanner ticker={company.ticker} companyName={company.name} />

            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="max-w-3xl">
                <h2 className="text-xs font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
                  {company.name} ({company.ticker}) SEC Financial History &amp; Facts
                </h2>
                <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                  {ssrSummarySentence}
                </p>
              </div>
              {annualRows.length > 0 && (
                <CopyMarkdownButton markdown={markdownHistory} label="Copy Markdown table" />
              )}
            </div>

            {annualRows.length > 0 && (
              <div className="overflow-x-auto card">
                <table className="w-full min-w-[580px] text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border)] bg-[var(--surface-subtle)] text-2xs font-medium text-[var(--text-muted)]">
                      <th scope="col" className="px-4 py-2">Fiscal Year</th>
                      <th scope="col" className="px-3 py-2 text-right">Revenue</th>
                      {sectorNative ? (
                        <th scope="col" className="px-3 py-2 text-right">Net Income</th>
                      ) : (
                        <th scope="col" className="px-3 py-2 text-right">Reported FCF</th>
                      )}
                      <th scope="col" className="px-3 py-2 text-right">Stock-Based Comp</th>
                      <th scope="col" className="px-3 py-2 text-right">SBC % Rev</th>
                      {!sectorNative && (
                        <th scope="col" className="px-3 py-2 text-right">True FCF</th>
                      )}
                      <th scope="col" className="px-4 py-2 text-right">Diluted Shares</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {annualRows.map((row) => {
                      const reportedFcf = row.operatingCashFlow - row.capex;
                      const trueFcf = reportedFcf - row.sbc;
                      const sbcPct = row.revenue > 0 ? (row.sbc / row.revenue) * 100 : 0;
                      return (
                        <tr key={row.fiscalYear} className="hover:bg-[var(--surface-subtle)]">
                          <th scope="row" className="font-mono-num px-4 py-2 font-medium text-[var(--text-primary)]">
                            {row.fiscalYear}
                          </th>
                          <td className="font-mono-num px-3 py-2 text-right text-[var(--text-secondary)]">
                            {formatCurrencyCompact(row.revenue)}
                          </td>
                          {sectorNative ? (
                            <td className="font-mono-num px-3 py-2 text-right text-[var(--text-secondary)]">
                              {typeof row.netIncome === "number" ? formatCurrencyCompact(row.netIncome) : "N/A"}
                            </td>
                          ) : (
                            <td className="font-mono-num px-3 py-2 text-right text-[var(--text-secondary)]">
                              {formatCurrencyCompact(reportedFcf)}
                            </td>
                          )}
                          <td className="font-mono-num px-3 py-2 text-right text-[var(--text-secondary)]">
                            {formatCurrencyCompact(row.sbc)}
                          </td>
                          <td className="font-mono-num px-3 py-2 text-right text-[var(--text-secondary)]">
                            {formatPct(sbcPct)}
                          </td>
                          {!sectorNative && (
                            <td className="font-mono-num px-3 py-2 text-right font-medium text-[var(--text-primary)]">
                              {formatCurrencyCompact(trueFcf)}
                            </td>
                          )}
                          <td className="font-mono-num px-4 py-2 text-right text-[var(--text-secondary)]">
                            {formatShareCount(row.dilutedShares)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {faqEntities.length > 0 && (
              <dl className="grid gap-4 text-xs sm:grid-cols-2 lg:grid-cols-3">
                {faqEntities.map((item) => (
                  <div key={item.name} className="space-y-1">
                    <dt className="font-medium text-[var(--text-primary)]">{item.name}</dt>
                    <dd className="leading-relaxed text-[var(--text-secondary)]">
                      {item.acceptedAnswer.text}
                    </dd>
                  </div>
                ))}
              </dl>
            )}

            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-[var(--border)] pt-4 text-xs text-[var(--text-muted)]">
              <Link
                prefetch={false}
                href={`/t/${company.ticker}/insiders`}
                className="text-[var(--amber)] hover:underline"
              >
                {company.ticker} Insider Buying →
              </Link>
              {!sectorNative && (
                <>
                  <Link
                    prefetch={false}
                    href={`/reverse-dcf-calculator?ticker=${company.ticker}`}
                    className="hover:text-[var(--text-primary)]"
                  >
                    Open {company.ticker} in Reverse DCF Calculator →
                  </Link>
                  <Link
                    prefetch={false}
                    href={`/sbc-dilution-calculator?ticker=${company.ticker}`}
                    className="hover:text-[var(--text-primary)]"
                  >
                    Open {company.ticker} in SBC Dilution Calculator →
                  </Link>
                  <Link
                    prefetch={false}
                    href={`/fcf-yield-calculator?ticker=${company.ticker}`}
                    className="hover:text-[var(--text-primary)]"
                  >
                    Open {company.ticker} in FCF Yield Calculator →
                  </Link>
                </>
              )}
              <Link
                prefetch={false}
                href={sectorNative ? "/research/bank-valuation-rotce" : "/research/true-free-cash-flow"}
                className="hover:text-[var(--text-primary)]"
              >
                {sectorNative ? "Bank & REIT Valuation Methodology →" : "How True FCF is calculated →"}
              </Link>
            </div>
          </section>
        }
      />
    </>
  );
}
