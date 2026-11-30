import type {
  AnnualFinancials,
  CompanySnapshot,
  FiveYearScenarioResult,
  ScenarioAssumptions,
  ScenarioBasis,
} from "../src/lib/finance.ts";
import { readResearchObservations, type ResearchObservation } from "./valuation-research-panel.ts";
import { asOfOperatingControl, summarizeResearch } from "./valuation-research-scoring.ts";

type ScenarioCompany = Parameters<typeof import("../src/lib/finance.ts").buildScenarioBasis>[0];

const supplementalFields = [
  "tangibleCommonEquity", "cet1Capital", "riskWeightedAssets", "deposits", "netChargeOffs",
  "returnOnTangibleEquityPct", "normalizedReturnOnTangibleEquityPct",
  "annualRecurringRevenue", "netRevenueRetentionPct", "annualCashBurn", "customerConcentrationPct",
  "annualProductionBoe", "provedReservesBoe", "sustainingCapex", "fundsFromOperations",
] as const;

type FiledFundamentals = Partial<Record<typeof supplementalFields[number], number>> & {
  reportedAt: string;
  filedAt?: string;
  source: string;
  sic?: string;
};

export type Snapshot = Omit<ScenarioCompany, "annuals"> & {
  annuals: (AnnualFinancials & { filedAt?: string })[];
  filedFundamentals?: FiledFundamentals;
};

export interface BacktestEngine {
  computeGroundedDefaultDcf: (annuals: AnnualFinancials[]) => CompanySnapshot["defaultDcf"];
  buildScenarioBasis: (company: ScenarioCompany & {
    filedFundamentals?: Omit<FiledFundamentals, "source">;
  }, now: number, options?: Parameters<typeof import("../src/lib/finance.ts").buildScenarioBasis>[2]) => ScenarioBasis;
  getScenarioDefaults: (
    company: Pick<CompanySnapshot, "annuals" | "defaultDcf">,
    basis: ScenarioBasis,
  ) => {
    defaultLens: ScenarioAssumptions["lens"];
    revGrowth: number;
    byLens: Record<ScenarioAssumptions["lens"], { margin: number; multiple: number }>;
  };
  scenarioPresetAssumptions?: (lens: ScenarioAssumptions["lens"],
    defaults: ReturnType<BacktestEngine["getScenarioDefaults"]>, kind: "base") => ScenarioAssumptions;
  evaluateBaseCaseValuation?: (
    company: Pick<CompanySnapshot, "annuals" | "defaultDcf">,
    basis: ScenarioBasis,
  ) => { valuation: unknown | null; issue: string | null };
  computeScenarioProjection: (basis: ScenarioBasis, assumptions: ScenarioAssumptions) =>
    (FiveYearScenarioResult & { yr5DilutedShares?: number; yr5TangibleCommonEquity?: number }) | null;
}

export interface Payoff {
  date: string;
  totalGrowth: number | null;
  benchmarkTotalGrowth: number | null;
  sizeTotalGrowth?: number | null;
  fundamentalsAvailableOn?: string;
  fundamentals?: {
    growth: number;
    revenue: number;
    fcfMargin: number;
    shares: number;
    netIncome?: number;
    netMargin?: number | null;
    fundsFromOperations?: number;
    tangibleCommonEquity?: number;
  } | null;
}

export interface Observation {
  formation: string;
  snapshot: Snapshot;
  results: Partial<Record<1 | 3 | 5 | 7, Payoff>>;
  research?: ResearchObservation;
}

export const primaryMetrics = [
  "cash-flow-per-share", "revenue-growth", "earnings-per-share", "ffo-per-share", "tangible-book-per-share", "return-error", "return-window-error",
] as const;
export type PrimaryMetric = typeof primaryMetrics[number];

