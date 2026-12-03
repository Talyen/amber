/** Rebuild the registered incremental-margin challenger from formation-time inputs. */
import assert from "node:assert/strict";
import { median, operatingSignal, type GrowthInput } from "./valuation-research-operating-price-growth.ts";
import { cappedOperatingPrice, type CappedRule, type OperatingPriceForecast } from "./valuation-research-operating-price.ts";

type ComparablePeriod = { operatingIncome: number; revenue: number; days: number };
type AnnualRecord = { start?: string; end: string; filed: string; accession: string;
  sales?: number; op?: number; gross?: number };
export type IncrementalMarginInput = GrowthInput & {
  comparablePeriods: { current: ComparablePeriod; prior: ComparablePeriod } | null;
  dilutedShareEvidence: { current: number; prior: number; logShareGrowth: number } | null;
  annualRecords: AnnualRecord[];
};
export type IncrementalMarginRules = {
  minimumTwoYearSalesGrowth: number;
  minimumMatchedPeers: number;
  maxRelativeOperatingLogGrowth: number;
  operatingGrowthHalfLifeYears: number;
  cap: CappedRule;
};
export type IncrementalMarginEvidence = {
  reportedIncrementalOperatingMargin: number;
  forecastIncrementalOperatingMargin: number;
  annualAccessions: string[];
  marginCorrection: number;
};
export type IncrementalMarginResult = {
  prices: (number | null)[];
  relativeLogGrowthAdjustment: number;
  incrementalMarginEvidence: IncrementalMarginEvidence | null;
};

const dayMs = 24 * 60 * 60 * 1000;
function datedDay(value: string) {
  const date = new Date(value);
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value, "Invalid annual filing date.");
  return date.getTime() / dayMs;
}

function marginEvidence(row: IncrementalMarginInput, day: string, rules: IncrementalMarginRules): IncrementalMarginEvidence | null {
  const annual = row.annualRecords.slice(0, 3);
  if (annual.length !== 3 || annual.some(period => !(typeof period.op === "number" && typeof period.gross === "number" &&
    typeof period.sales === "number" && 0 < period.op && period.op <= period.gross && period.gross <= period.sales!))) return null;
  assert.ok(annual.every(period => period.filed < day), "Annual evidence was not filed before formation.");
  const dates = annual.map(period => {
    assert.ok(period.start, "Annual evidence has no start date.");
    return { start: datedDay(period.start), end: datedDay(period.end) };
  });
  if (datedDay(day) - dates[0].end > 470 || dates.some((period, index) => {
    const length = period.end - period.start + 1;
    if (length < 345 || length > 385) return true;
    if (index === 0) return false;
    const endDifference = dates[index - 1].end - period.end;
    return dates[index - 1].start - period.end !== 1 || endDifference < 345 || endDifference > 385;
  })) return null;
  const daily = annual.map((period, index) => ({
    sales: period.sales! / (dates[index].end - dates[index].start + 1),
    op: period.op! / (dates[index].end - dates[index].start + 1),
  }));
  const [newest, middle, oldest] = daily;
  const salesIncrease = newest.sales - oldest.sales;
  if (!(newest.sales > middle.sales && middle.sales > oldest.sales) ||
      salesIncrease < rules.minimumTwoYearSalesGrowth * oldest.sales) return null;
  const periods = row.comparablePeriods;
  if (!periods || !row.dilutedShareEvidence) return null;
  const { current, prior } = periods;
  const margin = Math.log((current.operatingIncome / current.revenue) / (prior.operatingIncome / prior.revenue));
  const sales = Math.log((current.revenue / current.days) / (prior.revenue / prior.days));
  if (!(sales > 0)) return null;
  const reported = (newest.op - oldest.op) / salesIncrease;
  const forecast = Math.min(1, Math.max(0, reported));
  const currentMargin = current.operatingIncome / current.revenue;
  const projectedChange = Math.log1p(Math.expm1(sales) * forecast / currentMargin) - sales;
  const signal = operatingSignal(row);
  const expectedGrowth = sales + margin - row.dilutedShareEvidence.logShareGrowth;
  assert.ok(signal && Math.abs(signal.growth - expectedGrowth) <=
    Math.max(1e-12, 1e-9 * Math.max(Math.abs(signal.growth), Math.abs(expectedGrowth))),
  "Comparable operating growth disagrees with the share basis.");
  return { reportedIncrementalOperatingMargin: reported, forecastIncrementalOperatingMargin: forecast,
    annualAccessions: annual.map(period => period.accession), marginCorrection: projectedChange - margin };
}

export function incrementalMarginCapped(
  rows: IncrementalMarginInput[], day: string, horizons: readonly number[],
  baseline: ReadonlyMap<string, readonly OperatingPriceForecast[]>, rules: IncrementalMarginRules,
): Map<string, IncrementalMarginResult> {
  datedDay(day);
  assert.ok(Number.isFinite(rules.minimumTwoYearSalesGrowth) && rules.minimumTwoYearSalesGrowth >= 0 &&
    Number.isInteger(rules.minimumMatchedPeers) && rules.minimumMatchedPeers > 0 &&
    Number.isFinite(rules.maxRelativeOperatingLogGrowth) && rules.maxRelativeOperatingLogGrowth >= 0 &&
    Number.isFinite(rules.operatingGrowthHalfLifeYears) && rules.operatingGrowthHalfLifeYears > 0 &&
    horizons.every(years => Number.isFinite(years) && years > 0), "Invalid incremental-margin rules.");
  const signals = new Map(rows.map(row => [row.securityId, operatingSignal(row)]));
  assert.equal(signals.size, rows.length, "Duplicate security in incremental-margin inputs.");
  const growths = [...signals.values()].flatMap(signal => signal ? [signal.growth] : []);
  const peerGrowth = growths.length >= 8 ? median(growths) : null;
  const evidence = new Map(rows.flatMap(row => {
    if (!signals.get(row.securityId)) return [];
    const match = marginEvidence(row, day, rules);
    return match ? [[row.securityId, match] as const] : [];
  }));
  const peerCorrection = evidence.size >= rules.minimumMatchedPeers
    ? median([...evidence.values()].map(item => item.marginCorrection)) : null;
  const fade = 0.5 ** (1 / rules.operatingGrowthHalfLifeYears);
  const limit = (value: number) => Math.min(rules.maxRelativeOperatingLogGrowth, Math.max(-rules.maxRelativeOperatingLogGrowth, value));
  const output = new Map<string, IncrementalMarginResult>();
  for (const row of rows) {
    const prior = baseline.get(row.securityId);
    assert.ok(prior && prior.length === horizons.length, `Missing baseline prices for ${row.securityId}.`);
    const signal = signals.get(row.securityId);
    const match = evidence.get(row.securityId) ?? null;
    const relative = signal && peerGrowth !== null ? signal.growth - peerGrowth : null;
    const adjustment = relative !== null && match && peerCorrection !== null
      ? limit(relative + match.marginCorrection - peerCorrection) - limit(relative) : 0;
    const prices = prior.map((point, index) => {
      if (relative === null || point.growth === null || point.capped === null) return null;
      if (!adjustment) return point.capped;
      const duration = (1 - fade ** horizons[index]) / (1 - fade);
      return cappedOperatingPrice(point.lead, point.growth * Math.exp(adjustment * duration),
        row.priceUsdPerShare, rules.cap);
    });
    output.set(row.securityId, { prices, relativeLogGrowthAdjustment: adjustment, incrementalMarginEvidence: match });
  }
  return output;
}
