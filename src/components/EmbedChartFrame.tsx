"use client";

import type { OfficialValuation } from "@/lib/official-valuation";
import { useEffect, useState } from "react";
import { AmberLogo } from "@/components/AmberLogo";
import { RevenueSankey } from "@/components/RevenueSankey";
import { TrueFcfChart } from "@/components/TrueFcfChart";
import { ReverseDcfStudio } from "@/components/ReverseDcfStudio";
import { computeCompanyValuation, isFinancialInstitution, type CompanySnapshot } from "@/lib/finance";
import { SITE_HOST, SITE_URL } from "@/lib/site";
import { trackDistribution } from "@/lib/distribution";

export type EmbedChartType = "valuation" | "sankey" | "true-fcf" | "reverse-dcf";

interface EmbedChartFrameProps {
  company: CompanySnapshot;
  chart: EmbedChartType;
  period?: string;
  cadence?: "annual" | "quarterly";
  reverseQuery?: string;
  valuation?: OfficialValuation;
  theme?: "dark" | "light";
}

export function EmbedChartFrame({ company, chart, theme, valuation, period, cadence, reverseQuery }: EmbedChartFrameProps) {
  const [activeCadence, setActiveCadence] = useState(
    cadence === "quarterly" && (company.quarterlyFinancials?.length ?? 0) >= 4 ? "quarterly" : "annual"
  );
  const [workspaceQuery, setWorkspaceQuery] = useState(reverseQuery ?? "");
  useEffect(() => {
    if (theme === "dark" || theme === "light") {
      document.documentElement.dataset.theme = theme;
    }
  }, [theme]);

  const { series, latest, reverseDcf, defaultDcf } = computeCompanyValuation(company);
  const fySeries = series.filter((s) => s.fiscalYear !== "TTM");
  const latestFy = fySeries[fySeries.length - 1] ?? latest;
  const requestedPeriod = chart === "sankey" && period ? series.find(row => row.fiscalYear === period) : undefined;
  const unavailableChart = chart === "reverse-dcf" && !reverseDcf
    ? "Reverse DCF"
    : isFinancialInstitution(company) && chart !== "reverse-dcf"
      ? chart === "true-fcf" ? "True FCF" : "Revenue Sankey"
      : null;

  const targetPath = chart === "valuation" || unavailableChart
    ? `/t/${company.ticker}/valuation`
    : chart === "true-fcf"
      ? `/t/${company.ticker}/sbc${activeCadence === "quarterly" ? "?cadence=quarterly" : ""}`
      : chart === "reverse-dcf"
        ? `/t/${company.ticker}/valuation?model=reverse${workspaceQuery ? `&${workspaceQuery}` : ""}`
        : `/t/${company.ticker}`;

  return (
    <div className="min-h-screen bg-[var(--bg)] p-3 text-[var(--text-primary)]">
      <div className="mx-auto max-w-4xl">
        {chart === "valuation" ? (
          <section className="rounded-xl border border-[var(--border)] p-4">
            <h1 className="font-semibold">{company.ticker} · Amber valuation</h1>
            {valuation?.status === "valued" ? (
              <div className="mt-2 space-y-1">
                <p>Fair value as of {valuation.valuationDate}: <strong>${valuation.fairValue.toFixed(2)} per share</strong></p>
                <p>Five-year target: ${valuation.fiveYearTarget.toFixed(2)} · Entry ceiling: ${valuation.entryCeiling.toFixed(2)}</p>
              </div>
            ) : <p>{valuation?.reason ?? "No published valuation for this share class."}</p>}
          </section>
        ) : unavailableChart ? (
          <p className="rounded-xl border border-[var(--border)] p-4 text-sm text-[var(--text-secondary)]">
            {unavailableChart} is unavailable for {company.ticker}. See Amber for available valuation metrics.
          </p>
        ) : chart === "sankey" && period && !requestedPeriod ? (
          <p className="rounded-xl border border-[var(--border)] p-4 text-sm">
            Revenue flow is unavailable for {company.ticker} in the requested period.
          </p>
        ) : chart === "true-fcf" ? (
          <TrueFcfChart company={company} series={series} initialCadence={cadence} onCadenceChange={setActiveCadence} />
        ) : chart === "reverse-dcf" && reverseDcf ? (
          <ReverseDcfStudio company={company} latest={latest} defaults={defaultDcf} initialQuery={reverseQuery} onQueryChange={setWorkspaceQuery} key={reverseQuery} />
        ) : (
          <RevenueSankey
            ticker={company.ticker}
            companyName={company.name}
            period={latest}
            fyPeriod={requestedPeriod && requestedPeriod !== latest ? requestedPeriod : latestFy}
            initialView={requestedPeriod ? (requestedPeriod === latest ? "latest" : "fy") : undefined}
            key={period}
          />
        )}

        <footer className="mt-2.5 flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-[var(--text-muted)]">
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
            <span>SEC EDGAR XBRL · {company.lastFiling.type} ({company.lastFiling.date})</span>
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