const returnHorizons = [3, 5, 7] as const;
const horizons = [1, ...returnHorizons] as const;
const day = 86_400_000;
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function isDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function readObservations(raw: unknown): Observation[] {
  if (raw && typeof raw === "object" && "schemaVersion" in raw) {
    if (raw.schemaVersion === 2) return readResearchObservations(raw);
    if (raw.schemaVersion !== 1) throw new Error("Unsupported valuation panel version.");
  }
  if (!raw || typeof raw !== "object" || !("panel" in raw) || !Array.isArray(raw.panel) || !raw.panel.length) {
    throw new Error("Expected a nonempty historical panel.");
  }
  const keys = new Set<string>();
  for (const row of raw.panel as Observation[]) {
    const { formation, snapshot, results } = row ?? {};
    if (!isDate(formation) || typeof snapshot?.ticker !== "string" || !snapshot.ticker ||
        typeof snapshot.sector !== "string" || !isDate(snapshot.priceAsOf) ||
        snapshot.priceAsOf > formation || Date.parse(formation) - Date.parse(snapshot.priceAsOf) > 7 * day ||
        !isNumber(snapshot.price) || snapshot.price <= 0 ||
        !Array.isArray(snapshot.annuals) || !snapshot.annuals.length ||
        snapshot.annuals.some((annual) => !isDate(annual?.periodEndDate) || annual.periodEndDate > snapshot.priceAsOf! ||
          (annual.filedAt !== undefined && (!isDate(annual.filedAt) || annual.filedAt < annual.periodEndDate ||
            annual.filedAt >= snapshot.priceAsOf!)) ||
          !isNumber(annual.revenue) || annual.revenue < 0 || !isNumber(annual.dilutedShares) ||
          annual.dilutedShares <= 0 || !isNumber(annual.operatingCashFlow) || !isNumber(annual.sbc) ||
          !isNumber(annual.capex)) ||
        !results || typeof results !== "object" || Array.isArray(results) ||
        Object.keys(results).some((key) => !["1", "3", "5", "7"].includes(key))) {
      throw new Error(`Invalid point-in-time observation for ${snapshot?.ticker ?? "unknown issuer"}.`);
    }
    const filed = snapshot.filedFundamentals;
    if (filed !== undefined && (!isDate(filed?.reportedAt) || filed.reportedAt >= snapshot.priceAsOf ||
        typeof filed.source !== "string" || !filed.source.trim() ||
        (filed.sic !== undefined && (typeof filed.sic !== "string" || !/^\d{4}$/.test(filed.sic))) ||
        supplementalFields.some((key) => filed[key] !== undefined && !isNumber(filed[key])))) {
      throw new Error(`Invalid supplemental fundamentals for ${snapshot.ticker} on ${formation}.`);
    }
    const key = JSON.stringify([snapshot.ticker, formation]);
    if (keys.has(key)) throw new Error(`Duplicate observation for ${snapshot.ticker} on ${formation}.`);
    keys.add(key);
    for (const horizon of horizons) {
      const result = results[horizon];
      if (!result) continue;
      if (!isDate(result.date) || result.date <= snapshot.priceAsOf ||
          Math.abs((Date.parse(result.date) - Date.parse(snapshot.priceAsOf)) / (365.25 * day) - horizon) > 0.05 ||
          [result.totalGrowth, result.benchmarkTotalGrowth, result.sizeTotalGrowth ?? null].some((value) =>
            value !== null && (!isNumber(value) || value < 0))) {
        throw new Error(`Invalid realized outcome for ${snapshot.ticker} on ${formation}.`);
      }
      const fundamental = result.fundamentals;
      if (fundamental && (![fundamental.growth, fundamental.fcfMargin, fundamental.revenue, fundamental.shares]
        .every(isNumber) || fundamental.revenue < 0 || fundamental.shares <= 0 ||
        [fundamental.netIncome, fundamental.fundsFromOperations, fundamental.tangibleCommonEquity]
          .some((value) => value !== undefined && !isNumber(value)) ||
        (fundamental.netMargin != null && !isNumber(fundamental.netMargin)))) {
        throw new Error(`Invalid realized fundamentals for ${snapshot.ticker} on ${formation}.`);
      }
    }
  }
  return raw.panel as Observation[];
}

export function panelWindow(panel: Observation[]) {
  let from = panel[0].snapshot.priceAsOf!;
  let through = from;
  for (const row of panel) {
    const date = row.snapshot.priceAsOf!;
    if (date < from) from = date;
    if (date > through) through = date;
    for (const result of Object.values(row.results)) {
      if (result && result.date > through) through = result.date;
      if (result?.fundamentalsAvailableOn && result.fundamentalsAvailableOn > through) through = result.fundamentalsAvailableOn;
    }
    if (row.research) {
      for (const result of Object.values(row.research.execution)) {
        if (result && result.date > through) through = result.date;
      }
    }
  }
  return { from, through };
}

export type Forecast = {
  lens: ScenarioAssumptions["lens"];
  revenueGrowth: number | null;
  cashFlowPerShare: number | null;
  earningsPerShare: number | null;
  ffoPerShare: number | null;
  tangibleBookPerShare: number | null;
  shareholderIrr: number | null;
  constantMultipleReturn: number | null;
  normalizedCashFlowPerShare5: number | null;
  terminalShareOfEnterpriseValuePct: number | null;
  fairValue: number;
  assumptions: ScenarioAssumptions;
  annualForecasts?: FiveYearScenarioResult["annualForecasts"];
  earningsFallback?: boolean;
  enterpriseOrEquityIrr?: number | null;
};

export type PairedRow = {
  observation: Observation;
  baseline: Forecast | null;
  candidate: Forecast | null;
  withholding?: { baseline: string | null; candidate: string | null };
};

