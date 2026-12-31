"use client";

import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { AmberLogo } from "@/components/AmberLogo";
import { RevenueSankey } from "@/components/RevenueSankey";
import { TrueFcfChart } from "@/components/TrueFcfChart";
import { ReverseDcfStudio } from "@/components/ReverseDcfStudio";
import { ShortDate } from "@/components/ShortDate";
import { formatSharePrice, type CompanySnapshot } from "@/lib/finance";
import type { OfficialValuation } from "@/lib/official-valuation";
import { SITE_HOST, SITE_URL } from "@/lib/site";
import { trackDistribution } from "@/lib/distribution";
import { REVERSE_DCF_PARAMS } from "@/lib/valuation-link";

type EmbedChartType = "valuation" | "sankey" | "true-fcf" | "reverse-dcf";

function parseChart(raw: string | null): EmbedChartType {
  if (raw === "valuation" || raw === "true-fcf" || raw === "reverse-dcf" || raw === "sankey") {
    return raw;
  }
  return "sankey";
}

export interface EmbedTickerClientProps {
  company: Pick<
    CompanySnapshot,
    "ticker" | "name" | "exchange" | "lastFiling" | "marketCap" | "totalDebt" | "cashAndEquiv" | "quarterlyFinancials"
  >;
  series: ComponentProps<typeof TrueFcfChart>["series"];
  defaults: ComponentProps<typeof ReverseDcfStudio>["defaults"];
  isFinancial: boolean;
  supportsReverse: boolean;
  valuation: OfficialValuation;
}

export function EmbedTickerClient({
  company,
  series,
  defaults,
  isFinancial,
  supportsReverse,
  valuation,
}: EmbedTickerClientProps) {
  const sp = useSearchParams();
  const chart = parseChart(sp.get("chart"));
  const themeParam = sp.get("theme");
  const theme = themeParam === "dark" || themeParam === "light" ? themeParam : undefined;
  const cadenceParam = sp.get("cadence");
  const period = sp.get("period") ?? undefined;

  const { name, lastFiling } = company;
  const frame = {
    ticker: company.ticker,
    theme,
    lastFiling,
  } as const;
  const valuationPath = `/t/${company.ticker}/valuation`;

  if (chart === "valuation") {
    return (
      <EmbedChartFrame {...frame} chart="static" path={valuationPath}>
        <section className="rounded-lg border border-[var(--border)] p-4">
          <h1 className="font-semibold">{company.ticker}, Fair value estimate</h1>
          {valuation.status === "valued" ? (
            <div className="mt-2 space-y-1">
              <p>Fair value as of <ShortDate iso={valuation.valuationDate} />: <strong>{formatSharePrice(valuation.fairValue)} per share</strong></p>
              <p>Five-year target: {formatSharePrice(valuation.fiveYearTarget)}, Entry ceiling: {formatSharePrice(valuation.entryCeiling)}</p>
            </div>
          ) : <p>{valuation.reason}</p>}
        </section>
      </EmbedChartFrame>
    );
  }

  const unavailable = chart === "reverse-dcf" ? !supportsReverse : isFinancial;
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

  const latest = series[series.length - 1];
  const identity = { ticker: company.ticker, name, lastFiling };
  const key = `${company.ticker}-${chart}-${cadenceParam ?? "annual"}`;

  if (chart === "true-fcf") {
    return (
      <EmbedChartFrame {...frame} chart={chart} key={key} data={{
        company: { ...identity, exchange: company.exchange, quarterlyFinancials: company.quarterlyFinancials },
        series,
        initialCadence: cadenceParam === "quarterly" ? "quarterly" : "annual",
      }} />
    );
  }

  if (chart === "reverse-dcf") {
    const reverseParams = new URLSearchParams();
    for (const paramKey of REVERSE_DCF_PARAMS) {
      const value = sp.get(paramKey);
      if (value !== null) reverseParams.set(paramKey, value);
    }
    return (
      <EmbedChartFrame {...frame} chart={chart} key={key} data={{
        company: { ...identity, marketCap: company.marketCap, totalDebt: company.totalDebt, cashAndEquiv: company.cashAndEquiv },
        latest,
        defaults,
        initialQuery: reverseParams.toString(),
      }} />
    );
  }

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

type EmbedChartFrameProps = {
  ticker: string;
  lastFiling: Pick<CompanySnapshot["lastFiling"], "type" | "date">;
  theme?: "dark" | "light";
} & (
  | { chart: "static"; children: ReactNode; path: string }
  | { chart: "true-fcf"; data: Pick<ComponentProps<typeof TrueFcfChart>, "company" | "series" | "initialCadence"> }
  | { chart: "reverse-dcf"; data: Pick<ComponentProps<typeof ReverseDcfStudio>, "company" | "latest" | "defaults" | "initialQuery"> }
);

export function EmbedChartFrame(props: EmbedChartFrameProps) {
  const { ticker, lastFiling, theme } = props;
  const [activeCadence, setActiveCadence] = useState(
    props.chart === "true-fcf" && props.data.initialCadence === "quarterly" &&
      (props.data.company.quarterlyFinancials?.length ?? 0) >= 4 ? "quarterly" : "annual"
  );
  const [workspaceQuery, setWorkspaceQuery] = useState(
    props.chart === "reverse-dcf" ? props.data.initialQuery ?? "" : ""
  );
  useEffect(() => {
    if (theme) document.documentElement.dataset.theme = theme;
  }, [theme]);

  const targetPath = props.chart === "true-fcf"
    ? `/t/${ticker}/sbc${activeCadence === "quarterly" ? "?cadence=quarterly" : ""}`
    : props.chart === "reverse-dcf"
      ? `/t/${ticker}/valuation?model=reverse${workspaceQuery ? `&${workspaceQuery}` : ""}`
      : props.path;

  return (
    <div className="min-h-screen bg-[var(--bg)] p-3 text-[var(--text-primary)]">
      <div className="mx-auto max-w-4xl">
        {props.chart === "true-fcf" ? (
          <TrueFcfChart {...props.data} onCadenceChange={setActiveCadence} />
        ) : props.chart === "reverse-dcf" ? (
          <ReverseDcfStudio {...props.data} onQueryChange={setWorkspaceQuery} key={props.data.initialQuery} />
        ) : props.children}

        <footer className="mt-2.5 flex flex-wrap items-center justify-between gap-2 px-1 text-2xs text-[var(--text-muted)]">
          <div className="inline-flex items-center gap-2">
            <a
              href={`${SITE_URL}${targetPath}`}
              onClick={() => trackDistribution("embed_click")}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 font-medium text-[var(--text-secondary)] hover:text-[var(--amber)]"
            >
              <AmberLogo className="scale-75 origin-left" />
            </a>
            <span>
              {lastFiling.type === "Annual"
                ? `Global financials (${lastFiling.date})`
                : `SEC EDGAR XBRL, ${lastFiling.type} (${lastFiling.date})`}
            </span>
          </div>
          <a
            href={`${SITE_URL}${targetPath}`}
            onClick={() => trackDistribution("embed_click")}
            target="_blank"
            rel="noopener noreferrer"
            className="font-mono-num font-semibold text-[var(--amber)] hover:underline"
          >
            Interactive model on {SITE_HOST} →
          </a>
        </footer>
      </div>
    </div>
  );
}
