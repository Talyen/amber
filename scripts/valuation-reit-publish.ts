import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getReportedFfo } from "../src/data/reit-ffo.ts";
import { valueReit } from "../src/lib/valuation-models/reit-model.ts";
import type { OfficialValuation } from "../src/lib/official-valuation.ts";

type CompanyRecord = {
  ticker: string;
  cik: string;
  price: number;
  priceAsOf?: string;
  sector: string;
  lastFiling?: { filingDate?: string; periodEndDate?: string; accessionNumber?: string };
  annuals?: {
    periodEndDate?: string;
    dilutedShares?: number | null;
    dividendsPaid?: number | null;
    totalDebt?: number | null;
    cash?: number | null;
  }[];
};

export function publishReitValuations(
  outputPath: string,
  companiesPath: string = "src/data/generated/companies.json",
) {
  const rawBytes = readFileSync(resolve(companiesPath));
  const companies = JSON.parse(rawBytes.toString("utf8")) as CompanyRecord[];

  const valuations: OfficialValuation[] = [];
  const unavailable: OfficialValuation[] = [];

for (const company of companies) {
  const cik = String(company.cik ?? "").replace(/^0+/, "").padStart(10, "0");
  const hasVerifiedFfo = (company.annuals ?? []).some((row) => row.periodEndDate && getReportedFfo(cik, row.periodEndDate));
  if (company.sector !== "Real Estate & REITs" && !hasVerifiedFfo) continue;
  const securityId = `US:${company.ticker.toUpperCase()}`;
  const annuals = [...(company.annuals ?? [])]
    .filter((row) => row.periodEndDate && getReportedFfo(cik, row.periodEndDate))
    .sort((a, b) => String(b.periodEndDate ?? "").localeCompare(String(a.periodEndDate ?? "")));
  const current = annuals[0];
  const prior = annuals[1];
  const ffoCurrent = getReportedFfo(cik, current?.periodEndDate);
  const ffoPrior = getReportedFfo(cik, prior?.periodEndDate);

  const ffoPerShare = ffoCurrent?.perShare ?? (
    ffoCurrent?.commonFfo && current?.dilutedShares && current.dilutedShares > 0
      ? ffoCurrent.commonFfo / current.dilutedShares
      : undefined
  );
  const priorFfoPerShare = ffoPrior?.perShare ?? (
    ffoPrior?.commonFfo && prior?.dilutedShares && prior.dilutedShares > 0
      ? ffoPrior.commonFfo / prior.dilutedShares
      : undefined
  );

  if (!ffoPerShare || ffoPerShare <= 0 || !company.price || company.price <= 0 || !current?.periodEndDate) {
    unavailable.push({
      ticker: company.ticker.toUpperCase(),
      issuerId: cik,
      securityId,
      status: "unavailable",
      reason: "Verified Nareit FFO per share reconciliation is unavailable for this REIT.",
    });
    continue;
  }

  const ffoGrowthRate = priorFfoPerShare && priorFfoPerShare > 0
    ? ffoPerShare / priorFfoPerShare - 1
    : 0.03;
  const dividendsPerShare = current.dividendsPaid && current.dilutedShares && current.dilutedShares > 0
    ? Math.abs(current.dividendsPaid) / current.dilutedShares
    : null;
  const dividendPayoutRatio = dividendsPerShare !== null && dividendsPerShare > 0
    ? Math.min(0.95, dividendsPerShare / ffoPerShare)
    : 0.75;

  const estimate = valueReit({
    ffoPerShare,
    ffoGrowthRate,
    dividendPayoutRatio,
    currentPricePerShare: company.price,
  });

  if (!estimate) {
    unavailable.push({
      ticker: company.ticker.toUpperCase(),
      issuerId: cik,
      securityId,
      status: "unavailable",
      reason: "REIT FFO inputs fell outside valid valuation bounds.",
    });
    continue;
  }

  const valuationDate = company.priceAsOf ?? new Date().toISOString().slice(0, 10);
  valuations.push({
    ticker: company.ticker.toUpperCase(),
    issuerId: cik,
    securityId,
    status: "valued",
    method: estimate.method,
    modelVersion: "reit-ffo-v1",
    currency: "USD",
    valuationDate,
    fiveYearTarget: estimate.fiveYearTarget,
    fairValue: estimate.fairValue,
    entryCeiling: estimate.entryCeiling,
    hurdleRate: estimate.hurdleRate,
    comparison: {
      price: company.price,
      date: valuationDate,
      discount: 1 - company.price / estimate.fairValue,
      upside: estimate.fairValue / company.price - 1,
    },
    filingPeriodEnd: current.periodEndDate,
    filingAcceptedAt: company.lastFiling?.filingDate ? `${company.lastFiling.filingDate}T21:00:00Z` : `${current.periodEndDate}T21:00:00Z`,
    ...(company.lastFiling?.accessionNumber ? { filingAccession: company.lastFiling.accessionNumber } : {}),
    provisional: false,
    reit: { ...estimate, ffoPerShare, ffoGrowthRate, dividendPayoutRatio },
  });
}

  const published = {
    schemaVersion: 1 as const,
    sourceSha256: createHash("sha256").update(rawBytes).digest("hex"),
    valuations,
    unavailable,
  };
  writeFileSync(resolve(outputPath), JSON.stringify(published, null, 2) + "\n");
  console.log(`Published ${valuations.length} REIT valuations (${unavailable.length} unavailable) to ${outputPath}.`);
  return published;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [outputPath, companiesPath] = process.argv.slice(2);
  if (!outputPath) {
    throw new Error("Usage: node --experimental-strip-types scripts/valuation-reit-publish.ts <output.json> [companies.json]");
  }
  publishReitValuations(outputPath, companiesPath);
}