function forecast(engine: BacktestEngine, snapshot: Snapshot, research?: ResearchObservation,
  recordWithholding?: (reason: string) => void): Forecast | null {
  if (research?.withholding) {
    recordWithholding?.(research.withholding);
    return null;
  }
  // Legacy panels store the session date. Keep that date on both sides of the
  // paired comparison when replaying engines with different date conventions.
  const now = Date.parse(research?.decisionAt ?? `${snapshot.priceAsOf}T21:00:00Z`);
  // Historical filings have already been reconstructed as of the trading close.
  // Today's CIK-based supplements and FFO table have no historical publication clock.
  const { ticker, sector, price, priceAsOf, marketCap, cashAndEquiv, totalDebt, lastFiling } = snapshot;
  const annuals = snapshot.annuals.map(({
    fiscalYear, periodEndDate, revenue, operatingCashFlow, capex, sbc, buybacks, dilutedShares, grossProfit,
    rdExpense, sgaExpense, operatingIncome, netIncome, stockholdersEquity, depreciationAmortization,
    goodwillIntangibles, dividendsPaid, cashAndEquiv, totalDebt,
  }) => ({
    fiscalYear, periodEndDate, revenue, operatingCashFlow, capex, sbc, buybacks, dilutedShares, grossProfit,
    rdExpense, sgaExpense, operatingIncome, netIncome, stockholdersEquity, depreciationAmortization,
    goodwillIntangibles, dividendsPaid, cashAndEquiv, totalDebt,
  }));
  const filed = snapshot.filedFundamentals;
  const filedFundamentals = filed && {
    reportedAt: filed.reportedAt, sic: filed.sic,
    ...Object.fromEntries(supplementalFields.flatMap((key) => filed[key] === undefined ? [] : [[key, filed[key]]])),
  };
  const company = {
    ticker, sector, price, priceAsOf, marketCap, cashAndEquiv, totalDebt,
    sic: research?.datedSic ?? (filed?.sic ? Number(filed.sic) : undefined),
    ...(research ? { cik: snapshot.cik, businessFacts: snapshot.businessFacts, valuationInputs: snapshot.valuationInputs } : {}),
    annuals, lastFiling: lastFiling && { periodEnd: lastFiling.periodEnd },
    filedFundamentals,
    defaultDcf: engine.computeGroundedDefaultDcf(annuals),
  };
  const basis = engine.buildScenarioBasis(company, now, research?.route
    ? { business: research.route, cyclical: research.datedSic === 3674 } : undefined);
  const defaults = engine.getScenarioDefaults(company, basis);
  const lens = defaults.defaultLens;
  const { margin, multiple } = defaults.byLens[lens];
  const assumptions = engine.scenarioPresetAssumptions?.(lens, defaults, "base") ??
    { lens, revGrowth: defaults.revGrowth, targetMargin: margin, exitMultiple: multiple };
  const evaluated = engine.evaluateBaseCaseValuation?.(company, basis);
  if (evaluated && !evaluated.valuation) {
    recordWithholding?.(evaluated.issue ?? "base-case-valuation-unavailable");
    return null;
  }
  const result = engine.computeScenarioProjection(basis, assumptions);
  if (!result || !isNumber(result.fairValueToday) || result.fairValueToday < 0 || !isNumber(result.yr5Rev) ||
      result.yr5Rev <= 0) {
    recordWithholding?.("invalid-base-case-projection");
    return null;
  }
  const shares = result.yr5DilutedShares ?? (lens === "pe" ? basis.earningsShares : undefined) ?? basis.dilutedShares;
  const perShare = (value: number | undefined) => isNumber(value) && isNumber(shares) && shares > 0 ? value / shares : null;
  // The archived realized FCF measure includes interest. Remove the unlevered
  // model's estimated addback to compare on the same basis.
  const annualYear5 = result.annualForecasts?.find(({ year }) => year === 5);
  const interestAdjustment = research ? annualYear5?.afterTaxInterest :
    (basis.model?.interestMargin ?? 0) / 100 * result.yr5Rev;
  const enterpriseCashFlow = research && (lens === "fcf" || lens === "ebit") ? annualYear5?.recurringCashFlow :
    lens === "fcf" ? result.yr5TrueFcf :
    lens === "ebit" ? result.yr5RecurringCashFlow : undefined;
  const shareholderIrr = lens === "pe" || lens === "ffo" ? result.irrPct : result.shareholderIrrPct;
  const independent = research ? asOfOperatingControl(snapshot, research) : null;
  const cashBenchmark = research ? {
    expectedReturn: independent?.returnPct ?? null,
    cashFlowPerShare5: independent && independent.normalizedCash !== null ? independent.normalizedCash * 1.03 ** 5 : null,
  } : lens === "fcf" ? operatingCashBenchmark(annuals, basis) : null;
  const enterpriseValue = result.equityValueBeforeFloor - basis.netCash;
  const terminalShare = 100 * result.terminalValuePv / enterpriseValue;
  return {
    lens, assumptions,
    ...(research ? {
      annualForecasts: result.annualForecasts, earningsFallback: basis.model?.earningsFallback ?? false,
      enterpriseOrEquityIrr: result.irrPct,
    } : {}),
    fairValue: result.fairValueToday,
    constantMultipleReturn: cashBenchmark?.expectedReturn ?? null,
    normalizedCashFlowPerShare5: cashBenchmark?.cashFlowPerShare5 ?? null,
    terminalShareOfEnterpriseValuePct: lens === "fcf" && enterpriseValue > 0 && terminalShare >= 0 && isNumber(terminalShare)
      ? terminalShare : null,
    // The earnings and FFO lenses use the revenue field as a projection base
    // but apply earnings or FFO growth. Their projections aren't sales forecasts.
    revenueGrowth: (lens === "fcf" || lens === "ebit") && basis.revenue > 0
      ? annualize(result.yr5Rev / basis.revenue, 5) : null,
    shareholderIrr: isNumber(shareholderIrr) ? shareholderIrr : null,
    cashFlowPerShare: isNumber(enterpriseCashFlow) && isNumber(interestAdjustment) ?
      perShare(enterpriseCashFlow - interestAdjustment) : null,
    earningsPerShare: lens === "pe" ? perShare(result.yr5TrueFcf) : null,
    ffoPerShare: lens === "ffo" ? perShare(result.yr5TrueFcf) : null,
    tangibleBookPerShare: perShare(result.yr5TangibleCommonEquity),
  };
}

function operatingCashBenchmark(annuals: AnnualFinancials[], basis: ScenarioBasis) {
  const fiscal = annuals.filter((row) => row.fiscalYear !== "TTM").slice(-3);
  const growth = basis.model?.steadyGrowth;
  if (fiscal.length !== 3 || !isNumber(growth) || !(basis.price > 0 && basis.dilutedShares > 0 && basis.revenue > 0)) {
    return null;
  }
  const margins: number[] = [];
  for (const [index, row] of fiscal.entries()) {
    if (!(row.revenue > 0 && row.capex > 0) || !isNumber(row.operatingCashFlow) || !isNumber(row.sbc)) return null;
    if (index > 0) {
      const gap = (Date.parse(row.periodEndDate ?? "") - Date.parse(fiscal[index - 1].periodEndDate ?? "")) / day;
      if (!(gap >= 330 && gap <= 400)) return null;
    }
    margins.push((row.operatingCashFlow - row.capex - row.sbc) / row.revenue);
  }
  const normalizedCashPerShare = margins.sort((a, b) => a - b)[1] * basis.revenue / basis.dilutedShares;
  // Cash available after capex and stock compensation, plus mature growth
  // under a constant valuation multiple. This estimates a return at entry.
  const growthFactor = 1 + growth / 100;
  const expectedReturn = 100 * normalizedCashPerShare / basis.price * growthFactor + growth;
  const cashFlowPerShare5 = normalizedCashPerShare * growthFactor ** 5;
  return {
    expectedReturn: isNumber(expectedReturn) ? expectedReturn : null,
    cashFlowPerShare5: growthFactor > 0 && isNumber(cashFlowPerShare5) ? cashFlowPerShare5 : null,
  };
}

