import { financialSummary } from "../lib/financial-trends.ts";
import {
  evaluateLiveValuationSummary,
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
import { officialValuation, type OfficialValuation } from "../lib/official-valuation.ts";

export interface SearchIndexEntry extends Partial<ReturnType<typeof financialSummary>> {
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
  netDilutionCagr: number | null;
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
  lastFilingType?: CompanySnapshot["lastFiling"]["type"];
  officialValuation?: OfficialValuation;
  operatingValuation?: OperatingCompanyShadow;
  operatingValuationShadow?: OperatingCompanyShadow;
}

export function applyOperatingCompanyValuation(
  entry: SearchIndexEntry,
  valuation: OperatingCompanyShadow,
): SearchIndexEntry {
  return applyOfficialCompanyValuation(entry, officialValuation(entry.ticker, valuation.issuerId, valuation), valuation);
}

export function applyOfficialCompanyValuation(
  entry: SearchIndexEntry,
  valuation: OfficialValuation,
  operating?: OperatingCompanyShadow,
): SearchIndexEntry {
  const matchingClose = valuation.status === "valued" &&
    entry.priceAsOf === valuation.comparison.date &&
    typeof entry.price === "number" && entry.price > 0 &&
    Math.abs(entry.price - valuation.comparison.price) < 0.01;
  return {
    ...entry,
    officialValuation: valuation,
    ...(operating ? { operatingValuation: operating, operatingValuationShadow: operating } : {}),
    fairValue: valuation.status === "valued" ? valuation.fairValue : undefined,
    fairValueUpsidePct: valuation.status === "valued" && matchingClose
      ? valuation.comparison.upside * 100
      : undefined,
    fairValueLow: undefined,
    fairValueHigh: undefined,
    fairValueIssue: valuation.status === "unavailable"
      ? valuation.reason
      : matchingClose ? undefined : `Estimate as of ${valuation.valuationDate}; price comparison unavailable for this close.`,
  };
}

export interface SearchIndexEntryWithBaseScenario extends SearchIndexEntry {
  baseScenario?: ScenarioAssumptions;
  sourceCik?: string;
}

export function toSearchIndexEntry({ baseScenario: _baseScenario, sourceCik: _sourceCik, ...entry }: SearchIndexEntryWithBaseScenario): SearchIndexEntry {
  return entry;
}

function toExploreValuation(value: OfficialValuation) {
  if (value.status === "unavailable") return { status: value.status, reason: value.reason };
  const { status, valuationDate, fairValue, comparison, formationMarketCapUsd, withinResearchUniverse } = value;
  return { status, valuationDate, fairValue, comparison, formationMarketCapUsd, withinResearchUniverse, bank: Boolean(value.bank) };
}

export function toExploreEntry({
  ticker, name, sector, valuationBusiness, price, marketCap, revenue, revenueCagr, salesGrowth, earningsGrowth, roic, highlights, trueFcf, trueFcfMargin,
  sbcPctRevenue, netDilutionCagr, impliedCagr, scenarioBasis, fairValue, fairValueUpsidePct, fairValueIssue,
  shareholderYieldPct, priceToTbv, rotcePct, priceToFfo, officialValuation, exchange,
}: SearchIndexEntry) {
  return {
    ...(exchange !== "NYSE" && exchange !== "NASDAQ" ? { global: true as const } : {}),
    ticker, name, sector, valuationBusiness, price, marketCap, revenue, revenueCagr, salesGrowth, earningsGrowth, roic, highlights, trueFcf, trueFcfMargin,
    sbcPctRevenue, netDilutionCagr, impliedCagr,
    scenarioBasis: { equityLensOnly: scenarioBasis.equityLensOnly },
    fairValue, fairValueUpsidePct, fairValueIssue,
    shareholderYieldPct, priceToTbv, rotcePct, priceToFfo,
    ...(officialValuation ? { officialValuation: toExploreValuation(officialValuation) } : {}),
  };
}

export type ExploreEntry = ReturnType<typeof toExploreEntry>;

export function toSectorPeer(entry: SearchIndexEntry) {
  const { ticker, name, marketCap, revenueCagr, sbcPctRevenue, netDilutionCagr, roic,
    priceToTbv, rotcePct, priceToFfo, shareholderYieldPct } = entry;
  return {
    ticker, name, marketCap, revenueCagr: revenueCagr ?? null,
    trueFcfMargin: entry.scenarioBasis.equityLensOnly ? null : entry.trueFcfMargin,
    sbcPctRevenue, netDilutionCagr, roic: roic ?? null, priceToTbv: priceToTbv ?? null, rotcePct: rotcePct ?? null,
    priceToFfo: priceToFfo ?? null, shareholderYieldPct: shareholderYieldPct ?? null,
  };
}

export type SectorPeer = ReturnType<typeof toSectorPeer>;

function toPortfolioValuation(value: OfficialValuation) {
  if (value.status === "unavailable") return { status: value.status, reason: value.reason };
  const { status, fairValue, valuationDate, comparison: { price, upside } } = value;
  return { status, fairValue, valuationDate, comparison: { price, upside } };
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** Round high-precision floats in scenarioBasis to 4 decimals without altering share/cash inputs. */
export function compactScenarioBasis(
  basis: ScenarioBasis,
  options?: { omitModel?: boolean }
): ScenarioBasis {
  const model = !options?.omitModel && basis.model
    ? {
        ...basis.model,
        growth: round4(basis.model.growth),
        steadyGrowth: round4(basis.model.steadyGrowth),
        hurdle: round4(basis.model.hurdle),
        sustainableFcfMargin: round4(basis.model.sustainableFcfMargin),
        sustainableOperatingMargin: round4(basis.model.sustainableOperatingMargin),
        sustainableNetMargin: round4(basis.model.sustainableNetMargin),
        distributableEarnings: round4(basis.model.distributableEarnings),
        returnOnEquity: basis.model.returnOnEquity === null ? null : round4(basis.model.returnOnEquity),
        ffoPayout: round4(basis.model.ffoPayout),
        salesToCapital: round4(basis.model.salesToCapital),
        interestMargin: round4(basis.model.interestMargin),
      }
    : undefined;
  return {
    ...basis,
    trueFcfMargin: round4(basis.trueFcfMargin),
    operatingMargin: basis.operatingMargin === null ? null : round4(basis.operatingMargin),
    netMargin: basis.netMargin === null ? null : round4(basis.netMargin),
    ...(basis.ffoMargin !== undefined
      ? { ffoMargin: basis.ffoMargin === null ? null : round4(basis.ffoMargin) }
      : {}),
    model,
  };
}

export function toPortfolioEntry({
  ticker, name, sector, priceAsOf, impliedCagr, trueFcfMargin, sbcPctRevenue,
  netDilutionCagr, revenueCagr, scenarioBasis, baseScenario, officialValuation,
}: SearchIndexEntryWithBaseScenario) {
  return {
    ticker, name, sector, priceAsOf, impliedCagr, trueFcfMargin, sbcPctRevenue,
    netDilutionCagr, revenueCagr, scenarioBasis: compactScenarioBasis(scenarioBasis), baseScenario,
    officialValuation: officialValuation && toPortfolioValuation(officialValuation),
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
> & { lastFiling: Pick<CompanySnapshot["lastFiling"], "date"> & Partial<Pick<CompanySnapshot["lastFiling"], "periodEnd" | "type">> };

export function buildSearchIndexEntry(raw: SearchIndexCompany, now: number): SearchIndexEntryWithBaseScenario {
  const company = resolveLiveValuationInput(raw);
  const { latest, netDilutionCagr, reverseDcf } = computeCompanyValuation(company);
  const impliedGrowth = solvedReverseDcfGrowth(reverseDcf);
  const { route, basis: scenarioBasis, valuation: baseCase, issue } = evaluateLiveValuationSummary(company, now);
  const revenueCagr = computeRevenueCagr(company.annuals);
  const shareholderYield = computeShareholderYieldMetrics(company);
  const sectorMetrics = computeFinancialSectorMetrics(company);

  return {
    ticker: company.ticker,
    ...financialSummary(company.annuals, company.ticker, scenarioBasis.equityLensOnly),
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
    netDilutionCagr: netDilutionCagr === null ? null : Number(netDilutionCagr.toFixed(2)),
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
    lastFilingType: company.lastFiling.type,
  };
}
