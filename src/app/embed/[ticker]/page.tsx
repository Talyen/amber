import type { Metadata } from "next";
import { getOfficialValuation } from "@/lib/official-valuation-reader";
import { shortDate } from "@/lib/display-date";
import { REVERSE_DCF_PARAMS } from "@/lib/valuation-link";
import { notFound } from "next/navigation";
import { getCompanySnapshot } from "@/data/repository";
import { EmbedChartFrame } from "@/components/EmbedChartFrame";
import { RevenueSankey } from "@/components/RevenueSankey";
import { computeAnnualMetrics, defaultDcfFromMetrics, isFinancialInstitution, supportsReverseDcf, formatSharePrice } from "@/lib/finance";

type EmbedChartType = "valuation" | "sankey" | "true-fcf" | "reverse-dcf";

export const revalidate = 604800;

export const metadata: Metadata = {
  robots: {
    index: false,
    follow: true,
  },
};

function parseChart(raw?: string | string[]): EmbedChartType {
  if (raw === "valuation" || raw === "true-fcf" || raw === "reverse-dcf" || raw === "sankey") {
    return raw;
  }
  return "sankey";
}

export default async function EmbedTickerPage({
  params,
  searchParams,
}: {
  params: Promise<{ ticker: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ ticker }, sp] = await Promise.all([params, searchParams]);
  const company = await getCompanySnapshot(ticker, { includeExcerpts: false });
  if (!company) notFound();

  const chart = parseChart(sp.chart);
  const theme = sp.theme === "dark" || sp.theme === "light" ? sp.theme : undefined;

  const { name, lastFiling } = company;
  const frame = {
    ticker: company.ticker,
    theme,
    lastFiling: { type: lastFiling.type, date: lastFiling.date },
  } as const;
  const valuationPath = `/t/${company.ticker}/valuation`;

  if (chart === "valuation") {
    const valuation = await getOfficialValuation(company.ticker, company.cik);
    return (
      <EmbedChartFrame {...frame} chart="static" path={valuationPath}>
        <section className="rounded-lg border border-[var(--border)] p-4">
          <h1 className="font-semibold">{company.ticker}, Fair value estimate</h1>
          {valuation.status === "valued" ? (
            <div className="mt-2 space-y-1">
              <p>Fair value as of {shortDate(valuation.valuationDate)}: <strong>{formatSharePrice(valuation.fairValue)} per share</strong></p>
              <p>Five-year target: {formatSharePrice(valuation.fiveYearTarget)}, Entry ceiling: {formatSharePrice(valuation.entryCeiling)}</p>
            </div>
          ) : <p>{valuation.reason}</p>}
        </section>
      </EmbedChartFrame>
    );
  }

  const unavailable = chart === "reverse-dcf" ? !supportsReverseDcf(company) : isFinancialInstitution(company);
  if (unavailable) {
    const label = chart === "reverse-dcf" ? "Reverse DCF" : chart === "true-fcf" ? "True FCF" : "Revenue Sankey";
    return (
      <EmbedChartFrame {...frame} chart="static" path={valuationPath}>
        <p className="rounded-lg border border-[var(--border)] p-4 text-sm text-[var(--text-secondary)]">
          {label} is unavailable for {company.ticker}. See Amber for available valuation metrics.
        </p>
      </EmbedChartFrame>
    );
  }

  const series = computeAnnualMetrics(company.annuals);
  const latest = series[series.length - 1];
  const identity = { ticker: company.ticker, name, lastFiling };
  const key = `${company.ticker}-${chart}-${sp.cadence ?? "annual"}`;
  if (chart === "true-fcf") {
    return <EmbedChartFrame {...frame} chart={chart} key={key} data={{
      company: { ...identity, exchange: company.exchange, quarterlyFinancials: company.quarterlyFinancials },
      series,
      initialCadence: sp.cadence === "quarterly" ? "quarterly" : "annual",
    }} />;
  }

  if (chart === "reverse-dcf") {
    const reverseParams = new URLSearchParams();
    for (const key of REVERSE_DCF_PARAMS) {
      const value = sp[key];
      if (typeof value === "string") reverseParams.set(key, value);
    }
    return <EmbedChartFrame {...frame} chart={chart} key={key} data={{
      company: { ...identity, marketCap: company.marketCap, totalDebt: company.totalDebt, cashAndEquiv: company.cashAndEquiv },
      latest,
      defaults: defaultDcfFromMetrics(series),
      initialQuery: reverseParams.toString(),
    }} />;
  }

  const period = typeof sp.period === "string" ? sp.period : undefined;
  const requested = period ? series.find(row => row.fiscalYear === period) : undefined;
  const latestFy = series.findLast(row => row.fiscalYear !== "TTM") ?? latest;
  return (
    <EmbedChartFrame {...frame} chart="static" path={`/t/${company.ticker}`} key={key}>
      {period && !requested ? (
        <p className="rounded-lg border border-[var(--border)] p-4 text-sm">
          Revenue flow is unavailable for {company.ticker} in the requested period.
        </p>
      ) : (
        <RevenueSankey
          ticker={company.ticker}
          companyName={name}
          period={latest}
          fyPeriod={requested && requested !== latest ? requested : latestFy}
          initialView={requested ? (requested === latest ? "latest" : "fy") : undefined}
          key={period}
        />
      )}
    </EmbedChartFrame>
  );
}