function equivalentFundamentals(first: Forecast | null, second: Forecast | null) {
  return first === null || second === null ? first === second :
    JSON.stringify(first.assumptions) === JSON.stringify(second.assumptions) &&
    Math.abs(first.fairValue - second.fairValue) <= 1e-8 * Math.max(1, first.fairValue) &&
    first.revenueGrowth === second.revenueGrowth && first.cashFlowPerShare === second.cashFlowPerShare &&
    first.earningsPerShare === second.earningsPerShare && first.ffoPerShare === second.ffoPerShare &&
    first.tangibleBookPerShare === second.tangibleBookPerShare &&
    first.earningsFallback === second.earningsFallback &&
    JSON.stringify(first.annualForecasts) === JSON.stringify(second.annualForecasts);
}

function equivalentShareholderReturns(first: Forecast | null, second: Forecast | null) {
  const before = first?.shareholderIrr ?? null;
  const after = second?.shareholderIrr ?? null;
  return before === null || after === null ? before === after :
    Math.abs(before - after) <= 1e-8 * Math.max(1, Math.abs(before), Math.abs(after));
}

function equivalentForecasts(first: Forecast | null, second: Forecast | null) {
  return equivalentFundamentals(first, second) && equivalentShareholderReturns(first, second);
}

function checkPriceIndependence(engine: BacktestEngine, snapshot: Snapshot, first: Forecast | null, research?: ResearchObservation) {
  return equivalentFundamentals(first, forecast(engine, {
    ...snapshot, price: snapshot.price * 2,
    marketCap: snapshot.marketCap === undefined ? undefined : snapshot.marketCap * 2,
  }, research));
}

function inspectForecast(engine: BacktestEngine, { snapshot, research }: Observation) {
  let withholding: string | null = null;
  const value = forecast(engine, snapshot, research, (reason) => { withholding = reason; });
  const anonymized = { ...snapshot, ticker: "__BACKTEST_ISSUER__", cik: "0000000000" };
  return { value, withholding,
    priceSensitive: !checkPriceIndependence(engine, snapshot, value, research),
    issuerSensitive: !equivalentForecasts(value, forecast(engine, anonymized, research)) };
}

export function prepareBacktestBaseline(panel: Observation[], engine: BacktestEngine) {
  return { panel, engine, forecasts: panel.map((observation) => inspectForecast(engine, observation)) };
}

function issuerCount(rows: readonly Observation[]) {
  return new Set(rows.flatMap(({ snapshot, research }) => research ? research.issuerId ?? [] : snapshot.ticker)).size;
}

function annualize(multiplier: number, years: number) {
  return (multiplier ** (1 / years) - 1) * 100;
}

function sameBenchmarkReturn(first: number | null, second: number | null) {
  // Identical dated adjusted-close series can differ slightly in source precision.
  return first === second || (first !== null && second !== null &&
    Math.abs(first - second) <= 0.000001 * Math.max(1, Math.abs(first), Math.abs(second)));
}

function mean(values: number[]) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  if (!sorted.length) return null;
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

function summarizeOperatingTerminalValue(rows: PairedRow[]) {
  const shares = rows.flatMap(({ baseline, candidate }) => {
    const before = baseline?.terminalShareOfEnterpriseValuePct;
    const after = candidate?.terminalShareOfEnterpriseValuePct;
    return before == null || after == null ? [] : [{ before, after }];
  });
  return {
    paired: shares.length,
    baselineMedianPct: median(shares.map(({ before }) => before)),
    candidateMedianPct: median(shares.map(({ after }) => after)),
  };
}

function summarizeOperatingCashReturn(rows: PairedRow[], horizon: 3 | 5 | 7) {
  const errors = rows.flatMap(({ observation, baseline, candidate }) => {
    const totalGrowth = observation.results[horizon]?.totalGrowth;
    if (totalGrowth == null || baseline?.shareholderIrr == null || candidate?.shareholderIrr == null ||
        baseline.constantMultipleReturn == null) return [];
    const actual = annualize(totalGrowth, horizon);
    return [{
      benchmark: baseline.constantMultipleReturn - actual,
      baseline: baseline.shareholderIrr - actual,
      candidate: candidate.shareholderIrr - actual,
      fixed: 10 - actual,
    }];
  });
  return {
    paired: errors.length,
    benchmarkMae: mean(errors.map((row) => Math.abs(row.benchmark))),
    benchmarkBias: mean(errors.map((row) => row.benchmark)),
    benchmarkMedianBias: median(errors.map((row) => row.benchmark)),
    baselineMae: mean(errors.map((row) => Math.abs(row.baseline))),
    candidateMae: mean(errors.map((row) => Math.abs(row.candidate))),
    baselineBias: mean(errors.map((row) => row.baseline)),
    candidateBias: mean(errors.map((row) => row.candidate)),
    baselineMedianBias: median(errors.map((row) => row.baseline)),
    candidateMedianBias: median(errors.map((row) => row.candidate)),
    fixedTenPercentMae: mean(errors.map((row) => Math.abs(row.fixed))),
  };
}

