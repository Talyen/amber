"use client";

import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { AmberLogo } from "@/components/AmberLogo";
import { TrueFcfChart } from "@/components/TrueFcfChart";
import { ReverseDcfStudio } from "@/components/ReverseDcfStudio";
import type { CompanySnapshot } from "@/lib/finance";
import { SITE_HOST, SITE_URL } from "@/lib/site";
import { trackDistribution } from "@/lib/distribution";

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
            <span>SEC EDGAR XBRL · {lastFiling.type} ({lastFiling.date})</span>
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
