import type { Metadata } from "next";
import { getOfficialValuation } from "@/lib/official-valuation-reader";
import { REVERSE_DCF_PARAMS } from "@/lib/valuation-link";
import { notFound } from "next/navigation";
import { getCompanySnapshot } from "@/data/repository";
import { EmbedChartFrame, type EmbedChartType } from "@/components/EmbedChartFrame";

export const revalidate = 86400;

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
  const company = await getCompanySnapshot(ticker);
  if (!company) notFound();

  const chart = parseChart(sp.chart);
  const theme = sp.theme === "dark" || sp.theme === "light" ? sp.theme : undefined;

  const reverseParams = new URLSearchParams();
  for (const key of REVERSE_DCF_PARAMS) {
    const value = sp[key];
    if (typeof value === "string") reverseParams.set(key, value);
  }

  return (
    <EmbedChartFrame
      key={`${company.ticker}-${chart}-${sp.cadence ?? "annual"}`}
      company={company}
      chart={chart}
      theme={theme}
      cadence={sp.cadence === "quarterly" ? "quarterly" : "annual"}
      reverseQuery={reverseParams.toString()}
      period={typeof sp.period === "string" ? sp.period : undefined}
      valuation={chart === "valuation" ? await getOfficialValuation(company.ticker, company.cik) : undefined}
    />
  );
}