function summarizeReturnWindow(rows: PairedRow[], matchCashYield = false) {
  const coverage = { outcomeAvailable: 0, baselineAvailable: 0, candidateAvailable: 0 };
  const matched = rows.flatMap(({ observation, baseline, candidate }) => {
    const growth = returnHorizons.map((horizon) => observation.results[horizon]?.totalGrowth);
    if (!growth.every(isNumber) || (matchCashYield && baseline?.constantMultipleReturn == null)) return [];
    const before = baseline?.shareholderIrr;
    const after = candidate?.shareholderIrr;
    coverage.outcomeAvailable++;
    if (before != null) coverage.baselineAvailable++;
    if (after != null) coverage.candidateAvailable++;
    if (before == null || after == null) return [];
    return [{ observation, actual: growth.map((value, index) => annualize(value, returnHorizons[index])),
      before, after, cashYield: baseline?.constantMultipleReturn ?? null }];
  });

  const summarize = (sample: typeof matched, realized: (actual: number[]) => number[]) => {
    const errors = sample.map((row) => {
      const actual = realized(row.actual);
      const mae = (forecast: number) => mean(actual.map((value) => Math.abs(forecast - value)))!;
      const bias = (forecast: number) => forecast - mean(actual)!;
      return { baseline: mae(row.before), candidate: mae(row.after), fixed: mae(10),
        benchmark: row.cashYield === null ? null : mae(row.cashYield),
        baselineBias: bias(row.before), candidateBias: bias(row.after) };
    });
    const baselineMae = mean(errors.map((row) => row.baseline));
    const candidateMae = mean(errors.map((row) => row.candidate));
    return { paired: sample.length, baselineMae, candidateMae,
      deltaMae: baselineMae === null || candidateMae === null ? null : candidateMae - baselineMae,
      baselineBias: mean(errors.map((row) => row.baselineBias)), candidateBias: mean(errors.map((row) => row.candidateBias)),
      baselineMedianBias: median(errors.map((row) => row.baselineBias)),
      candidateMedianBias: median(errors.map((row) => row.candidateBias)),
      fixedTenPercentMae: mean(errors.map((row) => row.fixed)),
      ...(matchCashYield ? { benchmarkMae: mean(errors.flatMap((row) => row.benchmark ?? [])) } : {}) };
  };
  const byFormation = Object.entries(Object.groupBy(matched, (item) => item.observation.formation))
    .sort(([a], [b]) => a.localeCompare(b));
  const formationErrors = byFormation.map(([, sample]) => summarize(sample!, (actual) => actual));
  let previousEnd = "";
  const nonOverlapping = byFormation.flatMap(([formation, group]) => {
    const sample = group!;
    if (sample.some(({ observation }) => observation.snapshot.priceAsOf! <= previousEnd)) return [];
    previousEnd = sample.map(({ observation }) => observation.results[7]!.date).sort().at(-1)!;
    return [{ formation, sample }];
  });
  return {
    ...coverage,
    formationCount: byFormation.length,
    issuerCount: issuerCount(matched.map(({ observation }) => observation)),
    averageHorizonError: summarize(matched, (actual) => actual),
    formationWeightedMae: {
      baselineMae: mean(formationErrors.flatMap((error) => error.baselineMae ?? [])),
      candidateMae: mean(formationErrors.flatMap((error) => error.candidateMae ?? [])),
      fixedTenPercentMae: mean(formationErrors.flatMap((error) => error.fixedTenPercentMae ?? [])),
      ...(matchCashYield ? { benchmarkMae: mean(formationErrors.flatMap((error) => error.benchmarkMae ?? [])) } : {}),
    },
    medianOutcomeError: summarize(matched, (actual) => [median(actual)!]),
    byHorizon: Object.fromEntries(returnHorizons.map((horizon, index) => [horizon,
      summarize(matched, (actual) => [actual[index]])])),
    nonOverlapping: {
      formations: nonOverlapping.map(({ formation }) => formation),
      averageHorizonError: summarize(nonOverlapping.flatMap(({ sample }) => sample), (actual) => actual),
    },
  };
}

function summarizePrimary(rows: PairedRow[], target: PrimaryMetric) {
  if (target !== "return-window-error") return summarizeError(rows, target);
  const { outcomeAvailable, baselineAvailable, candidateAvailable, averageHorizonError } = summarizeReturnWindow(rows);
  return { outcomeAvailable, baselineAvailable, candidateAvailable, ...averageHorizonError };
}

