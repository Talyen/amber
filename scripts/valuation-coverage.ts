import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { classifyValuationBusiness, validSecSic } from "../src/lib/valuation-business.ts";
import { getValuationLookups } from "../src/lib/official-valuation-reader.ts";
import type { CompanySnapshot } from "../src/lib/finance.ts";

const path = process.argv[2] ? resolve(process.argv[2]) : resolve("src/data/generated/companies.json");
const companies = JSON.parse(readFileSync(path, "utf8")) as CompanySnapshot[];
if (!Array.isArray(companies)) throw new Error("The coverage input must be a company array.");
const seen = new Set<string>();
const reasons = new Map<string, { securities: number; capitalizationUsdMillions: number }>();
const gaps: { ticker: string; name: string; capitalizationUsdMillions: number; reason: string }[] = [];
let covered = 0, operating = 0, operatingCovered = 0, datedQuotes = 0, classified = 0;
let totalCapitalizationUsdMillions = 0, coveredCapitalizationUsdMillions = 0;
const snapshotDates = new Set<string>();
const { official } = await getValuationLookups();
for (const company of companies) {
  const ticker = company.ticker.trim().toUpperCase();
  if (!ticker || seen.has(ticker)) throw new Error(`Duplicate or empty company ticker: ${ticker}.`);
  seen.add(ticker);
  const capitalization = Number.isFinite(company.marketCap) && company.marketCap > 0 ? company.marketCap : 0;
  totalCapitalizationUsdMillions += capitalization;
  const estimate = official(ticker, company.cik);
  const sic = validSecSic(company.businessFacts?.sic) ?? validSecSic(company.sic);
  const business = sic === undefined ? "unclassified" : classifyValuationBusiness(company);
  if (sic !== undefined) classified++;
  if (business === "operating") operating++;
  if (company.priceAsOf) datedQuotes++;
  if (estimate?.status === "valued") {
    covered++;
    if (business === "operating") operatingCovered++;
    coveredCapitalizationUsdMillions += capitalization;
    snapshotDates.add(estimate.valuationDate);
    continue;
  }
  const latest = company.annuals.at(-1);
  let reason: string;
  if (estimate.status === "unavailable") reason = estimate.reason;
  else if (business === "unclassified") reason = "missing-sec-business-classification";
  else if (business !== "operating") reason = `business-route-${business}`;
  else if (!company.priceAsOf) reason = "missing-dated-market-close";
  else if (!company.lastFiling?.accessionNumber || !company.lastFiling.date) reason = "missing-filing-identity";
  else if (!latest || !Number.isFinite(latest.dilutedShares) || latest.dilutedShares <= 0) reason = "missing-diluted-shares";
  else reason = "needs-qualified-share-class-and-operating-inputs";
  const group = reasons.get(reason) ?? { securities: 0, capitalizationUsdMillions: 0 };
  group.securities++;
  group.capitalizationUsdMillions += capitalization;
  reasons.set(reason, group);
  gaps.push({ ticker, name: company.name, capitalizationUsdMillions: capitalization, reason });
}
const byCapitalization = (a: { capitalizationUsdMillions: number }, b: { capitalizationUsdMillions: number }) =>
  b.capitalizationUsdMillions - a.capitalizationUsdMillions;
console.log(JSON.stringify({
  source: path.endsWith("/src/data/generated/companies.json") ? "bundled companies" : path,
  note: "Market capitalizations are from the supplied universe and may be older than the valuation snapshot. Reasons identify the first known gap, not a complete qualification assessment.",
  valuationSnapshotDates: [...snapshotDates].sort(),
  universe: companies.length,
  totalCapitalizationUsdMillions,
  covered, coveredCapitalizationUsdMillions,
  securitiesWithSecSic: classified,
  ordinaryOperatingWithKnownClassification: operating, ordinaryOperatingCoveredWithKnownClassification: operatingCovered,
  securitiesWithDatedQuotes: datedQuotes,
  gapsByReason: [...reasons.entries()].map(([reason, totals]) => ({ reason, ...totals })).sort(byCapitalization),
  largestGaps: gaps.sort(byCapitalization).slice(0, 50),
}, null, 2));
