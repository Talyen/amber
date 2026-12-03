import {
  evaluateValuationSnapshot,
  computeCompanyValuation,
  computeFinancialSectorMetrics,
  computeRevenueCagr,
  computeShareholderYieldMetrics,
  type CompanySnapshot,
  type ScenarioAssumptions,
  type ScenarioBasis,
} from "../lib/finance.ts";
import { resolveLiveValuationInput } from "./live-valuation-inputs.ts";
import { normalizeCompanyName } from "../lib/company-name.ts";
import { solvedReverseDcfGrowth } from "../lib/reverse-dcf-display.ts";
import type { ValuationBusiness } from "../lib/valuation-business.ts";
import type { OperatingCompanyShadow } from "../lib/operating-valuation/company-shadow.ts";

export interface SearchIndexEntry {
  ticker: string;
  name: string;
  exchange: CompanySnapshot["exchange"];
  sector: string;
  valuationBusiness?: ValuationBusiness;
  price?: number;
  marketCap: number;
  revenue: number;
  revenueCagr?: number;
  reportedFcf: number;
  sbc: number;
  trueFcf: number;
  trueFcfMargin: number;
  sbcPctRevenue: number;
  sbcPctReportedFcf: number | null;
  netDilutionCagr: number;
  impliedCagr: number | null;
  scenarioBasis: ScenarioBasis;
  fairValue?: number;
  fairValueUpsidePct?: number;
  fairValueLow?: number;
  fairValueHigh?: number;
  fairValueIssue?: string;
  dividendYieldPct?: number;
  shareholderYieldPct?: number;
  priceToTbv?: number | null;
  rotcePct?: number | null;
  priceToFfo?: number | null;
  ffoFiscalYear?: string | null;
  priceAsOf?: string | null;
  lastFilingDate: string;
  operatingValuation?: OperatingCompanyShadow;
  operatingValuationShadow?: OperatingCompanyShadow;
}

export function applyOperatingCompanyValuation(
  entry: SearchIndexEntry,
  valuation: OperatingCompanyShadow,
): SearchIndexEntry {
  const target = valuation.status === "valued"
    ? valuation.targets.find((item) => item.years === 5)
    : undefined;
  const matchingClose = valuation.status === "valued" &&
    entry.priceAsOf === valuation.formationSession &&
    typeof entry.price === "number" && entry.price > 0 &&
    Math.abs(entry.price - valuation.formationPriceUsdPerShare) < 0.01;
  return {
    ...entry,
    operatingValuation: valuation,
    operatingValuationShadow: valuation,
    fairValue: target?.currentEquivalentUsdPerShare,
    fairValueUpsidePct: target && matchingClose
      ? (target.currentEquivalentUsdPerShare / valuation.formationPriceUsdPerShare - 1) * 100
      : undefined,
    fairValueLow: undefined,
    fairValueHigh: undefined,
    fairValueIssue: valuation.status === "withheld"
      ? `Estimate unavailable: ${valuation.reason}`
      : matchingClose ? undefined : `Estimate as of ${valuation.formationSession}; price comparison unavailable for this close.`,
  };
}

export interface SearchIndexEntryWithBaseScenario extends SearchIndexEntry {
  baseScenario?: ScenarioAssumptions;
  sourceCik?: string;
}

export function toSearchIndexEntry({ baseScenario: _baseScenario, sourceCik: _sourceCik, ...entry }: SearchIndexEntryWithBaseScenario): SearchIndexEntry {
  return entry;
}

export function toCommandSearchEntry({
  ticker, name, sector, marketCap, trueFcf, sbcPctRevenue,
}: SearchIndexEntry) {
  return { ticker, name, sector, marketCap, trueFcf, sbcPctRevenue };
}

export type CommandSearchEntry = ReturnType<typeof toCommandSearchEntry>;

export function toExploreEntry({
  ticker, name, sector, price, marketCap, revenue, revenueCagr, trueFcf, trueFcfMargin,
  sbcPctRevenue, netDilutionCagr, impliedCagr, scenarioBasis, fairValue, fairValueUpsidePct, fairValueIssue,
  shareholderYieldPct, priceToTbv, rotcePct, priceToFfo, operatingValuation, operatingValuationShadow,
}: SearchIndexEntry) {
  return {
    ticker, name, sector, price, marketCap, revenue, revenueCagr, trueFcf, trueFcfMargin,
    sbcPctRevenue, netDilutionCagr, impliedCagr, scenarioBasis, fairValue, fairValueUpsidePct, fairValueIssue,
    shareholderYieldPct, priceToTbv, rotcePct, priceToFfo,
    ...(operatingValuation ? { operatingValuation } : {}),
    ...(operatingValuationShadow ? { operatingValuationShadow } : {}),
  };
}