function summarizeError(rows: PairedRow[], target: Exclude<PrimaryMetric, "return-window-error">, horizon = 5) {
  const baseline: number[] = [];
  const candidate: number[] = [];
  let baselineAvailable = 0;
  let candidateAvailable = 0;
  let marketAvailable = 0;
  const tenPercentBenchmark: number[] = [];
  const cashFlowPersistence: number[] = [];
  const normalizedCashFlowErrors: { baseline: number; candidate: number; persistence: number; benchmark: number }[] = [];
  for (const row of rows) {
    const { observation } = row;
    const future = observation.results[horizon as 1 | 3 | 5 | 7];
    const actual = future?.fundamentals;
    const latest = observation.snapshot.annuals.at(-1);
    if (!latest) continue;
    let expected: number | undefined;
    let b: number | null | undefined;
    let c: number | null | undefined;
    switch (target) {
      case "cash-flow-per-share":
      case "earnings-per-share":
      case "ffo-per-share":
      case "tangible-book-per-share": {
        if (!actual) continue;
        const netIncome = actual.netIncome ?? (isNumber(actual.netMargin) ? actual.revenue * actual.netMargin / 100 : undefined);
        const metrics = {
          "cash-flow-per-share": [actual.revenue * actual.fcfMargin / 100, "cashFlowPerShare"],
          "earnings-per-share": [netIncome, "earningsPerShare"],
          "ffo-per-share": [actual.fundsFromOperations, "ffoPerShare"],
          "tangible-book-per-share": [actual.tangibleCommonEquity, "tangibleBookPerShare"],
        } as const;
        const [actualValue, field] = metrics[target];
        const tangibleEquity = observation.snapshot.filedFundamentals?.tangibleCommonEquity;
        const anchor = target === "tangible-book-per-share" ? tangibleEquity : latest.revenue;
        if (actualValue === undefined || anchor === undefined || anchor <= 0) continue;
        const scale = 100 / (anchor / latest.dilutedShares);
        expected = actualValue / actual.shares * scale;
        const base = row.baseline?.[field];
        const candidate = row.candidate?.[field];
        b = base == null ? null : base * scale;
        c = candidate == null ? null : candidate * scale;
        break;
      }
      case "revenue-growth":
        expected = latest.revenue > 0 ? actual?.growth : undefined;
        b = row.baseline?.revenueGrowth;
        c = row.candidate?.revenueGrowth;
        break;
      case "return-error":
        expected = future?.totalGrowth == null ? undefined : annualize(future.totalGrowth, horizon);
        b = row.baseline?.shareholderIrr;
        c = row.candidate?.shareholderIrr;
        break;
    }
    if (!isNumber(expected)) continue;
    marketAvailable++;
    if (isNumber(b)) baselineAvailable++;
    if (isNumber(c)) candidateAvailable++;
    if (!isNumber(b) || !isNumber(c)) continue;
    baseline.push(b - expected);
    candidate.push(c - expected);
    if (target === "return-error") tenPercentBenchmark.push(Math.abs(10 - expected));
    if (target === "cash-flow-per-share") {
      const cashMargin = (latest.operatingCashFlow - latest.capex - latest.sbc) / latest.revenue * 100;
      const persistence = Math.abs(cashMargin - expected);
      cashFlowPersistence.push(persistence);
      const normalizedCash = row.baseline?.normalizedCashFlowPerShare5;
      if (isNumber(normalizedCash)) {
        const forecast = normalizedCash * 100 / (latest.revenue / latest.dilutedShares);
        normalizedCashFlowErrors.push({
          baseline: Math.abs(b - expected), candidate: Math.abs(c - expected), persistence,
          benchmark: Math.abs(forecast - expected),
        });
      }
    }
  }
  const baselineMae = mean(baseline.map(Math.abs));
  const candidateMae = mean(candidate.map(Math.abs));
  return {
    paired: baseline.length,
    outcomeAvailable: marketAvailable,
    baselineAvailable,
    candidateAvailable,
    baselineMae,
    candidateMae,
    deltaMae: baselineMae !== null && candidateMae !== null ? candidateMae - baselineMae : null,
    baselineBias: mean(baseline),
    candidateBias: mean(candidate),
    baselineMedianBias: median(baseline),
    candidateMedianBias: median(candidate),
    ...(target === "return-error" ? { fixedTenPercentMae: mean(tenPercentBenchmark) } : {}),
    ...(target === "cash-flow-per-share" ? {
      cashFlowPersistenceMae: mean(cashFlowPersistence),
      normalizedCashFlowBenchmark: {
        paired: normalizedCashFlowErrors.length,
        baselineMae: mean(normalizedCashFlowErrors.map((row) => row.baseline)),
        candidateMae: mean(normalizedCashFlowErrors.map((row) => row.candidate)),
        persistenceMae: mean(normalizedCashFlowErrors.map((row) => row.persistence)),
        benchmarkMae: mean(normalizedCashFlowErrors.map((row) => row.benchmark)),
      },
    } : {}),
  };
}

function summarizePortfolios(rows: PairedRow[], horizon: 3 | 5 | 7, matchCashYield = false, rankByReturn = false) {
  const eligible = rows.flatMap(({ observation, baseline, candidate }) => {
    const payoff = observation.results[horizon];
    if (!baseline || !candidate || payoff?.totalGrowth == null || payoff.benchmarkTotalGrowth == null) return [];
    if (matchCashYield && baseline.constantMultipleReturn === null) return [];
    const baselineRank = rankByReturn ? baseline.shareholderIrr : baseline.fairValue / observation.snapshot.price;
    const candidateRank = rankByReturn ? candidate.shareholderIrr : candidate.fairValue / observation.snapshot.price;
    if (baselineRank == null || candidateRank == null) return [];
    return [{
      formation: observation.formation,
      sector: observation.snapshot.sector,
      baselineRank,
      candidateRank,
      cashReturn: baseline.constantMultipleReturn,
      shareGrowth: payoff.totalGrowth,
      benchmarkGrowth: payoff.benchmarkTotalGrowth,
      sizeGrowth: payoff.sizeTotalGrowth ?? null,
    }];
  });

  const cohorts = Object.entries(Object.groupBy(eligible, (row) => row.formation))
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([formation, group]) => {
      if (!group || group.length < 5) return [];
      const groupReturn = mean(group.map((row) => row.shareGrowth))!;
      const firstSizeGrowth = group[0].sizeGrowth;
      const sizeGrowth = group.every((row) => sameBenchmarkReturn(row.sizeGrowth, firstSizeGrowth)) ? firstSizeGrowth : null;
      const top = (score: (row: typeof eligible[number]) => number) => {
        const topFifthGrowth = (names: typeof group) => {
          const slots = Math.ceil(names.length / 5);
          const cutoff = names.map(score).sort((a, b) => b - a)[slots - 1];
          const aboveCutoff: number[] = [];
          const atCutoff: number[] = [];
          for (const row of names) {
            const rank = score(row);
            if (rank > cutoff) aboveCutoff.push(row.shareGrowth);
            if (rank === cutoff) atCutoff.push(row.shareGrowth);
          }
          // Split any remaining portfolio weight equally across the tied names.
          const tiedSlots = slots - aboveCutoff.length;
          return (aboveCutoff.reduce((sum, growth) => sum + growth, 0) + tiedSlots * mean(atCutoff)!) / slots;
        };
        const topReturn = topFifthGrowth(group);
        const sectorWeighted = Object.values(Object.groupBy(group, (row) => row.sector))
          .reduce((sum, sector) => {
            const names = sector!;
            const sectorReturn = names.length >= 5 ? topFifthGrowth(names) : mean(names.map((row) => row.shareGrowth))!;
            return sum + sectorReturn * names.length / group.length;
          }, 0);
        return {
          vsPeers: annualize(topReturn, horizon) - annualize(groupReturn, horizon),
          vsIndex: annualize(topReturn, horizon) - annualize(group[0].benchmarkGrowth, horizon),
          vsSizeIndex: sizeGrowth === null ? null : annualize(topReturn, horizon) - annualize(sizeGrowth, horizon),
          sectorNeutralVsPeers: annualize(sectorWeighted, horizon) - annualize(groupReturn, horizon),
        };
      };
      return [{
        formation, paired: group.length,
        baseline: top((row) => row.baselineRank),
        candidate: top((row) => row.candidateRank),
        ...(matchCashYield ? { cashYield: top((row) => row.cashReturn!) } : {}),
      }];
    });
  const average = (side: "baseline" | "candidate" | "cashYield") => ({
    vsPeers: mean(cohorts.flatMap((cohort) => cohort[side]?.vsPeers ?? [])),
    vsIndex: mean(cohorts.flatMap((cohort) => cohort[side]?.vsIndex ?? [])),
    vsSizeIndex: mean(cohorts.flatMap((cohort) => cohort[side]?.vsSizeIndex ?? [])),
    sectorNeutralVsPeers: mean(cohorts.flatMap((cohort) => cohort[side]?.sectorNeutralVsPeers ?? [])),
  });
  return {
    paired: eligible.length, cohorts, baseline: average("baseline"), candidate: average("candidate"),
    ...(matchCashYield ? { cashYield: average("cashYield") } : {}),
  };
}

