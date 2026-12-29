import { Suspense } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getOfficialValuation } from "@/lib/official-valuation-reader";
import { getCompanySnapshot } from "@/data/repository";
import { EmbedTickerClient } from "@/components/EmbedChartFrame";
import {
  computeAnnualMetrics,
  defaultDcfFromMetrics,
  isFinancialInstitution,
  supportsReverseDcf,
} from "@/lib/finance";

export const revalidate = 604800;
export const dynamicParams = true;

export function generateStaticParams() {
  return [];
}

export const metadata: Metadata = {
  robots: {
    index: false,
    follow: true,
  },
};

export default async function EmbedTickerPage({
  params,
}: {
  params: Promise<{ ticker: string }>;
}) {
  const { ticker } = await params;
  const company = await getCompanySnapshot(ticker, { includeExcerpts: false });
  if (!company) notFound();

  const valuation = await getOfficialValuation(company.ticker, company.cik);
  const series = computeAnnualMetrics(company.annuals);
  const defaults = defaultDcfFromMetrics(series);

  return (
    <Suspense fallback={<div className="min-h-screen bg-[var(--bg)] p-3 text-[var(--text-primary)]" />}>
      <EmbedTickerClient
        company={{
          ticker: company.ticker,
          name: company.name,
          exchange: company.exchange,
          lastFiling: company.lastFiling,
          marketCap: company.marketCap,
          totalDebt: company.totalDebt,
          cashAndEquiv: company.cashAndEquiv,
          quarterlyFinancials: company.quarterlyFinancials,
        }}
        series={series}
        defaults={defaults}
        isFinancial={isFinancialInstitution(company)}
        supportsReverse={supportsReverseDcf(company)}
        valuation={valuation}
      />
    </Suspense>
  );
}
