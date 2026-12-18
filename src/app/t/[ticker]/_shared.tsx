import type { Metadata } from "next";
import { cache } from "react";
import { toSectorPeer } from "@/data/search-index";
import { topRanked } from "@/lib/top-ranked";
import { notFound } from "next/navigation";
import {
  getCompanySnapshot,
  getInsiderTrades,
  getFundamentalsIndex,
  getSectorBenchmark,
} from "@/data/repository";
import { CompanyWorkspace } from "@/components/CompanyWorkspace";
import {
  computeCompanyValuation,
  formatCurrencyCompact,
  formatPct,
  isFinancialInstitution,
} from "@/lib/finance";
import { isFreshPriceDate } from "@/lib/market-price";
import { SITE_URL } from "@/lib/site";
import { formatReverseDcfGrowth } from "@/lib/reverse-dcf-display";
import { getValuationLookups } from "@/lib/official-valuation-reader";
import { sectorSlug } from "@/lib/agentic-data";
import { POPULAR_COMPARE_SLUGS, resolveComparisonTickers } from "@/lib/compare";

export type TickerWedgeView = "overview" | "sbc" | "valuation" | "filings";

const getCompanyValuation = cache(computeCompanyValuation);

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
  const company = await getCompanySnapshot(ticker, { includeExcerpts: view === "filings" });
  if (!company) {
    return { title: "Ticker Not Found" };
  }

  const { latest, netDilutionCagr, reverseDcf } = getCompanyValuation(company);
  const impliedGrowth = reverseDcf && reverseDcf.clamped !== "negative-ev"
    ? formatReverseDcfGrowth(reverseDcf.impliedRevenueCagrPct, reverseDcf.clamped) : null;
  const sectorNative = isFinancialInstitution(company);
  const path = view === "overview" ? `/t/${company.ticker}` : `/t/${company.ticker}/${view}`;
  const canonicalUrl = `${SITE_URL}${path}`;

  let title = `${company.ticker} | ${company.name} Valuation, SEC Filings & Insiders`;
  let description = `${company.name} (${company.ticker}): ${impliedGrowth ? `${impliedGrowth}/yr implied 10Y growth, ` : ""}${formatCurrencyCompact(latest.trueFcf)} True FCF (${formatPct(latest.trueFcfMargin)} margin), ${formatPct(netDilutionCagr, true)}/yr share count trend, and SEC ${company.lastFiling.type} filing diffs.`;
  if (sectorNative) {
    description = `${company.name} (${company.ticker}): sector-specific valuation, ${formatPct(netDilutionCagr, true)}/yr share count trend, and SEC ${company.lastFiling.type} filing diffs.`;
  }

  if (view === "sbc") {
    title = `${company.ticker} Stock-Based Compensation, Dilution${sectorNative ? "" : " & True FCF"} | ${company.name}`;
    const sbc = `${company.name} (${company.ticker}) SBC is ${formatCurrencyCompact(latest.sbc)} (${formatPct(latest.sbcPctRevenue)} of revenue)`;
    description = sectorNative
      ? `${sbc}, with ${formatPct(netDilutionCagr, true)}/yr 4Y share change.`
      : `${sbc}, reducing headline FCF to ${formatCurrencyCompact(latest.trueFcf)} True FCF (${formatPct(latest.trueFcfMargin)} margin) with ${formatPct(netDilutionCagr, true)}/yr 4Y share change.`;
  } else if (view === "valuation") {
    title = `${company.ticker} ${reverseDcf ? "Reverse DCF & " : ""}5-Year Valuation Model | ${company.name}`;
    description = impliedGrowth
      ? `At $${company.price.toFixed(2)}, Reverse DCF implies ${impliedGrowth}/yr 10-year revenue growth for ${company.name}.`
      : `Explore a 5-year valuation scenario for ${company.name} using SEC ${company.lastFiling.type} filings.`;
  } else if (view === "filings") {
    title = `${company.ticker} SEC ${company.lastFiling.type !== "10-K" && company.lastFiling.type !== "10-Q" ? company.lastFiling.type : "10-K/10-Q"} Filing Changes & Insider Trades | ${company.name}`;
    description = `Track ${company.name} (${company.ticker}) SEC ${company.lastFiling.type} prose diffs, Form 8-K material events, and Form 4 open-market insider purchases (latest filing ${company.lastFiling.date}).`;
  }

  return {
    title,
    description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      title,
      description,
      url: canonicalUrl,
    },
  };
}