function summarizeWindowPortfolios(rows: PairedRow[], matchCashYield = false, rankByReturn = false) {
  const complete = rows.filter(({ observation, baseline, candidate }) => baseline && candidate &&
    (!matchCashYield || baseline.constantMultipleReturn !== null) && returnHorizons.every((horizon) => {
      const outcome = observation.results[horizon];
      return outcome?.totalGrowth != null && outcome.benchmarkTotalGrowth != null;
    }));
  const aligned = Object.values(Object.groupBy(complete, (row) => row.observation.formation)).flatMap((members) => {
    const group = members!;
    const first = group[0].observation;
    return group.every(({ observation }) => observation.snapshot.priceAsOf === first.snapshot.priceAsOf &&
      returnHorizons.every((horizon) => observation.results[horizon]!.date === first.results[horizon]!.date &&
        sameBenchmarkReturn(observation.results[horizon]!.benchmarkTotalGrowth,
          first.results[horizon]!.benchmarkTotalGrowth))) ? group : [];
  });
  const byHorizon = returnHorizons.map((horizon) => summarizePortfolios(aligned, horizon, matchCashYield, rankByReturn));
  const cohorts = byHorizon[0].cohorts.map(({ formation, paired }, index) => {
    const average = (side: "baseline" | "candidate" | "cashYield") => {
      const scores = byHorizon.map((item) => item.cohorts[index][side]!);
      const sizeSpreads = scores.flatMap((item) => item.vsSizeIndex ?? []);
      return {
        vsPeers: mean(scores.map((item) => item.vsPeers)),
        vsIndex: mean(scores.map((item) => item.vsIndex)),
        vsSizeIndex: sizeSpreads.length === returnHorizons.length ? mean(sizeSpreads) : null,
        sectorNeutralVsPeers: mean(scores.map((item) => item.sectorNeutralVsPeers)),
      };
    };
    return { formation, paired, baseline: average("baseline"), candidate: average("candidate"),
      ...(matchCashYield ? { cashYield: average("cashYield") } : {}) };
  });
  const average = (side: "baseline" | "candidate" | "cashYield") => ({
    vsPeers: mean(cohorts.flatMap((row) => row[side]?.vsPeers ?? [])),
    vsIndex: mean(cohorts.flatMap((row) => row[side]?.vsIndex ?? [])),
    vsSizeIndex: mean(cohorts.flatMap((row) => row[side]?.vsSizeIndex ?? [])),
    sectorNeutralVsPeers: mean(cohorts.flatMap((row) => row[side]?.sectorNeutralVsPeers ?? [])),
  });
  return {
    paired: cohorts.reduce((sum, cohort) => sum + cohort.paired, 0),
    sizeMatchedFormations: cohorts.filter((cohort) => cohort.baseline.vsSizeIndex !== null).length,
    cohorts, baseline: average("baseline"), candidate: average("candidate"),
    ...(matchCashYield ? { cashYield: average("cashYield") } : {}),
  };
}

function situations(snapshot: Snapshot) {
  const latest = snapshot.annuals.at(-1);
  if (!latest) return [];
  const trueFcf = latest.operatingCashFlow - latest.capex - latest.sbc;
  const groups = [trueFcf > 0 ? "Positive cash flow after capex and SBC" : "Cash flow after capex and SBC at or below zero"];
  if (latest.revenue === 0) groups.push("Pre-revenue");
  if (latest.revenue > 0 && latest.capex / latest.revenue >= 0.10) groups.push("Capex at least 10% of revenue");
  if (trueFcf > 0 && latest.totalDebt != null && latest.cashAndEquiv != null &&
      (latest.totalDebt - latest.cashAndEquiv) / trueFcf >= 3) groups.push("Net debt at least 3× current cash flow");
  if (latest.operatingIncome != null && latest.operatingIncome < 0) groups.push("Operating loss");
  return groups;
}