export type ExploreEntry = ReturnType<typeof toExploreEntry>;

export function toPortfolioEntry({
  ticker, name, sector, priceAsOf, impliedCagr, trueFcfMargin, sbcPctRevenue,
  netDilutionCagr, revenueCagr, scenarioBasis, baseScenario,
}: SearchIndexEntryWithBaseScenario) {
  return {
    ticker, name, sector, priceAsOf, impliedCagr, trueFcfMargin, sbcPctRevenue,
    netDilutionCagr, revenueCagr, scenarioBasis, baseScenario,
  };
}

export type PortfolioEntry = ReturnType<typeof toPortfolioEntry>;

type SearchIndexCompany = Pick<
  CompanySnapshot,
  | "ticker"
  | "cik"
  | "name"
  | "exchange"
  | "sector"
  | "sic"
  | "businessFacts"
  | "valuationInputs"
  | "price"
  | "priceAsOf"
  | "marketCap"
  | "cashAndEquiv"
  | "totalDebt"
  | "annuals"
  | "defaultDcf"
> & { lastFiling: Pick<CompanySnapshot["lastFiling"], "date"> & Partial<Pick<CompanySnapshot["lastFiling"], "periodEnd">> };

export function buildSearchIndexEntry(raw: SearchIndexCompany, now: number): SearchIndexEntryWithBaseScenario {
  const company = resolveLiveValuationInput(raw);
  const { latest, netDilutionCagr, reverseDcf } = computeCompanyValuation(company);
  const impliedGrowth = solvedReverseDcfGrowth(reverseDcf);
  const { route, basis: scenarioBasis, base: { valuation: baseCase, issue } } = evaluateValuationSnapshot(company, now);
  const revenueCagr = computeRevenueCagr(company.annuals);
  const shareholderYield = computeShareholderYieldMetrics(company);
  const sectorMetrics = computeFinancialSectorMetrics(company);

  return {
    ticker: company.ticker,
    sourceCik: company.cik,
    name: normalizeCompanyName(company.name),
    exchange: company.exchange,
    sector: company.sector,
    valuationBusiness: route ?? undefined,
    price: company.price,
    priceAsOf: company.priceAsOf ?? null,
    scenarioBasis,
    baseScenario: baseCase ? {
      lens: baseCase.lens,
      revGrowth: baseCase.revGrowthPct,
      targetMargin: baseCase.targetMarginPct,
      exitMultiple: baseCase.exitMultiple,
    } : undefined,
    marketCap: company.marketCap,
    revenue: latest.revenue,
    revenueCagr: Number(revenueCagr.toFixed(1)),
    reportedFcf: latest.reportedFcf,
    sbc: latest.sbc,
    trueFcf: latest.trueFcf,
    trueFcfMargin: Number(latest.trueFcfMargin.toFixed(1)),
    sbcPctRevenue: Number(latest.sbcPctRevenue.toFixed(1)),
    sbcPctReportedFcf: latest.sbcPctReportedFcf === null ? null : Number(latest.sbcPctReportedFcf.toFixed(1)),
    netDilutionCagr: Number(netDilutionCagr.toFixed(2)),
    impliedCagr: impliedGrowth === null ? null : Number(impliedGrowth.toFixed(1)),
    fairValue: baseCase?.fairValue,
    fairValueUpsidePct: baseCase?.upsidePct,
    fairValueLow: baseCase?.fairValueLow,
    fairValueHigh: baseCase?.fairValueHigh,
    fairValueIssue: issue ?? undefined,
    dividendYieldPct: Number(shareholderYield.dividendYieldPct.toFixed(2)),
    shareholderYieldPct: Number(shareholderYield.totalShareholderYieldPct.toFixed(2)),
    priceToTbv:
      sectorMetrics.priceToTbv !== null ? Number(sectorMetrics.priceToTbv.toFixed(2)) : null,
    rotcePct:
      sectorMetrics.rotcePct !== null ? Number(sectorMetrics.rotcePct.toFixed(1)) : null,
    priceToFfo: sectorMetrics.priceToFfo,
    ffoFiscalYear: sectorMetrics.ffoFiscalYear,
    lastFilingDate: company.lastFiling.date,
  };
}