export async function renderTickerView(ticker: string, view: TickerWedgeView) {
  const company = await getCompanySnapshot(ticker, { includeExcerpts: view === "filings" });
  if (!company) notFound();

  const [insiderTrades, searchIndex, operatingLookup] = await Promise.all([
    getInsiderTrades(company.ticker),
    getFundamentalsIndex(),
    getValuationLookups(),
  ]);

  const sectorCompanies = searchIndex.filter(c => c.sector === company.sector);
  const sectorPath = sectorCompanies.length ? `/sectors/${sectorSlug(company.sector)}` : null;
  const relatedComparisons = view === "overview"
    ? getRelatedComparisons(company.ticker, searchIndex)
    : [];
  const sectorBenchmark = getSectorBenchmark(company.sector, sectorCompanies);
  const sectorPeers = topRanked(
    sectorCompanies.filter(c => c.ticker !== company.ticker), 5,
    (a, b) => Math.abs(a.marketCap - company.marketCap) - Math.abs(b.marketCap - company.marketCap),
  ).map(toSectorPeer);

  const { latest, enterpriseValue, netDilutionCagr, reverseDcf } =
    getCompanyValuation(company);
  const impliedGrowth = reverseDcf && reverseDcf.clamped !== "negative-ev"
    ? formatReverseDcfGrowth(reverseDcf.impliedRevenueCagrPct, reverseDcf.clamped) : null;
  const sectorNative = isFinancialInstitution(company);
  const { operating: operatingPreview, official } = operatingLookup.company(company.ticker, company.cik);
  const latestFilingDiff = company.filingDiffs.find(
    (diff) => diff.accessionNumber === company.lastFiling.accessionNumber
  );

  const openMarketBuys = insiderTrades.filter((t) => t.transactionType === "Buy");
  const faqEntities: { "@type": "Question"; name: string; acceptedAnswer: { "@type": "Answer"; text: string } }[] = [];

  if (view === "sbc") {
    faqEntities.push({
      "@type": "Question",
      name: `How much stock-based compensation does ${company.ticker} pay?`,
      acceptedAnswer: {
        "@type": "Answer",
        text: `${company.name} (${company.ticker}) recorded ${formatCurrencyCompact(latest.sbc)} in stock-based compensation (${formatPct(latest.sbcPctRevenue)} of revenue) in its latest fiscal year.${sectorNative ? "" : ` Deducting SBC reduces headline Free Cash Flow to ${formatCurrencyCompact(latest.trueFcf)} in True Free Cash Flow (${formatPct(latest.trueFcfMargin)} margin).`}`,
      },
    });
    faqEntities.push({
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
          text: `${company.name} (${company.ticker}) generated ${formatCurrencyCompact(latest.trueFcf)} in True Free Cash Flow (${formatPct(latest.trueFcfMargin)} margin) after deducting ${formatCurrencyCompact(latest.sbc)} in stock-based compensation (${formatPct(latest.sbcPctRevenue)} of revenue). Over 4 years, diluted shares changed at ${formatPct(netDilutionCagr, true)}/yr.`,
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

  const faqJsonLd = faqEntities.length > 0
    ? {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: faqEntities,
      }
    : null;

  return (
    <>
      {faqJsonLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd) }}
        />
      )}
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
      />
    </>
  );
}

function getRelatedComparisons(ticker: string, entries: readonly { ticker: string }[]) {
  const available = new Set(entries.map((entry) => entry.ticker));
  return POPULAR_COMPARE_SLUGS.flatMap((slug) => {
    const tickers = resolveComparisonTickers(slug, available);
    return tickers.includes(ticker) ? [{ slug, label: tickers.join(" vs. ") }] : [];
  });
}