export function compareForecasts(panel: Observation[], baseline: BacktestEngine, candidate: BacktestEngine, primary: PrimaryMetric,
  prepared = prepareBacktestBaseline(panel, baseline)) {
  if (prepared.panel !== panel || prepared.engine !== baseline) throw new Error("Prepared forecasts do not match the baseline and panel.");
  let baselinePriceViolations = 0;
  let candidatePriceViolations = 0;
  let baselineIssuerSensitive = 0;
  let candidateIssuerSensitive = 0;
  let newlyIssuerSensitive = 0;
  const rows = panel.map((observation, index) => {
    const b = prepared.forecasts[index];
    const c = candidate === baseline ? b : inspectForecast(candidate, observation);
    if (b.priceSensitive) baselinePriceViolations++;
    if (c.priceSensitive) candidatePriceViolations++;
    if (b.issuerSensitive) baselineIssuerSensitive++;
    if (c.issuerSensitive) candidateIssuerSensitive++;
    if (c.issuerSensitive && !b.issuerSensitive) newlyIssuerSensitive++;
    return { observation, baseline: b.value, candidate: c.value,
      withholding: { baseline: b.withholding, candidate: c.withholding } };
  });
  const byGroup = (pairs: [string, PairedRow][]) => {
    const groups = new Map<string, PairedRow[]>();
    for (const [name, row] of pairs) {
      const group = groups.get(name) ?? [];
      group.push(row);
      groups.set(name, group);
    }
    return Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, group]) => [
      name, {
        observations: group.length, primary: summarizePrimary(group, primary),
        returnError5: summarizeError(group, "return-error"),
        operatingCashReturn5: summarizeOperatingCashReturn(group, 5),
        operatingTerminalValue: summarizeOperatingTerminalValue(group),
      },
    ]));
  };
  const changed = rows.filter((row) => !equivalentForecasts(row.baseline, row.candidate));
  const operating = rows.filter(({ baseline, candidate }) => baseline?.lens === "fcf" || candidate?.lens === "fcf");
  const changedOperatingReturns = operating.filter(({ baseline, candidate }) =>
    !equivalentShareholderReturns(baseline, candidate));
  const matchedReturns = operating.filter(({ baseline, candidate }) =>
    baseline?.shareholderIrr != null && candidate?.shareholderIrr != null);
  const research = summarizeResearch(rows);
  return {
    observations: rows.length,
    issuers: issuerCount(panel),
    inputCoverage: Object.fromEntries(["sic", ...supplementalFields].map((key) => [key,
      panel.filter(({ snapshot }) => Object.hasOwn(snapshot.filedFundamentals ?? {}, key)).length])),
    priceIndependence: { baselineViolations: baselinePriceViolations, candidateViolations: candidatePriceViolations },
    issuerIndependence: { baselineIssuerSensitive, candidateIssuerSensitive, newlyIssuerSensitive },
    coverage: {
      baseline: rows.filter((row) => row.baseline).length,
      candidate: rows.filter((row) => row.candidate).length,
      both: rows.filter((row) => row.baseline && row.candidate).length,
    },
    changedForecasts: {
      observations: changed.length,
      primary: summarizePrimary(changed, primary),
      returnError5: summarizeError(changed, "return-error"),
      operatingCashReturn5: summarizeOperatingCashReturn(changed, 5),
      operatingTerminalValue: summarizeOperatingTerminalValue(changed),
    },
    ...(research ? { research } : {}),
    changedOperatingReturns: {
      window: summarizeReturnWindow(changedOperatingReturns, true),
      fiveYear: summarizeOperatingCashReturn(changedOperatingReturns, 5),
      bySector: Object.fromEntries(Object.entries(Object.groupBy(changedOperatingReturns,
        (row) => row.observation.snapshot.sector)).map(([sector, sectorRows]) => [
        sector, summarizeReturnWindow(sectorRows!, true).averageHorizonError,
      ])),
    },
    operatingTerminalValue: summarizeOperatingTerminalValue(rows),
    primary: summarizePrimary(rows, primary),
    returnWindow: summarizeReturnWindow(rows),
    operatingCashReturnWindow: summarizeReturnWindow(operating, true),
    returnWindowPortfolios: summarizeWindowPortfolios(rows),
    operatingCashYieldWindowPortfolios: summarizeWindowPortfolios(operating, true),
    matchedOperatingWindowRankings: {
      byFairValueGap: summarizeWindowPortfolios(matchedReturns, true),
      byExpectedReturn: summarizeWindowPortfolios(matchedReturns, true, true),
    },
    fundamentals5: {
      cashFlowPerShare: summarizeError(rows, "cash-flow-per-share"),
      revenueGrowth: summarizeError(rows, "revenue-growth"),
      earningsPerShare: summarizeError(rows, "earnings-per-share"),
      ffoPerShare: summarizeError(rows, "ffo-per-share"),
      tangibleBookPerShare: summarizeError(rows, "tangible-book-per-share"),
    },
    horizonChecks: Object.fromEntries(returnHorizons.map((horizon) => [
      horizon,
      {
        returnError: summarizeError(rows, "return-error", horizon),
        operatingCashReturn: summarizeOperatingCashReturn(rows, horizon),
        portfolios: summarizePortfolios(rows, horizon),
        operatingCompanyPortfolios: summarizePortfolios(operating, horizon),
        operatingCashYieldPortfolios: summarizePortfolios(operating, horizon, true),
        matchedOperatingRankings: {
          byFairValueGap: summarizePortfolios(matchedReturns, horizon, true),
          byExpectedReturn: summarizePortfolios(matchedReturns, horizon, true, true),
        },
      },
    ])),
    byCohort: byGroup(rows.map((row) => [row.observation.formation, row])),
    bySector: byGroup(rows.map((row) => [row.observation.snapshot.sector, row])),
    byIndustry: byGroup(rows.flatMap((row): [string, PairedRow][] => row.observation.snapshot.filedFundamentals?.sic
      ? [[row.observation.snapshot.filedFundamentals.sic, row]] : [])),
    bySituation: byGroup(rows.flatMap((row) => situations(row.observation.snapshot).map((label): [string, PairedRow] => [label, row]))),
  };
}
